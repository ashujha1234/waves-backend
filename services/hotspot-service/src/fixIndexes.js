/**
 * Rebuilds the two indexes whose original definitions blocked drafts.
 *
 *   npm run fix:indexes
 *
 * ## `location.point` — 2dsphere
 *
 * `point.type` defaults to `'Point'`, so a draft with no location saved as
 * `{ type: 'Point' }` with no coordinates. A plain 2dsphere index rejects that
 * with "Can't extract geo keys", so parking a form before choosing a meeting
 * point failed. The replacement is partial, indexing only hotspots that actually
 * have coordinates.
 *
 * ## `slug` — unique
 *
 * The original index was `{ unique: true, sparse: true }`. Sparse skips only the
 * documents where the field is **absent**; a field set to `null` is indexed like
 * any other value. Since `slug` defaults to `null` and drafts never get one, the
 * second draft ever created collided with the first on a field the host had not
 * touched — `E11000 duplicate key error ... slug_1 dup key: { slug: null }`.
 *
 * The replacement indexes only documents whose slug is actually a string, so any
 * number of hotspots may sit at `null` while published slugs stay unique.
 *
 * Idempotent, and safe to run against a live database: it checks the existing
 * index first and does nothing if the partial one is already in place. The gap
 * between dropping and creating is a few milliseconds during which two
 * simultaneous publishes could in principle claim the same slug — vanishingly
 * unlikely, and `claimSlug` already retries on collision.
 */
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { HostPayoutAccount } from './models/hostPayoutAccount.model.js';
import { Hotspot } from './models/hotspot.model.js';
import { Participant } from './models/participant.model.js';
import { logger } from './utils/logger.js';

const NAME = 'slug_1';
const WANTED = { slug: { $type: 'string' } };

const run = async () => {
  await connectDatabase();
  const collection = Hotspot.collection;

  await rebuildSlugIndex(collection);
  await rebuildGeoIndex(collection);
  await createEntryPassIndex(Participant.collection);
  await backfillParticipantStatus(Participant.collection);
  await migratePayoutAccounts(HostPayoutAccount.collection);

  await disconnectDatabase();
};

/**
 * Gives a `status` to participant rows written before the field existed.
 *
 * These rows predate `PARTICIPANT_STATUSES` and carry no `status` and no
 * `payment` at all. A schema default does not help: defaults apply when a
 * document is created, never retroactively on read, so the rows stay statusless
 * for good.
 *
 * The damage is quiet and total. Every capacity query in this service filters on
 * `status: { $in: OCCUPYING_STATUSES }`, so a legacy row is invisible to all of
 * them while still being counted in the hotspot's stored `joinedCount`. On the
 * database this ran against, six published hotspots each reported a
 * `joinedCount` of 1–4 against **zero** occupying rows. The consequences reach
 * the new endpoints directly: `GET /hotspots/{id}/pass` answers 409 for somebody
 * who is genuinely attending, and `/requests/me` reports `state: "none"` to
 * someone holding a seat.
 *
 * `going` is the right value to assume. These rows were all written when `going`
 * was the only status there was, so it is what they meant — not a guess.
 * `payment.status` is set from the hotspot's own pricing: `not_required` on a free
 * hotspot, and `pending` on a paid one, because nothing recorded a payment for
 * them and claiming otherwise would invent revenue.
 */
const backfillParticipantStatus = async (collection) => {
  const stale = await collection.countDocuments({ status: { $in: [null, undefined] } });

  if (!stale) {
    logger.info('No statusless participant rows. Nothing to backfill.');
    return;
  }

  logger.info(`Backfilling ${stale} participant row(s) with no status.`);

  const paidHotspotIds = await Hotspot.find({ 'pricing.mode': 'paid' }).distinct('_id');

  const free = await collection.updateMany(
    { status: { $in: [null, undefined] }, hotspot: { $nin: paidHotspotIds } },
    {
      $set: {
        status: 'going',
        'payment.status': 'not_required',
        'payment.amount': 0,
        'payment.currency': 'INR',
      },
    }
  );

  /**
   * Paid hotspots get `pending`, and deliberately no `holdExpiresAt`.
   *
   * A hold needs a clock, and inventing one now would hand these people a
   * deadline they were never told about and then expire their seat — many of them
   * have already turned up and played. They keep the seat; the money is simply
   * recorded as outstanding for the host to settle.
   */
  const paid = await collection.updateMany(
    { status: { $in: [null, undefined] }, hotspot: { $in: paidHotspotIds } },
    {
      $set: {
        status: 'going',
        'payment.status': 'pending',
        'payment.currency': 'INR',
        'payment.holdExpiresAt': null,
      },
    }
  );

  logger.info(
    `Backfilled ${free.modifiedCount} on free hotspots and ${paid.modifiedCount} on paid ones.`
  );

  const remaining = await collection.countDocuments({ status: { $in: [null, undefined] } });
  if (remaining) throw new Error(`${remaining} participant row(s) still have no status`);
};

/**
 * The entry-pass code index, created here rather than left to autoIndex.
 *
 * Same partial-versus-sparse trap as the slug above, and it bites harder: every
 * participant row starts life with `entryPass.code: null`, so a sparse unique
 * index would treat all of them as one key and the second person to join
 * *anything* would collide on a field neither of them has.
 *
 * Idempotent — checks the filter expression and does nothing when the right index
 * is already there. Run it before deploying the pass endpoint against a database
 * that has participant rows in it; without the index, two attendees could in
 * principle be minted the same code, and the scanner would admit the wrong one.
 */
const PASS_NAME = 'hotspot_1_entryPass.code_1';
const PASS_FILTER = { 'entryPass.code': { $type: 'string' } };

const createEntryPassIndex = async (collection) => {
  const existing = (await collection.indexes()).find((index) => index.name === PASS_NAME);

  if (existing && JSON.stringify(existing.partialFilterExpression) === JSON.stringify(PASS_FILTER)) {
    logger.info('Partial entry-pass index already in place. Nothing to do.');
    return;
  }

  if (existing) {
    logger.info(`Dropping ${PASS_NAME} (wrong filter — would collide on null codes)`);
    await collection.dropIndex(PASS_NAME);
  }

  await collection.createIndex(
    { hotspot: 1, 'entryPass.code': 1 },
    { unique: true, partialFilterExpression: PASS_FILTER, name: PASS_NAME }
  );

  const issued = await collection.countDocuments(PASS_FILTER);
  logger.info(`Partial entry-pass index created. ${issued} pass(es) issued so far.`);
};

const rebuildSlugIndex = async (collection) => {
  const indexes = await collection.indexes();
  const existing = indexes.find((index) => index.name === NAME);

  if (!existing) {
    logger.info('No slug index found — creating the partial one.');
  } else if (JSON.stringify(existing.partialFilterExpression) === JSON.stringify(WANTED)) {
    logger.info('Partial slug index already in place. Nothing to do.');
    return;
  } else {
    // Refuse to proceed if real slugs would violate uniqueness under the new
    // index — better to stop here than to drop a constraint and fail to restore it.
    const duplicates = await collection
      .aggregate([
        { $match: { slug: { $type: 'string' } } },
        { $group: { _id: '$slug', n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ])
      .toArray();

    if (duplicates.length) {
      throw new Error(
        `Refusing to rebuild: ${duplicates.length} slug(s) are already duplicated — ` +
          duplicates.map((d) => d._id).join(', ')
      );
    }

    logger.info(`Dropping ${NAME} (${JSON.stringify({ sparse: existing.sparse, unique: existing.unique })})`);
    await collection.dropIndex(NAME);
  }

  await collection.createIndex(
    { slug: 1 },
    { unique: true, partialFilterExpression: WANTED, name: NAME }
  );

  const [withSlug, withoutSlug] = await Promise.all([
    collection.countDocuments({ slug: { $type: 'string' } }),
    collection.countDocuments({ slug: { $not: { $type: 'string' } } }),
  ]);

  logger.info(`Partial slug index created. ${withSlug} hotspot(s) indexed, ${withoutSlug} exempt.`);
};

const GEO_NAME = 'location.point_2dsphere';
const GEO_FILTER = { 'location.point.coordinates': { $exists: true } };

const rebuildGeoIndex = async (collection) => {
  const existing = (await collection.indexes()).find((index) => index.name === GEO_NAME);

  if (existing && JSON.stringify(existing.partialFilterExpression) === JSON.stringify(GEO_FILTER)) {
    logger.info('Partial 2dsphere index already in place. Nothing to do.');
    return;
  }

  if (existing) {
    logger.info(`Dropping ${GEO_NAME} (indexes every hotspot, including unplaced drafts)`);
    await collection.dropIndex(GEO_NAME);
  }

  await collection.createIndex(
    { 'location.point': '2dsphere' },
    { partialFilterExpression: GEO_FILTER, name: GEO_NAME }
  );

  const placed = await collection.countDocuments(GEO_FILTER);
  logger.info(`Partial 2dsphere index created. ${placed} hotspot(s) searchable by distance.`);
};

/**
 * Payout accounts went from one per host to several (2026-09-27).
 *
 * The old schema made `userId` unique, so a host's second account failed with
 * E11000 on `userId_1`. That index is dropped for a plain one, and rows from
 * before the change get what the new code reads: `seq: 1`, `isDefault: true`
 * (each was its host's only account), `providerEmail` = the email Razorpay
 * was given, and `submittedAt` / `statusChangedAt` from the row's own dates.
 */
const migratePayoutAccounts = async (collection) => {
  const indexes = await collection.indexes().catch(() => []);
  const old = indexes.find((index) => index.name === 'userId_1' && index.unique);
  if (old) {
    logger.info('Dropping unique userId_1 on hostpayoutaccounts (hosts may now have several accounts)');
    await collection.dropIndex('userId_1');
  }
  await collection.createIndex({ userId: 1 }, { name: 'userId_1' });

  const legacy = await collection.find({ seq: { $exists: false } }).toArray();
  for (const row of legacy) {
    await collection.updateOne(
      { _id: row._id },
      {
        $set: {
          seq: 1,
          isDefault: true,
          removedAt: null,
          providerEmail: row.providerEmail ?? row.email ?? null,
          submittedAt: row.submittedAt ?? (row.step === 'configured' ? row.createdAt : null),
          statusChangedAt: row.statusChangedAt ?? row.updatedAt ?? row.createdAt,
        },
      }
    );
  }
  logger.info(`Payout accounts migrated: ${legacy.length} legacy row(s) given seq, isDefault and providerEmail.`);
};

run().catch(async (error) => {
  logger.error('Slug index rebuild failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
