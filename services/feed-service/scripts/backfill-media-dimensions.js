/**
 * One-off backfill: measure width/height for media uploaded before dimensions
 * were recorded.
 *
 * Without this, every existing post and story returns `aspectRatio: null` and
 * the Explore mosaic falls back to squares for the whole back catalogue. New
 * uploads are measured at write time, so this only ever needs to run once —
 * after that it is a no-op and safe to re-run.
 *
 * Usage, from services/feed-service:
 *
 *   node scripts/backfill-media-dimensions.js            # write
 *   node scripts/backfill-media-dimensions.js --dry-run  # report only
 *
 * The probe is one ffprobe process per file, so this is deliberately serial: a
 * backfill that saturates the box is worse than one that takes a few minutes.
 * Files that are missing from disk or will not decode are counted and skipped,
 * never fatal — a single corrupt upload must not strand the rest.
 */
import path from 'node:path';

import 'dotenv/config';
import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from '../src/config/db.js';
import { Post } from '../src/models/post.model.js';
import { Story } from '../src/models/story.model.js';
import { logger } from '../src/utils/logger.js';
import { PUBLIC_ROOT } from '../src/utils/storage.js';
import { probeMedia } from '../src/utils/video.js';

const dryRun = process.argv.includes('--dry-run');

const stats = { scanned: 0, measured: 0, unreadable: 0 };

/** Measures one stored key. Returns null when the file cannot be sized. */
const measure = async (key) => {
  stats.scanned += 1;
  const { width, height } = await probeMedia(path.join(PUBLIC_ROOT, key));

  if (!width || !height) {
    stats.unreadable += 1;
    logger.warn(`Could not size ${key}`);
    return null;
  }

  stats.measured += 1;
  return { width, height };
};

const backfillPosts = async () => {
  // Only rows with at least one unmeasured item, so a re-run costs one query.
  const cursor = Post.find({ media: { $elemMatch: { width: null } } }).cursor();

  for await (const post of cursor) {
    let touched = false;

    for (const item of post.media) {
      if (item.width && item.height) continue;

      const size = await measure(item.key);
      if (!size) continue;

      item.width = size.width;
      item.height = size.height;
      touched = true;
    }

    // `updatedAt` is user-visible on a post, so a measurement must not look
    // like an edit.
    if (touched && !dryRun) await post.save({ timestamps: false });
  }
};

const backfillStories = async () => {
  const cursor = Story.find({ 'media.width': null }).cursor();

  for await (const story of cursor) {
    const size = await measure(story.media.key);
    if (!size) continue;

    story.media.width = size.width;
    story.media.height = size.height;
    if (!dryRun) await story.save({ timestamps: false });
  }
};

const run = async () => {
  await connectDatabase();
  logger.info(dryRun ? 'Dry run — nothing will be written.' : 'Backfilling media dimensions.');

  await backfillPosts();
  await backfillStories();

  logger.info(
    `Done. Scanned ${stats.scanned}, measured ${stats.measured}, unreadable ${stats.unreadable}.`
  );
  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('Backfill failed:', error.message);
  if (mongoose.connection.readyState === 1) await disconnectDatabase();
  process.exit(1);
});
