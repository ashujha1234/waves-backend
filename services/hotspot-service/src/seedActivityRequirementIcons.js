import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Requirement } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import { refreshRequirementIconUrls } from './utils/hotspotUrlRefresh.js';
import { isRequirementIconInUse } from './utils/requirementIcons.js';
import {
  buildFileName,
  buildPublicUrl,
  deleteObject,
  ensureStorageDirs,
  putObject,
} from './utils/storage.js';

/**
 * Attaches the designer's per-activity artwork to each activity-requirement
 * pairing, so GET /catalog/requirements?activityId=… returns the Karaoke
 * microphone under Karaoke and the Singing one under Singing.
 *
 *   npm run seed -- --prune                          # rows first
 *   npm run seed:activity-requirement-icons
 *   npm run seed:activity-requirement-icons -- --force
 *
 * **The folder layout is the mapping.** `assets/activity-requirement-icons/
 * football/shin-guards.svg` goes to the pairing (requirement `shin-guards`,
 * activity `football`). The folder is produced from the designer's drop by
 * `node tools/importActivityRequirementIcons.mjs`.
 *
 * A row's own `iconKey` — what the unfiltered catalog shows — is set to the first
 * pairing's artwork when it has none (or always, with `--force`), so the filter
 * sheet that lists every requirement is not a wall of placeholders either.
 *
 * Idempotent: a pairing that already has an icon is skipped. With `--force` the
 * file here replaces it, and the old file is deleted once nothing points at it.
 *
 * Finally, hotspots keep a frozen copy of each requirement's `iconUrl`. Those are
 * refreshed from the catalog, so hotspots created before this ran stop showing
 * icons that 404. Only the URL is touched; label and optional flag stay frozen.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/hotspot-service/src. */
const ASSET_DIR =
  process.env.ACTIVITY_REQUIREMENT_ICON_DIR ||
  path.resolve(HERE, '../../../assets/activity-requirement-icons');

const MIME_TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

/** activity slug -> Map(requirement slug -> file name) */
const readAssets = async () => {
  const out = new Map();
  for (const entry of await fs.readdir(ASSET_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const files = (await fs.readdir(path.join(ASSET_DIR, entry.name))).filter(
      (file) => MIME_TYPES[path.extname(file).toLowerCase()]
    );
    out.set(
      entry.name,
      new Map(files.map((file) => [path.basename(file, path.extname(file)), file]))
    );
  }
  return out;
};

const run = async () => {
  const force = process.argv.includes('--force');
  const assets = await readAssets();

  await connectDatabase();
  await ensureStorageDirs();

  const replaced = new Set();
  let stored = 0;
  let skipped = 0;
  const unmatched = [];

  for (const [activity, files] of assets) {
    for (const [slug, file] of files) {
      const row = await Requirement.findOne({ slug });
      const pairing = row?.activities.find((entry) => entry.slug === activity);
      if (!pairing) {
        unmatched.push(`${activity}/${file}`);
        continue;
      }

      if (pairing.iconKey && !force) {
        skipped += 1;
        continue;
      }

      const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
      const key = await putObject({
        folder: `requirements/${activity}`,
        fileName: buildFileName({ kind: 'requirement', parts: [activity, slug], mimeType, originalName: file }),
        buffer: await fs.readFile(path.join(ASSET_DIR, activity, file)),
      });

      if (pairing.iconKey && pairing.iconKey !== key) replaced.add(pairing.iconKey);
      pairing.iconKey = key;

      // The row's fallback, for the unfiltered catalog.
      if (!row.iconKey || force) {
        if (row.iconKey && row.iconKey !== key && !row.activities.some((e) => e.iconKey === row.iconKey)) {
          replaced.add(row.iconKey);
        }
        row.iconKey = row.activities.find((entry) => entry.iconKey)?.iconKey ?? key;
      }

      await row.save();
      logger.info(`${activity}/${slug} -> ${buildPublicUrl(key)}`);
      stored += 1;
    }
  }

  // A file with no pairing is a requirement renamed in the drop but not reseeded,
  // or the other way round. Reported, since it is an icon that will never show.
  for (const item of unmatched) {
    logger.warn(`${item}: no matching requirement/activity pairing — run "npm run seed" first`);
  }

  // Hotspots first: their frozen URLs must move to the new files before the old
  // ones can be judged unused and deleted.
  const hotspots = await refreshRequirementIconUrls();

  for (const key of replaced) {
    if (await isRequirementIconInUse(key)) continue;
    await deleteObject({ key });
    logger.info(`removed superseded ${key}`);
  }

  const missing = await Requirement.countDocuments({
    isActive: true,
    activities: { $elemMatch: { iconKey: null } },
  });
  logger.info(
    `Pairing icons stored: ${stored}, skipped (already set): ${skipped}, ` +
      `unmatched files: ${unmatched.length}, active rows with a pairing still on the placeholder: ${missing}, ` +
      `hotspots refreshed: ${hotspots}`
  );

  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('Activity requirement icon seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
