import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Country } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import {
  buildFileName,
  buildPublicUrl,
  deleteObject,
  ensureStorageDirs,
  putObject,
} from './utils/storage.js';

/**
 * Attaches the designer's flag artwork in `Imp Assets/Flag/` to the country
 * rows, so GET /catalog/countries returns a `flagUrl` the Country / Region
 * dropdown on Verify Identity draws instead of the emoji.
 *
 *   npm run seed:country-flags
 *   npm run seed:country-flags -- --force
 *
 * **The file name is the mapping**: `United Kingdom.png` goes to the country
 * whose `name` is "United Kingdom" (case and spacing ignored). No table to keep
 * in step — to add a country's flag, drop `<Country name>.png` in `Imp Assets/Flag/` and
 * run this again. A file that matches no country row is reported, not created:
 * a country here also needs its document types, which is a product decision the
 * seed in seed.js makes.
 *
 * Idempotent: a country that already has a flagKey is skipped. With `--force`
 * the file here replaces it and the old file is deleted once no row points at
 * it.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/user-service/src. */
const ASSET_DIR = process.env.COUNTRY_FLAG_ASSET_DIR || path.resolve(HERE, '../../../Imp Assets/Flag');

const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const normalise = (name) => name.toLowerCase().replace(/[^a-z]+/g, '');

const run = async () => {
  const force = process.argv.includes('--force');

  const files = (await fs.readdir(ASSET_DIR)).filter((file) => MIME_TYPES[path.extname(file).toLowerCase()]);
  const byName = new Map(files.map((file) => [normalise(path.basename(file, path.extname(file))), file]));

  await connectDatabase();
  await ensureStorageDirs();

  const countries = await Country.find({}).sort({ sortOrder: 1, name: 1 });
  const matched = new Set();
  const replaced = new Set();
  let stored = 0;
  let skipped = 0;

  for (const country of countries) {
    const file = byName.get(normalise(country.name));
    if (!file) {
      logger.warn(`${country.code} ${country.name}: no flag file in ${ASSET_DIR} — keeps ${country.flagKey ?? 'its emoji'}`);
      continue;
    }
    matched.add(file);

    if (country.flagKey && !force) {
      skipped += 1;
      continue;
    }

    const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
    const key = await putObject({
      visibility: 'public',
      folder: 'flags',
      fileName: buildFileName({ kind: 'flag', parts: [country.code, country.name], mimeType, originalName: file }),
      buffer: await fs.readFile(path.join(ASSET_DIR, file)),
    });

    const previous = country.flagKey;
    country.flagKey = key;
    await country.save();
    if (previous && previous !== key) replaced.add(previous);

    logger.info(`${country.code} ${country.name} -> ${buildPublicUrl(key)}`);
    stored += 1;
  }

  // Flags with no country row: drawn by the designer, but the country itself is
  // not in the catalog yet. Reported so it is a decision, not a surprise.
  const unused = files.filter((file) => !matched.has(file));
  if (unused.length) {
    logger.warn(`${unused.length} flag file(s) match no country in the catalog: ${unused.join(', ')}`);
  }

  for (const key of replaced) {
    if (await Country.exists({ flagKey: key })) continue;
    await deleteObject({ visibility: 'public', key });
    logger.info(`removed superseded ${key}`);
  }

  logger.info(`Country flags stored: ${stored}, skipped (already set): ${skipped}`);
  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('Country flag seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
