import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';

import { env } from '../config/env.js';
import { logger } from './logger.js';

const run = promisify(execFile);

/**
 * Measuring uploads and taking a video's first frame, with the ffmpeg /
 * ffprobe binaries on the machine (FFMPEG_PATH / FFPROBE_PATH, else PATH).
 *
 * feed-service ships them as npm packages; here they are not a dependency, so
 * every call fails soft: a missing binary or an odd file gives null fields
 * and the upload still succeeds — the app then uses its own fallback (no
 * duration label, a play icon instead of a frame).
 */

const rotationOf = (stream) => {
  const matrix = stream?.side_data_list?.find((entry) => entry.rotation !== undefined);
  const degrees = matrix ? Number(matrix.rotation) : Number(stream?.tags?.rotate);
  return Number.isFinite(degrees) ? ((degrees % 360) + 360) % 360 : 0;
};

/** `{ durationMs, width, height }`, each null when unknown. Images, video and audio. */
export const probe = async (filePath) => {
  const empty = { durationMs: null, width: null, height: null };
  try {
    const { stdout } = await run(
      env.media.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,side_data_list:stream_tags=rotate', '-of', 'json', filePath],
      { timeout: 15_000 }
    );
    const parsed = JSON.parse(String(stdout));
    const video = parsed.streams?.find((s) => s.codec_type === 'video');
    const seconds = Number.parseFloat(parsed.format?.duration);
    let width = Number.parseInt(video?.width, 10);
    let height = Number.parseInt(video?.height, 10);
    if (rotationOf(video) % 180 === 90) [width, height] = [height, width];
    return {
      durationMs: Number.isFinite(seconds) ? Math.round(seconds * 1000) : null,
      width: width > 0 ? width : null,
      height: height > 0 ? height : null,
    };
  } catch (error) {
    logger.warn('ffprobe failed:', error.message);
    return empty;
  }
};

/** Writes one frame of a video to `target` as JPEG. True when a file was written. */
export const extractFrame = async (source, target, durationMs) => {
  const seconds = durationMs && durationMs < 2000 ? durationMs / 2000 : 1;
  try {
    await run(env.media.ffmpegPath, ['-ss', String(seconds), '-i', source, '-frames:v', '1', '-q:v', '4', '-y', target], {
      timeout: 30_000,
    });
    const stats = await fs.stat(target).catch(() => null);
    return Boolean(stats?.size);
  } catch (error) {
    logger.warn('ffmpeg frame failed:', error.message);
    return false;
  }
};
