import { Story, StoryView } from '../models/story.model.js';
import { deleteObject } from '../utils/storage.js';
import { logger } from '../utils/logger.js';
import { env } from '../config/env.js';

/**
 * Deletes the media belonging to expired stories, then the rows.
 *
 * This is the only thing that removes expired stories. There is no TTL index on
 * purpose: **a TTL index deletes documents, not files.** Mongo has no idea the
 * photo on disk is related to the row it just removed, so every story would leave
 * its media behind — a thousand users posting one 2MB story a day is 2GB of
 * garbage per day, and nothing would ever notice until the disk filled.
 *
 * So the order matters: find the row, delete its files, *then* delete the row.
 * Doing it the other way round loses the only pointer to the file. If the process
 * dies between the two, the next sweep finds the row again and retries — an
 * orphaned file is possible only if a delete succeeds and the process dies before
 * the row goes, which costs one file rather than all of them.
 */
export const sweepExpiredStories = async ({ limit = 500 } = {}) => {
  const expired = await Story.find({ expiresAt: { $lte: new Date() } })
    .limit(limit)
    .lean();

  if (!expired.length) return { rows: 0, files: 0 };

  let files = 0;

  for (const story of expired) {
    if (story.media?.key) {
      await deleteObject({ key: story.media.key });
      files += 1;
    }
    if (story.media?.posterKey) {
      await deleteObject({ key: story.media.posterKey });
      files += 1;
    }
  }

  const ids = expired.map((story) => story._id);
  await Promise.all([
    Story.deleteMany({ _id: { $in: ids } }),
    StoryView.deleteMany({ storyId: { $in: ids } }),
  ]);

  logger.info(`Story sweep: removed ${expired.length} expired stories, ${files} files`);
  return { rows: expired.length, files };
};

let timer = null;

/**
 * Runs the sweep on an interval.
 *
 * One sweep on boot as well: a process that was down over the expiry window
 * would otherwise leave that batch sitting until the next tick.
 */
export const startStorySweeper = () => {
  const everyMs = env.story.sweepIntervalMinutes * 60 * 1000;

  const run = () =>
    sweepExpiredStories().catch((error) => logger.error('Story sweep failed:', error.message));

  run();
  timer = setInterval(run, everyMs);
  // Do not hold the event loop open on shutdown.
  timer.unref?.();

  logger.info(`Story sweeper running every ${env.story.sweepIntervalMinutes} min`);
};

export const stopStorySweeper = () => {
  if (timer) clearInterval(timer);
  timer = null;
};
