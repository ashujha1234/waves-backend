import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

import { env } from '../config/env.js';
import { logger } from './logger.js';
import { PUBLIC_ROOT, buildFileName, putObject } from './storage.js';
import { blobPut } from './blobStore.js';

const run = promisify(execFile);
const ffprobePath = ffprobeStatic.path;

/**
 * Video probing and poster extraction.
 *
 * Both binaries ship as npm packages (ffmpeg-static, ffprobe-static) rather than
 * relying on a system install, so this works the same on a developer's Windows
 * box and on a Linux server.
 */

/**
 * How far a stream is rotated for display, in degrees.
 *
 * A phone shooting in portrait usually stores a landscape frame plus a rotation
 * flag, so the stored `width`/`height` are the wrong way round for anyone laying
 * out a grid. Newer files carry a display matrix in `side_data_list`; older ones
 * carry a `rotate` tag. Both are read, matrix first.
 */
const readRotation = (stream) => {
  const matrix = stream?.side_data_list?.find((entry) => entry.rotation !== undefined);
  const degrees = matrix ? Number(matrix.rotation) : Number(stream?.tags?.rotate);
  return Number.isFinite(degrees) ? ((degrees % 360) + 360) % 360 : 0;
};

/**
 * Duration and display dimensions, from one ffprobe call.
 *
 * Works for video *and* for stills — ffprobe decodes jpg/png/webp as a
 * single-frame video stream — so image uploads get their dimensions from the
 * binary that is already installed rather than a second image library.
 *
 * Every field is independently nullable: a file that will not decode still
 * uploads, it just renders on the client's fallback ratio. Losing a post because
 * a thumbnail could not be measured would be the worse trade.
 */
export const probeMedia = async (filePath) => {
  const empty = { durationSeconds: null, width: null, height: null };

  try {
    const { stdout } = await run(
      ffprobePath,
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'format=duration:stream=width,height,side_data_list:stream_tags=rotate',
        '-of', 'json',
        filePath,
      ],
      { timeout: 15_000 }
    );

    const parsed = JSON.parse(String(stdout));
    const stream = parsed.streams?.[0];

    const seconds = Number.parseFloat(parsed.format?.duration);
    let width = Number.parseInt(stream?.width, 10);
    let height = Number.parseInt(stream?.height, 10);

    if (Math.abs(readRotation(stream)) % 180 === 90) {
      [width, height] = [height, width];
    }

    return {
      durationSeconds: Number.isFinite(seconds) ? seconds : null,
      width: Number.isInteger(width) && width > 0 ? width : null,
      height: Number.isInteger(height) && height > 0 ? height : null,
    };
  } catch (error) {
    logger.warn('ffprobe failed:', error.message);
    return empty;
  }
};

/**
 * Grabs one frame as the poster image.
 *
 * A failure here is not fatal. A post with a missing poster renders a black tile
 * until the video loads; a post rejected because a thumbnail could not be made
 * is lost work. So this returns null and the caller carries on.
 */
export const extractPoster = async ({ videoKey, parts, durationSeconds, folder = 'posts' }) => {
  const source = path.join(PUBLIC_ROOT, videoKey);
  // Seeking past the end of a very short clip yields no frame, so clamp.
  const seekTo =
    durationSeconds && durationSeconds <= env.post.posterAtSecond
      ? Math.max(durationSeconds / 2, 0)
      : env.post.posterAtSecond;

  const fileName = buildFileName({ kind: folder === 'stories' ? 'story' : 'post', parts: [...parts, 'poster'], extension: 'jpg' });
  const target = path.join(PUBLIC_ROOT, folder, fileName);

  try {
    await run(
      ffmpegPath,
      [
        '-ss', String(seekTo),
        '-i', source,
        '-frames:v', '1',
        '-q:v', '3',
        '-y', target,
      ],
      { timeout: 30_000 }
    );

    // ffmpeg can exit 0 having written nothing, so confirm a real file exists.
    const stats = await fs.stat(target).catch(() => null);
    if (!stats?.size) {
      logger.warn(`Poster extraction produced no frame for ${videoKey}`);
      return null;
    }

    const posterKey = `${folder}/${fileName}`;
    await blobPut({ key: posterKey, filePath: target });
    return posterKey;
  } catch (error) {
    logger.warn(`Poster extraction failed for ${videoKey}:`, error.message);
    return null;
  }
};

/**
 * Writes the upload, then probes it. The buffer has to be on disk before ffprobe
 * can read it, so an over-long clip is stored briefly and removed — which is why
 * the size limit is enforced by multer first, upstream of this.
 */
export const storeVideo = async ({ fileName, buffer, parts, folder = 'posts' }) => {
  const key = await putObject({ folder, fileName, buffer });
  const { durationSeconds, width, height } = await probeMedia(path.join(PUBLIC_ROOT, key));

  return {
    key,
    durationSeconds,
    width,
    height,
    posterKey: await extractPoster({ videoKey: key, parts, durationSeconds, folder }),
  };
};

/**
 * The still-image counterpart. Images need no poster and have no duration, so
 * this is a write plus a measure — but it goes through the same probe as video
 * to keep one definition of "how big is this".
 */
export const storeImage = async ({ fileName, buffer, folder = 'posts' }) => {
  const key = await putObject({ folder, fileName, buffer });
  const { width, height } = await probeMedia(path.join(PUBLIC_ROOT, key));

  return { key, width, height };
};
