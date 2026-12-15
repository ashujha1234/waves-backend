/**
 * Seeds the requirement and tag catalogs owned by this service.
 *
 *   npm run seed
 *   npm run seed -- --prune    # also deactivate requirements not listed here
 *
 * Idempotent — upserted by slug, so running it twice changes nothing. Uploaded
 * icons are left alone; only labels, activity mappings and order are rewritten.
 * Categories and activities are seeded by user-service, not here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { HotspotTag, Requirement } from './models/catalog.model.js';
import { logger } from './utils/logger.js';
import { ensureDefaultRequirementIcon } from './utils/storage.js';

/**
 * What to bring, per activity — read from the designer's icon set.
 *
 * `assets/activity-requirement-icons/manifest.json` is written by
 * `node tools/importActivityRequirementIcons.mjs` from the designer's
 * "Imp Assets/Activity Requirement Icons" drop (Dec 2026): one entry per activity slug, one
 * item per icon, and **the icon's file name is the label**. That makes the
 * artwork the single source: a requirement exists because the designer drew it,
 * and its wording is the designer's. Adding or renaming one is a matter of
 * changing the drop and re-running the import, not of editing a table here that
 * could drift from the pictures.
 *
 * The seed inverts it into the requirement rows the database stores, merging a
 * label that appears under several activities into one row: Microphone is a
 * single requirement mapped to five music activities, each pairing carrying its
 * own artwork (see `seed:activity-requirement-icons`).
 *
 * Keys are Interest **slugs** owned by user-service. They are not verifiable from
 * here — this service never opens waves_user — so a key that matches no interest
 * fails silently as a requirement nobody ever sees. `npm run seed` prints every
 * slug it references so a mismatch is caught by reading, not by a bug report.
 *
 * **There are no universal rows any more.** Every requirement belongs to the
 * activities whose icons include it. Yoga, Gym, Language, Illustration, Dance
 * and Theatre have no icons in the drop and so, by product decision, no
 * requirements at all — a universal row would have put one under them. Run with
 * `--prune` once after switching, or the old universal "Water bottle" row and
 * every label the designer renamed will linger.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Repo root is three levels up from services/hotspot-service/src. */
const MANIFEST =
  process.env.ACTIVITY_REQUIREMENT_MANIFEST ||
  path.resolve(HERE, '../../../assets/activity-requirement-icons/manifest.json');

const loadRequirementsByActivity = () => JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

/**
 * Inverts the by-activity manifest into the requirement rows the database stores.
 *
 * Order is first-seen, so `sortOrder` groups the tiles roughly the way the
 * manifest reads.
 */
const buildRequirements = (byActivity) => {
  const rows = new Map();

  for (const [activity, items] of Object.entries(byActivity)) {
    for (const { label, optional } of items) {
      const slug = slugify(label);
      if (!rows.has(slug)) rows.set(slug, { slug, label, activities: [] });
      rows.get(slug).activities.push({ slug: activity, isOptional: Boolean(optional) });
    }
  }

  return [...rows.values()];
};

const TAGS = [
  'All levels',
  'Casual play',
  'Bring a friend',
  'Beginners welcome',
  'Competitive',
  'Women only',
];

const slugify = (value) =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const upsert = (Model, filter, doc) =>
  Model.findOneAndUpdate(filter, { $set: doc }, { upsert: true, new: true, setDefaultsOnInsert: true });

const run = async () => {
  await connectDatabase();

  // Written before the rows that point at it, so the create form never renders a
  // tile whose icon 404s.
  await ensureDefaultRequirementIcon();

  const byActivity = loadRequirementsByActivity();
  const requirements = buildRequirements(byActivity);
  for (const [index, { slug, label, activities }] of requirements.entries()) {
    // The row's `iconKey` is deliberately absent from the update: re-running the
    // seed must not wipe an icon an admin has since uploaded through
    // POST /admin/requirements/{id}/icon. Each pairing's own icon is carried over
    // by activity slug for the same reason — `activities` is rewritten whole.
    const existing = await Requirement.findOne({ slug }).select('activities');
    const icons = new Map((existing?.activities ?? []).map((entry) => [entry.slug, entry.iconKey]));
    const merged = activities.map((entry) => ({ ...entry, iconKey: icons.get(entry.slug) ?? null }));

    await upsert(
      Requirement,
      { slug },
      { slug, label, activities: merged, sortOrder: index + 1, isActive: true }
    );
  }
  logger.info(`Requirements seeded: ${requirements.length}`);

  // Printed so a key that no longer matches an Interest in user-service is caught
  // by reading this output, rather than as a requirement that quietly never
  // appears. This service cannot check them itself — it never opens waves_user.
  const activitySlugs = Object.keys(byActivity).sort();
  logger.info(
    `Activity slugs referenced (${activitySlugs.length}, must exist in user-service): ${activitySlugs.join(', ')}`
  );

  // Rows from an earlier seed whose labels have since changed — "Shin Guard"
  // became "Shin guards", "Bat" became "Cricket bat" — survive as orphans with no
  // activity mapping, which reads as *universal* and puts a stray tile under
  // every activity. Deactivating is opt-in because this catalog also holds
  // whatever an admin created by hand, and quietly switching those off on a
  // routine reseed is not the seed's call to make.
  const known = new Set(requirements.map((item) => item.slug));
  const extra = (await Requirement.find({ isActive: true }).select('slug')).filter(
    (item) => !known.has(item.slug)
  );

  if (extra.length && process.argv.includes('--prune')) {
    await Requirement.updateMany(
      { slug: { $in: extra.map((item) => item.slug) } },
      { $set: { isActive: false } }
    );
    logger.info(`Deactivated ${extra.length} requirement(s): ${extra.map((i) => i.slug).join(', ')}`);
  } else if (extra.length) {
    logger.warn(
      `${extra.length} active requirement(s) are not in this seed and will show under every ` +
        `activity: ${extra.map((i) => i.slug).join(', ')}. Re-run with --prune to deactivate them.`
    );
  }

  // Rows written before tags had a moderation status have no `status` field at
  // all, and a schema default only applies to new documents — so without this
  // they would match neither the public filter nor the pending queue and simply
  // vanish. Custom ones go to moderation, which is the conservative reading;
  // curated ones were already vetted by whoever seeded them.
  const backfilled = await HotspotTag.bulkWrite([
    {
      updateMany: {
        filter: { status: { $exists: false }, isCustom: true },
        update: { $set: { status: 'pending' } },
      },
    },
    {
      updateMany: {
        filter: { status: { $exists: false }, isCustom: { $ne: true } },
        update: { $set: { status: 'approved' } },
      },
    },
  ]);
  if (backfilled.modifiedCount) {
    logger.info(`Backfilled moderation status on ${backfilled.modifiedCount} tag(s)`);
  }

  for (const label of TAGS) {
    const slug = slugify(label);
    // `status: approved` and `isCustom: false` together are what make these the
    // curated chips: approved so they are suggested at all, not-custom so they
    // sort above organic tags however often those get used.
    //
    // `usageCount` is deliberately absent from the update — it is a real count of
    // hotspots, and resetting it on every reseed would undo the ordering among
    // whatever organic tags have since been approved.
    await upsert(HotspotTag, { slug }, { slug, label, isCustom: false, status: 'approved' });
  }
  logger.info(`Tags seeded: ${TAGS.length}`);

  const pending = await HotspotTag.countDocuments({ status: 'pending' });
  if (pending) {
    logger.info(`${pending} tag(s) awaiting moderation — GET /admin/tags`);
  }

  await disconnectDatabase();
  logger.info('Seed complete');
};

run().catch(async (error) => {
  logger.error('Seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
