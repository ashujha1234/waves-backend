import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { DocumentType } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import {
  buildFileName,
  buildPublicUrl,
  deleteObject,
  ensureStorageDirs,
  putObject,
} from './utils/storage.js';

/**
 * Attaches the designer's artwork in `Imp Assets/Document Type Icons/` to the
 * document types it belongs
 * to, so GET /catalog/document-types returns an iconUrl instead of null.
 *
 *   npm run seed:document-icons
 *   npm run seed:document-icons -- --force
 *
 * The icon follows the **kind** of document, in every country: a passport gets
 * the booklet, a driving licence the car, and everything else — national ID
 * cards, PAN, State ID, certificates — the plain card. Three pictures, three
 * uploads, every row pointing at one of them. See `iconFor`.
 *
 * Idempotent: a type that already has an iconKey is skipped, so re-running
 * after adding one country does not rewrite the rest. `--force` replaces the
 * artwork and afterwards deletes only the files no row references any more.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/user-service/src. */
const ASSET_DIR =
  process.env.DOCUMENT_ICON_ASSET_DIR || path.resolve(HERE, '../../../Imp Assets/Document Type Icons');

/**
 * The designer's three icons (Dec 2026, SVG, stroke-only — the app tints them
 * for the selected / unselected tile). Replacing one is dropping a file with the
 * same name and running this with --force.
 */
const ICON_SOURCES = {
  passport: 'Passport.svg', // open booklet
  vehicle: "Driver's License.svg", // car
  card: 'National ID.svg', // ID card
};

/**
 * Which picture a document type gets, read from its slug. Spellings vary by
 * country — driving-licence, drivers-license, driver-licence — so the licence
 * match is on the shared "driv" stem.
 */
const iconFor = (slug) => {
  if (slug.includes('passport')) return 'passport';
  if (slug.includes('driv')) return 'vehicle';
  return 'card';
};

const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/**
 * Uploads a source file at most once per run and hands the same storage key to
 * every row that wants it — twenty countries sharing the card icon should not
 * mean twenty copies of the same 264 bytes on disk.
 */
const makeIconUploader = () => {
  const uploaded = new Map();

  return async (icon) => {
    if (uploaded.has(icon)) return uploaded.get(icon);

    const file = ICON_SOURCES[icon];
    const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
    if (!mimeType) throw new Error(`${file} is not a png, jpg, webp or svg`);

    const buffer = await fs.readFile(path.join(ASSET_DIR, file));
    const key = await putObject({
      visibility: 'public',
      folder: 'documents',
      fileName: buildFileName({ kind: 'document-type', parts: [icon], mimeType, originalName: file }),
      buffer,
    });

    uploaded.set(icon, key);
    logger.info(`uploaded ${icon}: ${buildPublicUrl(key)}`);
    return key;
  };
};

const run = async () => {
  const force = process.argv.includes('--force');

  await connectDatabase();
  await ensureStorageDirs();

  const uploadIcon = makeIconUploader();
  const types = await DocumentType.find({}).sort({ countryCode: 1, sortOrder: 1 });

  if (types.length === 0) {
    logger.warn('No document types in the database — run npm run seed first');
    await disconnectDatabase();
    process.exit(1);
  }

  const replaced = new Set();
  let stored = 0;
  let skipped = 0;
  let failed = 0;

  for (const type of types) {
    const label = `${type.countryCode}/${type.slug}`;

    if (type.iconKey && !force) {
      logger.info(`${label}: already has ${type.iconKey} — skipped (use --force to replace)`);
      skipped += 1;
      continue;
    }

    const icon = iconFor(type.slug);

    let key;
    try {
      key = await uploadIcon(icon);
    } catch (error) {
      logger.warn(`${label}: ${icon} not stored (${error.message}) — skipped`);
      failed += 1;
      continue;
    }

    const previous = type.iconKey;
    type.iconKey = key;
    await type.save();

    // Only recorded here, never deleted inside the loop: keys are shared between
    // rows, so a file is safe to remove only once every row has been repointed.
    if (previous && previous !== key) replaced.add(previous);

    logger.info(`${label}: ${icon} -> ${buildPublicUrl(key)}`);
    stored += 1;
  }

  for (const key of replaced) {
    const stillUsed = await DocumentType.exists({ iconKey: key });
    if (stillUsed) continue;
    await deleteObject({ visibility: 'public', key });
    logger.info(`removed superseded ${key}`);
  }

  logger.info(`Document type icons stored: ${stored}, skipped: ${skipped}, failed: ${failed}`);

  await disconnectDatabase();
  process.exit(failed > 0 ? 1 : 0);
};

run().catch(async (error) => {
  logger.error('Document icon seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
