import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { InterestCategory } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import {
  buildFileName,
  buildPublicUrl,
  deleteObject,
  ensureStorageDirs,
  putObject,
} from './utils/storage.js';

/**
 * Attaches the designer's chip icons in `Imp Assets/Category Icons/` to the
 * interest categories, so GET /catalog/interest-categories returns an `iconUrl`
 * next to the step-5 photo (`imageUrl`). The icon is the small coloured glyph
 * on the category filter chips; the photo stays the signup tile.
 *
 *   npm run seed:category-icons
 *   npm run seed:category-icons -- --force
 *
 * Idempotent: a category that already has an iconKey is skipped. `--force`
 * replaces the icons and then deletes the files no category references.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/user-service/src. */
const ASSET_DIR =
  process.env.CATEGORY_ICON_ASSET_DIR || path.resolve(HERE, '../../../Imp Assets/Category Icons');

/** slug -> designer file. The file names are short display names, not slugs. */
const ICONS = {
  sports: 'Sports.svg',
  music: 'Music.svg',
  tech: 'Tech.svg',
  gatherings: 'Gathering.svg',
  'food-and-drink': 'Food.svg',
  outdoors: 'Outdoor.svg',
  gaming: 'Gaming.svg',
  'art-and-creative': 'Art.svg',
};

const MIME_TYPES = {
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

const run = async () => {
  const force = process.argv.includes('--force');

  await connectDatabase();
  await ensureStorageDirs();

  const categories = await InterestCategory.find({}).sort({ sortOrder: 1 });
  const replaced = new Set();
  let stored = 0;
  let skipped = 0;
  let failed = 0;

  for (const category of categories) {
    if (category.iconKey && !force) {
      logger.info(`${category.slug}: already has ${category.iconKey} — skipped (use --force to replace)`);
      skipped += 1;
      continue;
    }

    const file = ICONS[category.slug];
    if (!file) {
      logger.warn(`${category.slug}: no file mapped in ICONS — left as it is`);
      failed += 1;
      continue;
    }

    let key;
    try {
      const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
      if (!mimeType) throw new Error(`${file} is not an svg, png or webp`);
      const buffer = await fs.readFile(path.join(ASSET_DIR, file));
      key = await putObject({
        visibility: 'public',
        folder: 'interests',
        fileName: buildFileName({
          kind: 'interest-category-icon',
          parts: [category.slug],
          mimeType,
          originalName: file,
        }),
        buffer,
      });
    } catch (error) {
      logger.warn(`${category.slug}: ${file} not stored (${error.message})`);
      failed += 1;
      continue;
    }

    if (category.iconKey && category.iconKey !== key) replaced.add(category.iconKey);
    category.iconKey = key;
    await category.save();
    logger.info(`${category.slug}: ${buildPublicUrl(key)}`);
    stored += 1;
  }

  for (const key of replaced) {
    if (await InterestCategory.exists({ iconKey: key })) continue;
    await deleteObject({ visibility: 'public', key });
    logger.info(`removed superseded ${key}`);
  }

  logger.info(`Category icons stored: ${stored}, skipped: ${skipped}, failed: ${failed}`);

  await disconnectDatabase();
  process.exit(failed > 0 ? 1 : 0);
};

run().catch(async (error) => {
  logger.error('Category icon seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
