import { Hotspot } from '../models/hotspot.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { OCCUPYING_STATUSES, Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { Review } from '../models/review.model.js';
import { notify } from '../services/notification.client.js';

import { ApiError } from './ApiError.js';
import { releaseSeat } from './leave.js';
import { logger } from './logger.js';
import { buildPublicUrl } from './storage.js';

/**
 * What hotspot-service knows about a person, for the Delete Account screen — and
 * the cleanup once user-service has gone ahead (1 Oct 2026 own-profile contract,
 * ruling 2). Called service-to-service only, via routes/internal.routes.js.
 */

const toMajor = (minor) => Math.round(minor ?? 0) / 100;

/** Live or upcoming: published and not yet ended (no end recorded = not ended). */
const notEnded = (now) => ({
  status: 'published',
  $or: [{ endsAt: { $gt: now } }, { endsAt: null }],
});

/**
 * The host's money on each hotspot that has been captured but not yet released
 * to them, in **minor units**, keyed by hotspot id.
 *
 * ### Definition (used for `heldAmount` and `balance.unwithdrawn`)
 *
 * For every Payment on a hotspot this user hosts (soft-deleted and hidden ones
 * included — the money is real either way) with `status: 'captured'` — so
 * refunded rows are excluded, and a refund the provider rejected (the row is
 * put back to `captured`) is still counted, because that money has not left:
 *
 *   - **Paid through the host's linked account** (`payoutAccountId` set): the
 *     host share (`amountMinor` — the host's price; the 2% processing fee is never
 *     the host's and the platform fee is 0) is sitting on Razorpay Route
 *     `on_hold` until `payoutHoldUntil` (= `endsAt + PAYOUT_DELAY_HOURS`).
 *     Counted while `payoutHoldUntil` is in the future, **or null** (release
 *     time unknown — counted rather than assumed released). Once the hold has
 *     passed, Razorpay settles it to the host's bank and it is no longer held.
 *   - **No linked account** (`payoutAccountId` null): the money sits in the
 *     platform's balance, owed to the host by hand. Counted until the host's
 *     hotspot is marked settled (`revenue.payoutStatus === 'settled'`, POST
 *     /hotspots/{id}/payout/settle).
 *
 * Reported in rupees (minor / 100), the unit every other figure in the API uses.
 */
const heldMinorByHotspot = async (hotspots, now) => {
  if (!hotspots.length) return new Map();
  const settled = new Set(
    hotspots.filter((h) => h.revenue?.payoutStatus === 'settled').map((h) => String(h._id))
  );

  const rows = await Payment.aggregate([
    { $match: { hotspot: { $in: hotspots.map((h) => h._id) }, status: 'captured' } },
    {
      $group: {
        _id: '$hotspot',
        onLinkedHold: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ne: [{ $ifNull: ['$payoutAccountId', null] }, null] },
                  {
                    $or: [
                      { $eq: [{ $ifNull: ['$payoutHoldUntil', null] }, null] },
                      { $gt: ['$payoutHoldUntil', now] },
                      // Held because of a report (utils/reportHold.js).
                      { $eq: ['$reportHold.active', true] },
                    ],
                  },
                ],
              },
              '$amountMinor',
              0,
            ],
          },
        },
        withPlatform: {
          $sum: { $cond: [{ $eq: [{ $ifNull: ['$payoutAccountId', null] }, null] }, '$amountMinor', 0] },
        },
      },
    },
  ]);

  return new Map(
    rows.map((row) => {
      const id = String(row._id);
      return [id, row.onLinkedHold + (settled.has(id) ? 0 : row.withPlatform)];
    })
  );
};

/**
 * GET /internal/users/{userId}/account-summary.
 *
 *   hosting.total    — hotspots this user hosts that are not drafts and not
 *                      host-deleted (hidden ones included).
 *   hosting.blocking — hosted live/upcoming (published, not ended), non-cancelled
 *                      hotspots with `joinedCount > 0` (held seats count). Each
 *                      carries its own `heldAmount` (see above).
 *   joined.total     — seats this user holds or held as an attendee
 *                      (`going`/`reserved` participant rows, any date).
 *   joined.upcoming  — of those, on hotspots that are published and not ended.
 *   balance          — `unwithdrawn` = sum of `heldAmount` across every hosted
 *                      hotspot, finished ones included (a past hotspot's money is
 *                      held for PAYOUT_DELAY_HOURS after it ends).
 *   hiddenCount      — hosted hotspots currently hidden (and not deleted).
 */
export const accountSummary = async (userId) => {
  const now = new Date();

  const hosted = await Hotspot.find({ hostUserId: userId, status: { $ne: 'draft' } })
    .select('name startsAt endsAt status joinedCount coverKey pricing.currency revenue.payoutStatus archivedAt hiddenAt')
    .lean();

  const held = await heldMinorByHotspot(hosted, now);

  const isNotEnded = (h) => h.status === 'published' && (!h.endsAt || h.endsAt > now);
  const blocking = hosted
    .filter((h) => isNotEnded(h) && (h.joinedCount ?? 0) > 0)
    .sort((a, b) => (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0))
    .map((h) => ({
      id: String(h._id),
      title: h.name,
      startsAt: h.startsAt ?? null,
      joinedCount: h.joinedCount ?? 0,
      heldAmount: toMajor(held.get(String(h._id))),
      currency: h.pricing?.currency ?? 'INR',
      coverUrl: buildPublicUrl(h.coverKey),
    }));

  const unwithdrawnMinor = [...held.values()].reduce((sum, n) => sum + n, 0);
  const currencies = [...new Set(hosted.filter((h) => held.get(String(h._id))).map((h) => h.pricing?.currency ?? 'INR'))];

  const seats = await Participant.find({ userId, role: 'member', status: { $in: OCCUPYING_STATUSES } })
    .select('hotspot')
    .lean();
  const upcoming = seats.length
    ? await Hotspot.countDocuments({ _id: { $in: seats.map((s) => s.hotspot) }, ...notEnded(now) })
    : 0;

  return {
    hosting: {
      total: hosted.filter((h) => !h.archivedAt).length,
      blocking,
    },
    joined: { upcoming, total: seats.length },
    balance: {
      unwithdrawn: toMajor(unwithdrawnMinor),
      // One currency in practice (every host is in India today). If a host ever
      // holds money in two, the first is reported and a warning logged.
      currency: currencies[0] ?? 'INR',
    },
    hiddenCount: hosted.filter((h) => !h.archivedAt && h.hiddenAt).length,
    ...(currencies.length > 1 ? { currencies } : {}),
  };
};

const ANON = { displayName: 'Deleted user', username: null, avatarUrl: null };

/**
 * POST /internal/users/{userId}/account-deleted — the hotspot side of deleting
 * an account. **Idempotent**: every step selects only what is still to do, so a
 * retry after a partial failure finishes the job and a second call returns zeros.
 *
 * 1. Re-checks the blockers and refuses (409 `ACCOUNT_DELETION_BLOCKED`) if any
 *    remain — user-service checked a moment ago, but a seat could have been
 *    taken in between, and deleting a host with people coming is the one thing
 *    ruling 2 forbids.
 * 2. Pending join requests → `withdrawn` (host badges recounted).
 * 3. Waitlist rows → removed (frees nothing).
 * 4. Seats on hotspots not yet ended → released through the ordinary leave path
 *    (utils/leave.js): refund per the leave policy frozen on the seat (full price
 *    before the cutoff, nothing after), seat back to the pool, waitlist offered
 *    it. A refund the provider rejects leaves that seat in place and the call
 *    answers 502 `REFUND_FAILED` so user-service does not finish the deletion;
 *    the retry picks it up.
 * 5. Hosted live/upcoming hotspots with **zero** joined → cancelled (not counted
 *    toward the cancel limit — the host is gone). Anybody with a pending request
 *    on one is told it was cancelled.
 * 6. Reviews they wrote → `authorDeleted: true`, name/handle/photo snapshots
 *    scrubbed to "Deleted user". Rating averages are unchanged.
 * 7. The name snapshots on their remaining participant and request rows are
 *    scrubbed the same way. Nothing is deleted beyond what the leave path itself
 *    removes (a released seat's participant row); notify-me subscriptions are
 *    left in place.
 *
 * Payments, refunds, payouts, reviews and the hotspots themselves are kept.
 */
export const handleAccountDeleted = async (userId) => {
  const summary = await accountSummary(userId);
  if (summary.hosting.blocking.length || summary.balance.unwithdrawn > 0) {
    throw new ApiError(409, 'This account still hosts hotspots people have joined, or has money not yet paid out', {
      code: 'ACCOUNT_DELETION_BLOCKED',
      blocking: summary.hosting.blocking,
      balance: summary.balance,
    });
  }

  const now = new Date();

  // 2. Pending join requests.
  const pending = await JoinRequest.find({ userId, status: 'pending' }).select('hotspot').lean();
  if (pending.length) {
    await JoinRequest.updateMany(
      { _id: { $in: pending.map((r) => r._id) }, status: 'pending' },
      { $set: { status: 'withdrawn', decidedAt: now, decidedBy: userId } }
    );
    for (const hotspotId of new Set(pending.map((r) => String(r.hotspot)))) {
      // eslint-disable-next-line no-await-in-loop -- one recount per touched hotspot
      const count = await JoinRequest.countDocuments({ hotspot: hotspotId, status: 'pending' });
      // eslint-disable-next-line no-await-in-loop
      await Hotspot.updateOne({ _id: hotspotId }, { $set: { 'joinPolicy.pendingRequestCount': count } });
    }
  }

  // 3 + 4. Waitlist rows anywhere, and seats on hotspots not yet ended.
  const rows = await Participant.find({
    userId,
    role: 'member',
    status: { $in: [...OCCUPYING_STATUSES, 'waitlist'] },
  });
  const hotspotsById = new Map(
    (await Hotspot.find({ _id: { $in: rows.map((r) => r.hotspot) } })).map((h) => [String(h._id), h])
  );

  let waitlistLeft = 0;
  let seatsReleased = 0;
  let refundsIssued = 0;
  const failed = [];

  for (const row of rows) {
    const hotspot = hotspotsById.get(String(row.hotspot));
    if (!hotspot) continue;
    const isWaitlist = row.status === 'waitlist';
    // A seat on a finished hotspot is history (they attended) — left alone.
    if (!isWaitlist && !(hotspot.status === 'published' && (!hotspot.endsAt || hotspot.endsAt > now))) continue;

    // eslint-disable-next-line no-await-in-loop -- sequential: each release recounts the hotspot
    const result = await releaseSeat(hotspot, row, { actorId: userId });
    if (!result.ok) {
      if (result.why === 'provider_error') failed.push(String(hotspot._id));
      continue;
    }
    if (result.waitlistOnly) waitlistLeft += 1;
    else seatsReleased += 1;
    if (result.refund?.refunded) refundsIssued += 1;
  }

  // 5. Hosted, not ended, nobody in.
  const empty = await Hotspot.find({ hostUserId: userId, ...notEnded(now), joinedCount: 0, archivedAt: null });
  for (const hotspot of empty) {
    hotspot.status = 'cancelled';
    hotspot.cancellation = {
      cancelledAt: now,
      cancelledBy: userId,
      message: "The host's account was deleted, so this hotspot has been cancelled.",
      reason: 'other',
      refundedCount: 0,
      refundedAmount: 0,
      refundsFailed: 0,
      refundPerPerson: null,
      processingFeePerPerson: null,
    };
    // eslint-disable-next-line no-await-in-loop -- a handful of rows at most
    await hotspot.save();

    // eslint-disable-next-line no-await-in-loop
    const askers = await JoinRequest.find({ hotspot: hotspot._id, status: 'pending' }).select('userId').lean();
    for (const asker of askers) {
      notify({
        userId: asker.userId,
        type: 'hotspot_cancelled',
        subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
        deepLink: `/hotspots/${hotspot._id}`,
        meta: { message: String(hotspot.cancellation.message).slice(0, 200) },
      });
    }
  }

  // 6 + 7. Anonymise what stays.
  const [reviews] = await Promise.all([
    Review.updateMany({ userId, authorDeleted: { $ne: true } }, { $set: { authorDeleted: true, ...ANON } }),
    Participant.updateMany({ userId, displayName: { $ne: ANON.displayName } }, { $set: ANON }),
    JoinRequest.updateMany({ userId, displayName: { $ne: ANON.displayName } }, { $set: ANON }),
  ]);

  if (failed.length) {
    logger.error(`account-deleted ${userId}: refunds failed on ${failed.join(', ')}`);
    throw new ApiError(502, 'Some refunds could not be sent — nothing was finished for those seats, try again', {
      code: 'REFUND_FAILED',
      hotspotIds: failed,
      requestsCancelled: pending.length + waitlistLeft,
      seatsReleased,
      hotspotsCancelled: empty.length,
    });
  }

  return {
    requestsCancelled: pending.length + waitlistLeft,
    seatsReleased,
    hotspotsCancelled: empty.length,
    // Breakdown beyond the contract's three numbers.
    joinRequestsWithdrawn: pending.length,
    waitlistLeft,
    refundsIssued,
    reviewsAnonymised: reviews.modifiedCount ?? 0,
  };
};
