/**
 * Takes hosts off their own hotspots, and gives the spot back.
 *
 *   npm run drop:host-seats              # report only
 *   npm run drop:host-seats -- --apply
 *
 * Run it from `services/hotspot-service`. It is not wired into the root package,
 * so `npm run drop:host-seats` at the repo root answers `Missing script`.
 *
 * Create, publish-a-draft and duplicate used to write a `role: 'host'`
 * participant row and start `joinedCount` at 1. That is gone — see
 * `utils/seating.js` for why the arithmetic never worked — but every hotspot
 * made under the old flow still carries the row and the inflated count, so
 * `spotsLeft` is one short and the payments screen expects one head's money
 * less than `totalCost`. This repairs those.
 *
 * Two passes, because the damage outlived its own evidence:
 *
 *   1. Every hotspot with a `role: 'host'` row — delete the row, recount.
 *   2. Every hotspot without one — recount anyway. A host row deleted by hand or
 *      by a test teardown takes the only pointer to the phantom spot with it and
 *      leaves the count behind; the run this was written for turned up a
 *      published hotspot at `joinedCount: 1` against zero participant rows.
 *
 * `revenue` is deliberately untouched. A host row was always `not_required`, so
 * it never moved money, and `collected` is a historical sum that must not be
 * rewritten by a migration.
 *
 * Dry by default. Nothing is written until `--apply` is passed.
 */
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Hotspot } from './models/hotspot.model.js';
import { OCCUPYING_STATUSES, Participant } from './models/participant.model.js';
import { logger } from './utils/logger.js';

const occupyingRows = (hotspotId) =>
  Participant.countDocuments({ hotspot: hotspotId, status: { $in: OCCUPYING_STATUSES } });

/**
 * What `funnel.joined` should become once the host's own join comes out of it.
 *
 * Two rules, both learned the hard way.
 *
 * It is **not** floored at the live headcount. That looked right and was not:
 * plenty of rows carry a tally *below* their headcount (old seed data writes
 * `joined: 0`), and a floor turned this into a write that invented history —
 * `0 -> 2` on a hotspot whose funnel nobody had ever filled in.
 *
 * And it is only ever applied to a hotspot whose host row **this run** deleted.
 * Subtracting one is a fact about that deletion, not a repair that converges, so
 * a second run over an already-migrated hotspot would eat another join and keep
 * going. That is why the general recount below leaves the funnel alone.
 */
const funnelAfter = (hotspot, occupied) => {
  const joined = hotspot.funnel?.joined ?? 0;
  return joined > occupied ? Math.max(joined - 1, occupied) : joined;
};

/**
 * Recounts one hotspot from the rows that are actually there.
 *
 * Recomputed rather than decremented. A blind `$inc: -1` is only correct if the
 * stored number was correct to begin with, and on hotspots this old it
 * frequently was not — holds released before `fixIndexes.js` ran left counts
 * adrift. `joinedCount` is *defined* as the number of occupying rows, so
 * counting them cannot be the wrong answer.
 *
 * `hadHostRow` decides whether the funnel moves with it. Only a hotspot this run
 * just took a host row off has a phantom join to give back; everywhere else the
 * tally is left exactly as found, which is what makes the script safe to run
 * twice.
 *
 * Returns what it did (or would do), so it can report before writing.
 */
const recount = async (hotspot, { apply, hadHostRow, pendingDeletes = 0 }) => {
  // In report mode nothing has been deleted yet, so the host's row is still
  // being counted. Subtracting it is what makes the dry run print the number the
  // apply will actually leave behind.
  const occupied = (await occupyingRows(hotspot._id)) - pendingDeletes;
  const joined = hotspot.funnel?.joined ?? 0;
  const funnelJoined = hadHostRow ? funnelAfter(hotspot, occupied) : joined;

  if (hotspot.joinedCount === occupied && joined === funnelJoined) return null;

  if (apply) {
    await Hotspot.updateOne(
      { _id: hotspot._id },
      { $set: { joinedCount: occupied, 'funnel.joined': funnelJoined } }
    );
  }

  return { from: hotspot.joinedCount, to: occupied, funnelFrom: joined, funnelTo: funnelJoined };
};

const run = async () => {
  const apply = process.argv.includes('--apply');

  await connectDatabase();

  const hostRows = await Participant.find({ role: 'host' })
    .select('_id hotspot userId status')
    .lean();

  logger.info(`Host participant rows found: ${hostRows.length}`);

  /**
   * The count only loses a spot for a row that was holding one.
   *
   * A host row was always created as `going`, but one could have been left,
   * expired or waitlisted by hand since. Subtracting for those would push
   * `joinedCount` below the number of people actually on the hotspot and hand it
   * a phantom free place — the exact bug in the other direction. The recount
   * handles this on its own; the tally below is only so the report says it.
   */
  const occupying = new Set(OCCUPYING_STATUSES);
  const frees = hostRows.filter((row) => occupying.has(row.status)).length;

  if (hostRows.length) {
    logger.info(`Rows holding a spot (joinedCount will drop by 1): ${frees}`);
    logger.info(`Rows holding nothing (row deleted, count untouched): ${hostRows.length - frees}`);

    if (!apply) {
      for (const row of hostRows.slice(0, 10)) {
        logger.info(
          `  would remove host ${row.userId} from ${row.hotspot}` +
            (occupying.has(row.status) ? ' and free a spot' : '')
        );
      }
      if (hostRows.length > 10) logger.info(`  ... and ${hostRows.length - 10} more`);
    } else {
      const deleted = await Participant.deleteMany({ _id: { $in: hostRows.map((r) => r._id) } });
      logger.info(`Deleted ${deleted.deletedCount} host row(s).`);
    }
  }

  /**
   * Both passes are the same recount, so they are one loop over every hotspot.
   *
   * Splitting them by "had a host row" only ever mattered for the deletion above
   * and for the funnel — the `joinedCount` repair is identical either way, and
   * running it over everything is what catches the hotspots whose host row had
   * already gone.
   *
   * `hostSeats` carries both facts into the recount: whether this hotspot had a
   * host row at all (so the funnel moves only there), and how many of its
   * occupying rows the deletion above accounts for. In report mode nothing has
   * been deleted yet, so subtracting that count is what makes the dry run print
   * the number the apply will actually leave behind.
   */
  const hostSeats = new Map();
  for (const row of hostRows) {
    const key = String(row.hotspot);
    const seen = hostSeats.get(key) ?? { rows: 0, occupying: 0 };
    seen.rows += 1;
    if (occupying.has(row.status)) seen.occupying += 1;
    hostSeats.set(key, seen);
  }

  const all = await Hotspot.find({}).select('name joinedCount funnel');
  const changes = [];

  for (const hotspot of all) {
    const seen = hostSeats.get(String(hotspot._id));
    const change = await recount(hotspot, {
      apply,
      hadHostRow: Boolean(seen),
      // Already gone from the collection once `--apply` has run the delete.
      pendingDeletes: apply ? 0 : (seen?.occupying ?? 0),
    });
    if (change) changes.push({ name: hotspot.name, ...change });
  }

  logger.info(`${apply ? 'Corrected' : 'Would correct'} counts on ${changes.length} hotspot(s).`);

  for (const c of changes.slice(0, 10)) {
    logger.info(
      `  ${String(c.name ?? '').slice(0, 30).padEnd(30)} joined ${c.from} -> ${c.to}` +
        (c.funnelFrom === c.funnelTo ? '' : `, funnel ${c.funnelFrom} -> ${c.funnelTo}`)
    );
  }
  if (changes.length > 10) logger.info(`  ... and ${changes.length - 10} more`);

  if (!apply) logger.info('Re-run with --apply to write.');

  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error(`Drop host seats failed: ${error.message}`);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
