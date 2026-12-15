/**
 * Retires interests that the seed no longer lists.
 *
 *   npm run retire:interests          # report only
 *   npm run retire:interests -- --apply
 *
 * Why this exists as a separate script rather than as part of `seed.js`:
 * seeding **upserts and never deletes**, deliberately. A seed run is something
 * people do casually, and a script that quietly removed rows would be one edit
 * away from deleting an interest a thousand users had already picked.
 *
 * The problem it solves is real all the same. When the catalog was corrected to
 * match the design — Music's genres replaced by activities, Tech's list widened —
 * the retired rows stayed behind, and because `sortOrder` restarts at 1 for each
 * new list they **interleaved** with the new ones:
 *
 *     Hip-Hop, Jam Session, Rock, Open Mic, Jazz, DJ Night, Pop, ...
 *
 * which is what the Category and Activity dropdowns on screen 41 then rendered.
 *
 * **Deactivates rather than deletes.** Every catalog read filters on
 * `isActive: true`, so flipping the flag removes a row from every dropdown while
 * leaving it resolvable by id — a profile that already references it keeps
 * working, and an accidental run is undone by flipping the flag back. Deleting
 * would orphan those references with nothing to restore them from.
 *
 * Dry by default. Nothing changes until `--apply` is passed.
 */
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Interest, InterestCategory } from './models/catalog.model.js';
import { logger } from './utils/logger.js';

/**
 * The slugs the seed currently defines, read out of `seed.js` itself.
 *
 * Parsed rather than duplicated here on purpose: a second hand-maintained copy of
 * the catalog is exactly the kind of thing that drifts, and the drift would show
 * up as this script retiring something the seed had just created.
 */
const currentSlugs = async () => {
  const fs = await import('node:fs');
  const url = new URL('./seed.js', import.meta.url);
  const source = fs.readFileSync(url, 'utf8');

  const block = source.match(/const INTEREST_CATEGORIES = \[([\s\S]*?)\n\];/);
  if (!block) throw new Error('Could not find INTEREST_CATEGORIES in seed.js');

  const slugify = (value) =>
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const labels = [...block[1].matchAll(/interests: \[([\s\S]*?)\]/g)].flatMap((match) =>
    [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  );

  if (!labels.length) throw new Error('Parsed no interest labels from seed.js');
  return new Set(labels.map(slugify));
};

const run = async () => {
  const apply = process.argv.includes('--apply');

  await connectDatabase();

  const keep = await currentSlugs();
  const categories = new Map(
    (await InterestCategory.find().lean()).map((c) => [String(c._id), c.label])
  );

  const stale = await Interest.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
  const doomed = stale.filter((row) => !keep.has(row.slug));

  logger.info(`Seed defines ${keep.size} interests; ${stale.length} are active in the database.`);

  if (!doomed.length) {
    logger.info('Nothing to retire — the active catalog already matches the seed.');
    await disconnectDatabase();
    return;
  }

  for (const row of doomed) {
    logger.info(`  retire  ${row.label}  (${row.slug})  from ${categories.get(String(row.category)) ?? '?'}`);
  }

  if (!apply) {
    logger.info(`${doomed.length} would be deactivated. Re-run with --apply to do it.`);
    await disconnectDatabase();
    return;
  }

  const result = await Interest.updateMany(
    { _id: { $in: doomed.map((row) => row._id) } },
    { $set: { isActive: false } }
  );

  logger.info(`Deactivated ${result.modifiedCount} interest(s). They remain resolvable by id.`);
  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error(`Retire failed: ${error.message}`);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
