import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Interest, InterestCategory } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import {
  buildFileName,
  buildPublicUrl,
  deleteObject,
  ensureStorageDirs,
  putObject,
} from './utils/storage.js';

/**
 * Attaches the designer's tiles in `Imp Assets/Category Images/` (signup step 5)
 * to the interest categories, and gives every interest underneath its
 * category's picture too.
 *
 *   npm run seed:interest-images
 *   npm run seed:interest-images -- --force
 *
 * A category missing from IMAGES is reported and left as it is.
 *
 * Idempotent: a row that already has an imageKey is skipped, so re-running
 * after adding one category does not rewrite the other files. `--force`
 * replaces the artwork and afterwards deletes only the files no row still
 * references — keys are shared, so a file is not one row's to delete.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/user-service/src. */
const ASSET_DIR =
  process.env.INTEREST_ASSET_DIR || path.resolve(HERE, '../../../Imp Assets/Category Images');

/**
 * slug -> the designer's step-5 tile in `Imp Assets/Category Images/`. The file
 * names are display names ("Food and Drinks", "Gathering") that do not match the
 * slugs, so the mapping is written out. A category with no entry keeps whatever
 * picture it has and is reported.
 */
const IMAGES = {
  sports: 'Sports.png',
  music: 'Music.png',
  tech: 'Tech.png',
  gatherings: 'Gathering.png',
  'food-and-drink': 'Food and Drinks.png',
  outdoors: 'Outdoors.png',
  gaming: 'Gaming.png',
  'art-and-creative': 'Art and Creative.png',
};

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * Uploads a source file at most once per run and hands the same storage key to
 * every row that wants it. A category and its interests
 * should mean one file on disk.
 */
const makeUploader = () => {
  const uploaded = new Map();

  return async (file, slug) => {
    if (uploaded.has(file)) return uploaded.get(file);

    const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
    if (!mimeType) throw new Error(`${file} is not a jpg, png or webp`);

    const buffer = await fs.readFile(path.join(ASSET_DIR, file));
    const key = await putObject({
      visibility: 'public',
      folder: 'interests',
      fileName: buildFileName({
        kind: 'interest-category',
        parts: [slug],
        mimeType,
        originalName: file,
      }),
      buffer,
    });

    uploaded.set(file, key);
    return key;
  };
};

/** A key is only safe to remove once no category and no interest points at it. */
const isOrphaned = async (key) =>
  !(await InterestCategory.exists({ imageKey: key })) && !(await Interest.exists({ imageKey: key }));

const run = async () => {
  const force = process.argv.includes('--force');

  await connectDatabase();
  await ensureStorageDirs();

  const upload = makeUploader();
  const categories = await InterestCategory.find({}).sort({ sortOrder: 1, label: 1 });

  if (categories.length === 0) {
    logger.warn('No interest categories in the database — run npm run seed first');
    await disconnectDatabase();
    process.exit(1);
  }

  const replaced = new Set();
  let stored = 0;
  let skipped = 0;
  let reused = 0;
  let failed = 0;

  for (const category of categories) {
    if (category.imageKey && !force) {
      logger.info(
        `${category.slug}: already has ${category.imageKey} — skipped (use --force to replace)`
      );
      skipped += 1;
    } else {
      const file = IMAGES[category.slug];
      if (!file) {
        logger.warn(`${category.slug}: no file mapped in IMAGES — keeps ${category.imageKey ?? 'no picture'}`);
        failed += 1;
      } else try {
        const key = await upload(file, category.slug);
        const previous = category.imageKey;
        category.imageKey = key;
        await category.save();
        if (previous && previous !== key) replaced.add(previous);

        logger.info(`${category.slug}: ${buildPublicUrl(key)}`);
        stored += 1;
      } catch (error) {
        logger.warn(`${category.slug}: ${file} not stored (${error.message}) — skipped`);
        failed += 1;
      }
    }

    // Interests carry the tile artwork of the category they sit under. Step 5
    // selects at category level, but the hotspot pickers render interests on
    // their own and have nothing else to draw.
    if (!category.imageKey) continue;

    const interests = await Interest.find(
      force ? { category: category._id } : { category: category._id, imageKey: null }
    );

    for (const interest of interests) {
      if (interest.imageKey === category.imageKey) continue;

      const previous = interest.imageKey;
      interest.imageKey = category.imageKey;
      await interest.save();
      if (previous && previous !== category.imageKey) replaced.add(previous);
      reused += 1;
    }

    if (interests.length > 0) {
      logger.info(`${category.slug}: artwork copied to ${interests.length} interests`);
    }
  }

  for (const key of replaced) {
    if (!(await isOrphaned(key))) continue;
    await deleteObject({ visibility: 'public', key });
    logger.info(`removed superseded ${key}`);
  }

  logger.info(
    `Interest category images stored: ${stored}, skipped: ${skipped}, failed: ${failed}; interests filled: ${reused}`
  );

  await disconnectDatabase();
  process.exit(failed > 0 ? 1 : 0);
};

run().catch(async (error) => {
  logger.error('Interest image seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
