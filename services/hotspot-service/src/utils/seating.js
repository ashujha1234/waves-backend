import { env } from '../config/env.js';
import { Hotspot } from '../models/hotspot.model.js';
import { OCCUPYING_STATUSES, Participant } from '../models/participant.model.js';
import { notify } from '../services/notification.client.js';

import { rescoreOnly } from './trending.js';
import { hotspotChanged } from '../services/chat.client.js';

/**
 * When a seat held for this hotspot should be given back.
 *
 * The smaller of the flat window and kick-off, and it must be both: a hold that
 * outlives the match is meaningless, and one approved ten minutes before the
 * whistle is effectively "pay now" — which is correct, because the seat is about
 * to be worthless.
 */
export const holdDeadline = (hotspot, from = Date.now(), windowMs = env.hotspot.paymentHoldHours * 3600_000) => {
  const flat = from + windowMs;
  const start = hotspot.startsAt ? hotspot.startsAt.getTime() : Infinity;
  return new Date(Math.min(flat, start));
};

/** The same clamp for a seat offered off the waitlist — minutes, not hours. */
export const waitlistOfferDeadline = (hotspot, from = Date.now()) =>
  holdDeadline(hotspot, from, env.hotspot.waitlistOfferMinutes * 60_000);

/**
 * How long a hold on this row lasts, for the copy beside the countdown.
 *
 * A waitlist offer records its own minutes; anything else is the approval
 * window. `holdHours` stays for the clients that already print it.
 */
export const holdWindow = (payment) => {
  const holdMinutes = payment?.holdMinutes ?? env.hotspot.paymentHoldHours * 60;
  return { holdMinutes, holdHours: holdMinutes / 60 };
};

/** "30 min" or "6 hour" — for "Expired — 30 min window passed". */
export const holdWindowLabel = (payment) => {
  const { holdMinutes } = holdWindow(payment);
  return holdMinutes % 60 ? `${holdMinutes} min` : `${holdMinutes / 60} hour`;
};

/**
 * Puts somebody on a hotspot, claiming their spot atomically.
 *
 * Three routes end here — the host approving a request, an invitee accepting an
 * invite, and (for open hotspots) a direct join. They must agree on every detail:
 * how capacity is claimed, what a participant owes, what happens when the write
 * fails. When they were three copies of this logic, "seated" meant three slightly
 * different things depending on which door someone came through.
 *
 * The capacity check and the increment are **one update**, not a read followed by
 * a write. Two people taking the last spot at the same moment would otherwise
 * both see it free.
 *
 * Returns `{ ok: false, reason: 'full' }` rather than throwing, because a full
 * hotspot means something different at each call site: the host needs "free a
 * spot first", an invitee needs "the host over-invited". Only the caller can
 * word that.
 */
const seatParticipantImpl = async (hotspot, { userId, profile, source = 'direct' }) => {
  const claimed = await Hotspot.findOneAndUpdate(
    { _id: hotspot._id, status: 'published', $expr: { $lt: ['$joinedCount', '$maxSpots'] } },
    { $inc: { joinedCount: 1 } },
    { new: true }
  );

  if (!claimed) return { ok: false, reason: 'full' };

  let alreadyOn = false;

  /**
   * A paid hotspot seats people as **held, not confirmed**.
   *
   * The seat is theirs until the clock runs out; `going` is earned by paying.
   * A free hotspot has nothing to hold a seat for, so approval is the whole
   * transaction.
   */
  const isPaid = claimed.pricing.mode === 'paid' && claimed.pricing.splitPerPerson > 0;
  const status = isPaid ? 'reserved' : 'going';
  const holdExpiresAt = isPaid ? holdDeadline(claimed) : null;

  try {
    await Participant.create({
      hotspot: hotspot._id,
      userId,
      role: 'member',
      status,
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
      /**
       * What this person owes, captured now rather than read from the hotspot
       * later. A host who raises the price on Friday must not change what
       * somebody agreed to on Monday.
       */
      payment: isPaid
        ? {
            status: 'pending',
            amount: claimed.pricing.splitPerPerson,
            currency: claimed.pricing.currency,
            holdExpiresAt,
            refundCutoffHours: env.hotspot.refundCutoffHours,
          }
        : { status: 'not_required', currency: claimed.pricing.currency },
      source,
    });
  } catch (error) {
    if (error.code !== 11000) {
      // Hand the spot back rather than leaving capacity consumed by a join that
      // never happened.
      await Hotspot.updateOne({ _id: hotspot._id }, { $inc: { joinedCount: -1 } });
      throw error;
    }

    /**
     * A row already exists for this person — but that does not always mean they
     * are on the hotspot.
     *
     * `expired` and `left` are rows for somebody who *used* to hold a seat. The
     * unique index on (hotspot, userId) means a fresh insert can never happen, so
     * without reviving the row here anyone whose hold lapsed could never get back
     * in — on a product built around holds lapsing, that is a dead end rather
     * than an edge case.
     *
     * Not a `left` row still marked `paid`, though: that is somebody who left
     * while their refund was refused, and overwriting `payment` would erase what
     * they are owed before the retry has paid it back.
     */
    const revived = await Participant.findOneAndUpdate(
      { hotspot: hotspot._id, userId, status: { $in: ['expired', 'left'] }, 'payment.status': { $ne: 'paid' } },
      {
        $set: {
          status,
          role: 'member',
          joinedAt: new Date(),
          waitlistPosition: null,
          checkedInAt: null,
          checkedInBy: null,
          checkInMethod: null,
          displayName: profile?.displayName ?? null,
          username: profile?.username ?? null,
          avatarUrl: profile?.avatarUrl ?? null,
          source,
          payment: isPaid
            ? {
                status: 'pending',
                amount: claimed.pricing.splitPerPerson,
                currency: claimed.pricing.currency,
                holdExpiresAt,
                refundCutoffHours: env.hotspot.refundCutoffHours,
              }
            : { status: 'not_required', currency: claimed.pricing.currency },
        },
      }
    );

    if (!revived) {
      // Genuinely already on the hotspot. Give the spot back and say so.
      await Hotspot.updateOne({ _id: hotspot._id }, { $inc: { joinedCount: -1 } });
      alreadyOn = true;
    }
  }

  if (!alreadyOn) {
    // `funnel.joined` is a historical tally and, unlike joinedCount, must never
    // come back down. Bumped in the same write that brings the trending score
    // in line with the count the claim above already changed.
    await Hotspot.updateOne(
      { _id: hotspot._id },
      [
        ...rescoreOnly(),
        { $set: { 'funnel.joined': { $add: [{ $ifNull: ['$funnel.joined', 0] }, 1] } } },
      ]
    );
  }

  return {
    ok: true,
    alreadyOn,
    status,
    holdExpiresAt,
    amountDue: isPaid ? claimed.pricing.splitPerPerson : 0,
    spotsLeft: Math.max(claimed.maxSpots - claimed.joinedCount, 0),
    isFull: claimed.joinedCount >= claimed.maxSpots,
    hotspot: claimed,
  };
};

/**
 * Queues somebody the host approved while every seat was taken.
 *
 * Approval is the host's yes; capacity is a separate fact. Turning that yes into
 * a 409 threw it away — the host had to remember who they meant to let in and
 * approve them again the moment a seat came back. A waitlist row keeps the yes
 * and lets `fillFromWaitlist` act on it without asking the host twice.
 *
 * Position is the highest existing one plus one, not a count. Positions are
 * never renumbered when somebody leaves, so a count collides with a position
 * already in use; `peopleAhead` is what the screen prints.
 */
export const waitlistParticipant = async (hotspot, { userId, profile, source = 'direct' }) => {
  const last = await Participant.findOne({ hotspot: hotspot._id, status: 'waitlist' })
    .sort({ waitlistPosition: -1 })
    .select('waitlistPosition')
    .lean();
  const waitlistPosition = (last?.waitlistPosition ?? 0) + 1;

  const fields = {
    status: 'waitlist',
    role: 'member',
    waitlistPosition,
    joinedAt: new Date(),
    checkedInAt: null,
    checkedInBy: null,
    checkInMethod: null,
    displayName: profile?.displayName ?? null,
    username: profile?.username ?? null,
    avatarUrl: profile?.avatarUrl ?? null,
    source,
    // Nothing is owed yet. The price is frozen at promotion, when they are
    // actually offered the seat — not now, while there is nothing to pay for.
    payment: { status: 'not_required', currency: hotspot.pricing?.currency ?? 'INR' },
  };

  try {
    await Participant.create({ hotspot: hotspot._id, userId, ...fields });
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Same revival rule as `seatParticipant`: an expired or departed row is
    // somebody who used to be here, and the unique index would lock them out.
    const revived = await Participant.findOneAndUpdate(
      { hotspot: hotspot._id, userId, status: { $in: ['expired', 'left'] }, 'payment.status': { $ne: 'paid' } },
      { $set: fields }
    );
    if (!revived) return { ok: false, reason: 'already_on' };
  }

  return { ok: true, status: 'waitlist', waitlistPosition, peopleAhead: await peopleAhead(hotspot._id, waitlistPosition) };
};

/**
 * "2 people ahead" — the queue in front of one position.
 *
 * Counted rather than derived from the position, because positions keep their
 * gaps: #5 with #2 and #4 gone has two people ahead, not four.
 */
export const peopleAhead = async (hotspotId, waitlistPosition) => {
  if (waitlistPosition == null) return null;
  return Participant.countDocuments({
    hotspot: hotspotId,
    status: 'waitlist',
    waitlistPosition: { $lt: waitlistPosition },
  });
};

/**
 * Hands free seats to the waitlist, front of the queue first.
 *
 * Called wherever a seat comes back: a hold lapsing, somebody leaving, the host
 * unapproving or refunding someone, the host raising the spot count. One helper
 * rather than a copy at each site, because the copies disagreed — the leave path
 * promoted people straight to `going` with a payment pending and no hold, so an
 * unpaid promoted seat could never lapse.
 *
 * A promoted row is treated like a fresh approval, with a shorter clock:
 * `reserved` with `waitlistOfferDeadline` on a paid hotspot (30 minutes, or
 * kick-off if sooner), `going` on a free one. Each seat is claimed with the same atomic capacity
 * update `seatParticipant` uses, so two sweeps cannot both hand out the last one.
 *
 * Nobody is promoted once the hotspot has started — a hold clamped to a start
 * time already past would expire the instant it was granted.
 */
const fillFromWaitlistImpl = async (hotspotId) => {
  const promoted = [];

  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- each claim changes capacity for the next
    const next = await Participant.findOne({ hotspot: hotspotId, status: 'waitlist' })
      .sort({ waitlistPosition: 1, joinedAt: 1 })
      .select('_id userId');
    if (!next) break;

    // eslint-disable-next-line no-await-in-loop
    const claimed = await Hotspot.findOneAndUpdate(
      {
        _id: hotspotId,
        status: 'published',
        startsAt: { $gt: new Date() },
        $expr: { $lt: ['$joinedCount', '$maxSpots'] },
      },
      { $inc: { joinedCount: 1 } },
      { new: true }
    );
    if (!claimed) break;

    const isPaid = claimed.pricing.mode === 'paid' && claimed.pricing.splitPerPerson > 0;
    const holdExpiresAt = isPaid ? waitlistOfferDeadline(claimed) : null;

    // eslint-disable-next-line no-await-in-loop
    const moved = await Participant.findOneAndUpdate(
      { _id: next._id, status: 'waitlist' },
      {
        $set: {
          status: isPaid ? 'reserved' : 'going',
          waitlistPosition: null,
          joinedAt: new Date(),
          // Terms current at promotion — they are joining now, not when they queued.
          payment: isPaid
            ? {
                status: 'pending',
                amount: claimed.pricing.splitPerPerson,
                currency: claimed.pricing.currency,
                holdExpiresAt,
                holdMinutes: env.hotspot.waitlistOfferMinutes,
                // The promotion notice is the warning; a 30-minute clock is
                // already inside the reminder window, so no second nudge.
                reminderSentAt: new Date(),
                refundCutoffHours: env.hotspot.refundCutoffHours,
              }
            : { status: 'not_required', currency: claimed.pricing.currency },
        },
      },
      { new: true }
    );

    if (!moved) {
      // Left the queue between the read and the claim. Give the seat back and
      // try the next person.
      // eslint-disable-next-line no-await-in-loop
      await Hotspot.updateOne({ _id: hotspotId }, { $inc: { joinedCount: -1 } });
      continue;
    }

    // eslint-disable-next-line no-await-in-loop
    await Hotspot.updateOne({ _id: hotspotId }, [
      ...rescoreOnly(),
      { $set: { 'funnel.joined': { $add: [{ $ifNull: ['$funnel.joined', 0] }, 1] } } },
    ]);

    notify({
      userId: moved.userId,
      type: 'hotspot_waitlist_promoted',
      subject: { kind: 'hotspot', id: String(hotspotId), preview: claimed.name },
      deepLink: `/hotspots/${hotspotId}`,
    });

    promoted.push({ userId: moved.userId, status: moved.status, holdExpiresAt });
  }

  return promoted;
};

/**
 * The face pile on a card — three avatars and a "+16 joined".
 *
 * For the *listing* endpoints, where the detail response's full 20-strong stack
 * would be far too much: a home screen with four recommended cards would ship
 * eighty participant objects to render twelve faces.
 *
 * One aggregation for the whole page rather than a query per card. `$slice` after
 * grouping is what keeps it to three per hotspot server-side — fetching every
 * participant and trimming in JavaScript would move the same eighty rows over the
 * wire that this exists to avoid.
 *
 * Reads the snapshot on the participant row and makes **no** call to
 * user-service. That is exactly what `displayName` and `avatarUrl` are
 * denormalised onto the row for; a cross-service fan-out to draw a card is the
 * thing the snapshot was introduced to prevent.
 */
export const avatarsForCards = async (hotspotIds, perCard = 3) => {
  if (!hotspotIds.length) return new Map();

  const rows = await Participant.aggregate([
    { $match: { hotspot: { $in: hotspotIds }, status: 'going' } },
    { $sort: { joinedAt: 1 } },
    {
      $group: {
        _id: '$hotspot',
        people: {
          $push: {
            userId: '$userId',
            displayName: '$displayName',
            username: '$username',
            avatarUrl: '$avatarUrl',
          },
        },
      },
    },
    { $project: { people: { $slice: ['$people', perCard] } } },
  ]);

  return new Map(rows.map((row) => [String(row._id), row.people]));
};

/**
 * The host is **not** seated on their own hotspot.
 *
 * There used to be a `seatHost` helper here, called by create, publish-a-draft
 * and duplicate, which wrote a `role: 'host'` participant row and started
 * `joinedCount` at 1. It is gone, because it broke the money.
 *
 * `splitPerPerson` is `totalCost / maxSpots`, so a 14-spot, ₹2,100 hotspot asks
 * ₹150 a head. The host row occupied one of those 14 spots and paid nothing
 * (`not_required`), so the most that could ever arrive was 13 × ₹150 = ₹1,950 —
 * the hotspot came up one head short of its own total, every time, and the host
 * quietly covered the difference. Every figure downstream inherited the gap:
 * `expected` on the payments screen, `revenue.collected` measured against
 * `totalCost`, and `spotsLeft`, which advertised one fewer place than the price
 * had been divided by.
 *
 * So `maxSpots` now means places for other people, `joinedCount` starts at 0, and
 * the host is identified by `hotspot.hostUserId` alone — the field that was
 * always the authority anyway. Nothing that needs to know who hosts this reads a
 * participant row to find out.
 */

/**
 * The three numbers a host needs, which one count cannot answer.
 *
 * "16 / 16 — full" is a lie when five of those have not paid, so the detail and
 * attendee responses carry the breakdown rather than the total alone.
 */
export const seatBreakdown = async (hotspotId) => {
  const rows = await Participant.aggregate([
    { $match: { hotspot: hotspotId, status: { $in: OCCUPYING_STATUSES } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);

  const by = Object.fromEntries(rows.map((r) => [r._id, r.n]));
  return { paidCount: by.going ?? 0, reservedCount: by.reserved ?? 0 };
};

/**
 * Chat slice 8: after the seat change, the hotspot's group chat is told to
 * look again (services/chat.client.js) — fire and forget.
 */
export const seatParticipant = async (...args) => {
  const result = await seatParticipantImpl(...args);
  if (result?.ok !== false) hotspotChanged(args[0]?._id, 'seat');
  return result;
};

/**
 * Chat slice 8: after the seat change, the hotspot's group chat is told to
 * look again (services/chat.client.js) — fire and forget.
 */
export const fillFromWaitlist = async (...args) => {
  const result = await fillFromWaitlistImpl(...args);
  if (result?.length) hotspotChanged(args[0]?._id ?? args[0], 'waitlist');
  return result;
};
