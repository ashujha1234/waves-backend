import mongoose from 'mongoose';

import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { notify } from '../services/notification.client.js';
import { getProfiles, resolveCardCode } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  ensureEntryPass,
  normalisePassCode,
  passPayload,
  passStatus,
} from '../utils/entryPass.js';
import { env } from '../config/env.js';
import { holdSecondsRemaining, releaseExpiredHolds } from '../utils/holds.js';
import { waitlistOfferDeadline } from '../utils/seating.js';
import { loadOwnHotspot, parseQuery } from '../utils/hostGuard.js';
import { directionsFor } from '../utils/hotspotJson.js';
import { buildPublicUrl } from '../utils/storage.js';
import { attendeesQuerySchema } from '../validators/hotspot.validator.js';
import { pageMeta } from '../utils/pagination.js';
import { hostAnnounced, hotspotChanged } from '../services/chat.client.js';

/**
 * Recomputes the hotspot's money and attendance totals from the participant rows.
 *
 * Called after anything that changes a payment or a check-in. Summing beats
 * incrementing here: a refund, a correction, or a host marking the same person
 * paid twice would each drift a running total, and there is no second source to
 * reconcile a drifted figure against. The rows *are* the record.
 *
 * `funnel.attended` is set rather than incremented for the same reason — an undo
 * has to be able to bring it back down, and a counter that only goes up would
 * leave "18 attended" on a hotspot where the host corrected a mis-scan.
 */
const syncTotals = async (hotspot) => {
  const [totals] = await Participant.aggregate([
    { $match: { hotspot: hotspot._id } },
    {
      $group: {
        _id: null,
        collected: {
          $sum: { $cond: [{ $eq: ['$payment.status', 'paid'] }, '$payment.amount', 0] },
        },
        pending: {
          $sum: { $cond: [{ $eq: ['$payment.status', 'pending'] }, '$payment.amount', 0] },
        },
        attended: { $sum: { $cond: [{ $ifNull: ['$checkedInAt', false] }, 1, 0] } },
      },
    },
  ]);

  hotspot.applyRevenue({ collected: totals?.collected ?? 0, pending: totals?.pending ?? 0 });
  hotspot.funnel.attended = totals?.attended ?? 0;
  await hotspot.save();

  return {
    collected: hotspot.revenue.collected,
    pendingAmount: hotspot.revenue.pendingAmount,
    attended: hotspot.funnel.attended,
  };
};

const toAttendeeJson = (participant, profile) => ({
  userId: participant.userId,
  role: participant.role,
  status: participant.status,
  displayName: profile?.displayName ?? participant.displayName,
  username: profile?.username ?? participant.username,
  avatarUrl: profile?.avatarUrl ?? participant.avatarUrl,
  joinedAt: participant.joinedAt,
  waitlistPosition: participant.waitlistPosition,
  checkedIn: Boolean(participant.checkedInAt),
  checkedInAt: participant.checkedInAt,
  checkInMethod: participant.checkInMethod,
  payment: {
    status: participant.payment?.status ?? 'not_required',
    amount: participant.payment?.amount ?? 0,
    currency: participant.payment?.currency ?? 'INR',
    paidAt: participant.payment?.paidAt ?? null,
    reference: participant.payment?.reference ?? null,
    // Null unless the seat is held. Drives "4 hours left" beside the name.
    holdExpiresAt: participant.payment?.holdExpiresAt ?? null,
    /**
     * The same "4 hours left" as a number, off the server's clock.
     *
     * The host's device is no more trustworthy than the attendee's — a phone a
     * few minutes fast shows a hold as lapsed while the seat is still held, and
     * the host chases somebody who has time left. Same field, same reasoning as
     * the attendee's own screen; see `holdSecondsRemaining` in `utils/holds.js`.
     */
    holdSecondsRemaining: holdSecondsRemaining(participant.payment?.holdExpiresAt),
    // The rail, for the "₹200 · UPI" line on the attendee row.
    method: participant.payment?.method ?? null,
  },
  /**
   * The host sees whether a pass exists and whether it has been used, never the
   * code itself.
   *
   * A host holding every attendee's pass code could admit people who never turned
   * up, which is the one thing the pass is supposed to make impossible. They scan
   * it or they check somebody in by name; there is no third way that needs the
   * code in a list response.
   */
  pass: {
    status: passStatus(participant),
    issuedAt: participant.entryPass?.issuedAt ?? null,
    usedAt: participant.entryPass?.usedAt ?? null,
  },
});

/**
 * The Attendees screen.
 *
 * Host-only, and that is not a formality: this list carries who has paid and who
 * has not, which is nobody else's business. The public avatar stack is
 * `GET /hotspots/{id}/participants`, which shows names and nothing else.
 *
 * All three tab counts come back on every request, because they are printed on
 * the tabs — "Going 16 · Checked in 9 · Waitlist 3" — and three counts on one
 * index beats three requests to draw one row.
 */
export const listAttendees = asyncHandler(async (req, res) => {
  // Lapsed holds are resolved before the counts are taken, so a host never sees
  // a seat listed as held when the clock ran out ten minutes ago.
  await releaseExpiredHolds(req.params.id);

  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  const q = parseQuery(attendeesQuerySchema, req.query);

  const tabFilter = {
    going: { status: 'going' },
    // Approved but not yet paid. Its own tab because these are the rows a host
    // can act on — chase them, or unapprove and give the seat to someone else.
    reserved: { status: 'reserved' },
    // "Checked in" is a subset of Going, not a status of its own — see the model.
    checked_in: { status: 'going', checkedInAt: { $ne: null } },
    /**
     * The other half of Going, and the list the host works from at the gate.
     *
     * Derivable from `going` minus `checked_in` only while everybody fits on one
     * page. Past that the client would be filtering a page rather than the set,
     * and the chip would quietly disagree with its own list.
     */
    not_checked_in: { status: 'going', checkedInAt: null },
    waitlist: { status: 'waitlist' },
    all: {},
  }[q.tab];

  const filter = { hotspot: hotspot._id, ...tabFilter };

  if (q.search) {
    const safe = q.search.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);
    const pattern = { $regex: safe, $options: 'i' };
    // Searches the snapshot on the row, not user-service. The snapshot is what is
    // rendered, so searching anything else would surface rows whose visible name
    // does not match what was typed.
    filter.$or = [{ displayName: pattern }, { username: pattern }];
  }

  const [rows, total, counts] = await Promise.all([
    Participant.find(filter)
      .sort({ waitlistPosition: 1, joinedAt: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit),
    Participant.countDocuments(filter),
    Promise.all([
      Participant.countDocuments({ hotspot: hotspot._id, status: 'going' }),
      Participant.countDocuments({ hotspot: hotspot._id, status: 'going', checkedInAt: { $ne: null } }),
      Participant.countDocuments({ hotspot: hotspot._id, status: 'waitlist' }),
      Participant.countDocuments({ hotspot: hotspot._id, status: 'reserved' }),
    ]),
  ]);

  const profiles = await getProfiles(req.accessToken, rows.map((row) => row.userId));
  const [going, checkedIn, waitlist, reserved] = counts;

  res.status(200).json({
    success: true,
    data: rows.map((row) => toAttendeeJson(row, profiles.get(row.userId))),
    meta: {
      ...pageMeta(q, total, req),
      tab: q.tab,
      /**
       * `notCheckedIn` is sent rather than left as `going - checkedIn`, because a
       * chip that derives its own number and a list that comes from the server
       * are two answers to one question — and they drift the moment somebody is
       * checked in between the two reads.
       */
      counts: { going, checkedIn, notCheckedIn: going - checkedIn, waitlist, reserved },
      /**
       * "12 of 16 confirmed · 4 still to pay" — the number a host actually needs
       * before deciding whether to chase people or open the seats back up.
       */
      capacity: {
        maxSpots: hotspot.maxSpots ?? 0,
        confirmed: going,
        held: reserved,
        spotsLeft: Math.max((hotspot.maxSpots ?? 0) - going - reserved, 0),
      },
      // The progress bar reads "9 of 16 checked in".
      checkInProgress: { checkedIn, of: going },
      revenue: {
        collected: hotspot.revenue?.collected ?? 0,
        pendingAmount: hotspot.revenue?.pendingAmount ?? 0,
        currency: hotspot.pricing?.currency ?? 'INR',
        payoutStatus: hotspot.revenue?.payoutStatus ?? 'not_applicable',
      },
    },
  });
});

/**
 * The check-in window: from `checkInOpensHoursBefore` before the start until the
 * end. Outside it a check-in is refused, so a pass can't be spent the night
 * before or after the event is over.
 *
 * Checked after the "already checked in" return, so a repeat scan still gets its
 * friendly answer, and undo is not affected. The refusal carries both edges so
 * the scanner can say "Check-in opens at 4:00 PM" rather than just "no".
 */
const assertCheckInOpen = (hotspot, now = Date.now()) => {
  const opensAt = hotspot.startsAt
    ? new Date(hotspot.startsAt.getTime() - env.hotspot.checkInOpensHoursBefore * 60 * 60 * 1000)
    : null;
  const closesAt = hotspot.endsAt ?? null;

  if (opensAt && now < opensAt.getTime()) {
    throw new ApiError(409, 'Check-in has not opened yet', {
      reason: 'check_in_not_open',
      opensAt,
      closesAt,
    });
  }
  if (closesAt && now > closesAt.getTime()) {
    throw new ApiError(409, 'Check-in has closed — this hotspot has ended', {
      reason: 'check_in_closed',
      opensAt,
      closesAt,
    });
  }
};

/** Shared by the manual button and the QR scan — one place that writes a check-in. */
const markCheckedIn = async (hotspot, userId, { method, actorId }) => {
  const participant = await Participant.findOne({ hotspot: hotspot._id, userId });
  if (!participant) {
    throw new ApiError(404, 'That person is not on this hotspot', { reason: 'not_on_hotspot' });
  }

  if (participant.status === 'waitlist') {
    throw new ApiError(
      409,
      'They are on the waitlist — promote them into a spot before checking them in',
      { reason: 'on_waitlist', userId }
    );
  }

  /**
   * A held-but-unpaid seat is not an attendance.
   *
   * Checking one in would put somebody in the venue and in the attended count
   * while `payment.status` still read `pending`, and the host's takings would be
   * short by exactly the person standing in front of them. The message names the
   * fix rather than just refusing.
   */
  if (participant.status === 'reserved') {
    throw new ApiError(
      409,
      'Their seat is held but not paid for — take the payment or mark it paid before checking them in',
      { reason: 'payment_pending', userId, amountDue: participant.payment?.amount ?? 0 }
    );
  }

  // Idempotent. A host scanning the same pass twice, or tapping a button whose
  // response was slow, is not an error worth showing them — but the original
  // timestamp is kept, because when somebody arrived is a fact and the second
  // scan is not.
  if (participant.checkedInAt) {
    return { participant, changed: false };
  }

  assertCheckInOpen(hotspot);

  participant.checkedInAt = new Date();
  participant.checkedInBy = actorId;
  participant.checkInMethod = method;
  /**
   * The pass is spent here, not in the scan handler.
   *
   * "It stops working once the host checks you in" has to hold however the
   * check-in happened — including the manual button, where no pass was scanned at
   * all. Stamping it in the one place that writes a check-in is what stops a
   * manually-admitted attendee walking back out and handing their still-valid QR
   * to somebody in the queue.
   */
  if (participant.entryPass?.code && !participant.entryPass.usedAt) {
    participant.entryPass.usedAt = participant.checkedInAt;
  }
  await participant.save();

  return { participant, changed: true };
};

export const checkInAttendee = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  const { participant, changed } = await markCheckedIn(hotspot, req.params.userId, {
    method: req.body.method ?? 'manual',
    actorId: req.user.id,
  });

  const totals = changed ? await syncTotals(hotspot) : null;

  res.status(200).json({
    success: true,
    message: changed ? 'Checked in' : 'Already checked in',
    data: {
      userId: participant.userId,
      checkedIn: true,
      checkedInAt: participant.checkedInAt,
      changed,
      ...(totals ? { checkedInCount: totals.attended } : {}),
    },
  });
});

/**
 * Undoing a check-in.
 *
 * Present because the alternative is a host who mis-taps having no way back, and
 * an attendance figure they know is wrong. Clears the method and the actor too,
 * so an undone check-in leaves no half-record claiming somebody scanned a card.
 */
export const undoCheckIn = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  const participant = await Participant.findOneAndUpdate(
    { hotspot: hotspot._id, userId: req.params.userId, checkedInAt: { $ne: null } },
    {
      $set: {
        checkedInAt: null,
        checkedInBy: null,
        checkInMethod: null,
        /**
         * The pass is un-spent too, and it has to be.
         *
         * A check-in spends the pass, so without this an undo left the person
         * checked out and their pass permanently dead: the next scan answered
         * "already used" forever, with no way to reissue. A mis-tap at the gate
         * should cost nothing, which is the whole reason undo exists — and the
         * same reasoning that already clears the method and the actor here rather
         * than leaving a half-record behind.
         *
         * The code itself is kept. It is still the same person's pass for the same
         * hotspot; only the fact of its use is being retracted.
         */
        'entryPass.usedAt': null,
      },
    },
    { new: true }
  );

  if (!participant) throw new ApiError(404, 'That person was not checked in');

  const totals = await syncTotals(hotspot);

  res.status(200).json({
    success: true,
    message: 'Check-in undone',
    data: { userId: participant.userId, checkedIn: false, checkedInCount: totals.attended },
  });
});

/**
 * The attendee's own entry pass — the "You Are In" screen.
 *
 * The only endpoint that ever serves the pass code, and it serves it to exactly
 * one person. It is deliberately absent from the detail response, the attendee
 * list and the share payload: a credential that appears in a response other
 * people can read, or that a client caches alongside a listing, is not a
 * credential.
 *
 * Everything the screen prints comes back in one call — the QR, the readable
 * code, the payment receipt, the summary card, and the directions link — because
 * this screen is opened at a venue on a bad connection, standing in a queue. Two
 * round trips there is two chances to show a spinner to somebody at the front of
 * it.
 *
 * The pass is minted on first read rather than when the seat was confirmed. See
 * `ensureEntryPass` for why: three paths confirm a seat, and hooking all three
 * meant three places to forget.
 */
export const getMyEntryPass = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  // A hold that lapsed while this screen was being opened must not produce a pass.
  await releaseExpiredHolds(req.params.id);

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  let participant = await Participant.findOne({ hotspot: hotspot._id, userId: req.user.id });
  if (!participant) throw new ApiError(404, 'You are not on this hotspot');

  const profiles = await getProfiles(req.accessToken, [hotspot.hostUserId]);
  const host = profiles.get(hotspot.hostUserId);

  /**
   * 409 rather than a 200 with an empty pass.
   *
   * A held seat, a lapsed hold and a place on the waitlist are three different
   * reasons there is nothing to show, and each has a different next step. Handing
   * back `{ pass: null }` would make the client guess which, and the `state` in
   * the body is what lets it say the right sentence.
   */
  if (participant.status !== 'going') {
    throw new ApiError(409, 'Your pass is issued once your place is confirmed', {
      state: passStatus(participant),
      amountDue: participant.payment?.amount ?? 0,
      holdExpiresAt: participant.payment?.holdExpiresAt ?? null,
    });
  }

  participant = await ensureEntryPass(hotspot, participant, { hostName: host?.displayName });

  // The ledger row behind the seat — what was actually charged, fee included.
  const charged =
    participant.payment?.status === 'paid'
      ? await Payment.findOne({ participant: participant._id, status: { $in: ['captured', 'refunded'] } })
          .sort({ createdAt: -1 })
          .select('amountMinor processingFeeMinor method')
      : null;

  const coordinates = hotspot.location?.point?.coordinates ?? [];
  const [lng, lat] = coordinates;

  res.status(200).json({
    success: true,
    data: {
      state: passStatus(participant),
      pass: {
        /**
         * The pass identity. Not rendered — the screen draws the QR and nothing
         * else — but kept on the response because it is what a support
         * conversation and a server log both refer to, and what `usedAt` below
         * is a fact about.
         *
         * The human-readable form (`CHM · 4821 · RM`) is **gone**: the design
         * dropped the printed code, so there was a formatted string on this
         * response that nothing could display. See `mintCode`.
         */
        code: participant.entryPass.code,
        qrPayload: passPayload(hotspot, participant.entryPass.code),
        issuedAt: participant.entryPass.issuedAt,
        usedAt: participant.entryPass.usedAt,
        /**
         * Who to show it to, by name.
         *
         * "Show this to Rahul at the venue" is the line on the design, and it is
         * doing real work: it tells an attendee not to hand the code to whoever
         * asks for it.
         */
        showTo: host?.displayName ?? null,
      },
      /**
       * The receipt line — "₹204 paid · 12 Aug, 4:12 PM · Netbanking".
       *
       * `amount` stays the host's price (what a refund returns); `total` is what
       * actually left the attendee's account, the processing fee included. The
       * receipt prints `total` — printing `amount` read "₹100 paid" to somebody
       * who paid ₹102.
       */
      payment: {
        status: participant.payment?.status ?? 'not_required',
        amount: participant.payment?.amount ?? 0,
        processingFee: charged ? (charged.processingFeeMinor ?? 0) / 100 : 0,
        total: charged
          ? ((charged.amountMinor ?? 0) + (charged.processingFeeMinor ?? 0)) / 100
          : (participant.payment?.amount ?? 0),
        currency: participant.payment?.currency ?? 'INR',
        method: participant.payment?.method ?? charged?.method ?? null,
        paidAt: participant.payment?.paidAt ?? null,
        reference: participant.payment?.reference ?? null,
        refundCutoffHours: participant.payment?.refundCutoffHours ?? null,
      },
      /** The summary card under the QR. */
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        slug: hotspot.slug,
        coverUrl: buildPublicUrl(hotspot.coverKey),
        startsAt: hotspot.startsAt,
        endsAt: hotspot.endsAt,
        arriveMinutesEarly: hotspot.arriveMinutesEarly,
        phase: hotspot.phase(),
        location: {
          name: hotspot.location?.name ?? null,
          addressNote: hotspot.location?.addressNote ?? null,
          city: hotspot.location?.city ?? null,
          lat: lat ?? null,
          lng: lng ?? null,
        },
      },
      host: {
        userId: hotspot.hostUserId,
        displayName: host?.displayName ?? null,
        username: host?.username ?? null,
        avatarUrl: host?.avatarUrl ?? null,
        identityVerified: Boolean(host?.identityVerified),
      },
      checkedInAt: participant.checkedInAt,
      // "Get Directions" at the foot of the pass. Same builder the detail screen
      // uses, so the link that worked there works here.
      directions: directionsFor(hotspot, lat ?? null, lng ?? null),
    },
  });
});

/**
 * "Scan to check in" — the camera hands over whatever the code encoded.
 *
 * Two credentials are accepted, and the order they are tried in matters. The
 * **entry pass** comes first: it is scoped to this hotspot, it is single-use, and
 * it is what the attendee is actually holding up. The member's **Chum card** is
 * the fallback, for the person who reinstalled the app on the way to the venue and
 * has no pass on screen.
 *
 * The card was originally the only credential, and that was the bug. A card
 * identifies a person permanently, so a screenshot of one admitted its owner to
 * every hotspot they had ever been approved for, indefinitely. Keeping it as a
 * fallback rather than removing it is a deliberate trade — it still requires the
 * host to be standing there scanning, and it is the only thing that works when the
 * attendee's phone is dead.
 *
 * A code that resolves to nobody on this hotspot is a 404 with a usable message
 * rather than a silent no-op. The host is standing in front of a person, and "not
 * on the list" is the answer they need.
 */
export const scanCheckIn = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  const code = normalisePassCode(req.body.code);

  /**
   * Scoped to this hotspot, which is what makes a short code safe.
   *
   * Four digits and two letters would be far too little for a global namespace.
   * Scoped to one event with a few dozen attendees it is not a secret worth
   * attacking — and the attacker would have to be at the gate with the host
   * watching. See utils/entryPass.js.
   */
  const byPass = code
    ? await Participant.findOne({ hotspot: hotspot._id, 'entryPass.code': code }).select(
        'userId entryPass status checkedInAt'
      )
    : null;

  /**
   * A spent pass is refused, and refused *specifically*.
   *
   * "Already checked in" is what the host needs to hear when the same person
   * scans twice; a generic 404 would send them hunting for a name on a list that
   * already has a tick beside it. The refusal has to happen before
   * `markCheckedIn` — that call is idempotent, so it would happily return
   * `changed: false` and let a shared screenshot look like a successful re-scan.
   *
   * **Keyed on `checkedInAt`, not on `entryPass.usedAt`.** Those two record one
   * fact between them, and the moment they were allowed to disagree the pass
   * became unrecoverable: a row with `usedAt` set and `checkedInAt` cleared was
   * refused here *and* refused by undo, which filters on being checked in. That
   * left a real attendee with a dead pass and the host with no way to reissue it.
   * One field is the authority, and it is the one the attendee list already
   * renders a tick from.
   */
  if (byPass?.checkedInAt) {
    throw new ApiError(409, 'That pass has already been used to check in', {
      reason: 'pass_already_used',
      usedAt: byPass.entryPass?.usedAt ?? byPass.checkedInAt,
      checkedInAt: byPass.checkedInAt,
    });
  }

  /**
   * The card fallback, and why its failures are caught here rather than left to
   * `resolveCardCode`.
   *
   * That helper deliberately does not degrade quietly — a scan that silently
   * resolved to nobody would look to a host like a card that does not work, and
   * they would keep scanning it. That was the right contract when the card was
   * the *only* credential. Now it is the fallback, so an unreachable
   * user-service was turning "this is not a pass for this hotspot" into a raw
   * `fetch failed` at the gate.
   *
   * So: a reachable user-service that says no still produces the clean 404
   * below, and a transport failure produces a 503 that names what is actually
   * broken and what the host can do instead. The host is standing in front of a
   * person either way, and "check them in by name" is a usable instruction where
   * a 500 is not.
   */
  let userId = byPass?.userId ?? null;

  if (!userId) {
    try {
      userId = await resolveCardCode(req.accessToken, req.body.code);
    } catch (error) {
      // 401/403 is the caller's own token and must surface as itself.
      if (error.statusCode === 401 || error.statusCode === 403) throw error;
      throw new ApiError(
        503,
        'That code is not an entry pass for this hotspot, and card lookup is unavailable right now — check them in by name instead',
        { reason: 'card_lookup_unavailable', passMatched: false, cardLookup: 'unavailable' }
      );
    }
  }

  if (!userId) {
    /**
     * "Not a pass for *this* hotspot" and "not a pass at all" are one 404 to the
     * server and two different problems at the gate.
     *
     * A host scanning somebody who turned up on the wrong night needs to hear
     * that; being told the code is meaningless sends them checking the camera. So
     * the miss path asks once more without the hotspot scope — an indexed lookup
     * that only runs when the scan has already failed, which is the rare case.
     *
     * The other hotspot is deliberately **not named.** The host is a stranger to
     * that event, and "this pass is for Rooftop music night" tells them where
     * somebody they just met is going tonight. Saying only that it belongs
     * elsewhere is the whole message the gate needs.
     */
    const elsewhere = code
      ? await Participant.exists({ 'entryPass.code': code, hotspot: { $ne: hotspot._id } })
      : null;

    if (elsewhere) {
      throw new ApiError(409, 'That pass is for a different hotspot', {
        reason: 'wrong_hotspot',
      });
    }

    throw new ApiError(404, 'That code is not an entry pass for this hotspot or a Chum card', {
      reason: 'unknown_code',
    });
  }

  const { participant, changed } = await markCheckedIn(hotspot, userId, {
    method: 'qr',
    actorId: req.user.id,
  });

  const totals = changed ? await syncTotals(hotspot) : null;
  const profiles = await getProfiles(req.accessToken, [userId]);

  res.status(200).json({
    success: true,
    message: changed ? 'Checked in' : 'Already checked in',
    data: {
      ...toAttendeeJson(participant, profiles.get(userId)),
      /**
       * One discriminator the scanner screen switches on, success and failure
       * alike. `changed` already says the same thing for the two success cases,
       * but a screen with seven outcomes reading a boolean here and
       * `details.reason` there is a screen that will handle six of them.
       */
      reason: changed ? 'checked_in' : 'already_checked_in',
      changed,
      /**
       * Which credential actually matched. The card path is the fallback, and a
       * host who keeps seeing `card` is a host whose attendees are not opening
       * their passes — worth knowing before the fallback quietly becomes the
       * main road.
       */
      matchedBy: byPass ? 'entry_pass' : 'chum_card',
      ...(totals ? { checkedInCount: totals.attended } : {}),
    },
  });
});

/**
 * "Mark manually" for money — recording that somebody paid, or that they have not.
 *
 * There is no payment gateway behind this. The endpoint records what the host
 * says happened, which is the honest shape for a hotspot where people hand over
 * cash or send a UPI transfer out of band. When a gateway does arrive it becomes
 * the caller of this, not a replacement for it: a host will still need to record
 * the person who paid in notes.
 */
export const updatePayment = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.pricing.mode !== 'paid') {
    throw new ApiError(409, 'This hotspot is free — there is nothing to collect');
  }

  const participant = await Participant.findOne({
    hotspot: hotspot._id,
    userId: req.params.userId,
  });
  if (!participant) throw new ApiError(404, 'That person is not on this hotspot');

  const { status, amount, reference } = req.body;

  participant.payment.status = status;
  if (amount !== undefined) participant.payment.amount = amount;
  if (reference !== undefined) participant.payment.reference = reference;
  participant.payment.paidAt = status === 'paid' ? new Date() : null;
  /**
   * `manual`, and never a rail.
   *
   * This endpoint records what the host says happened — cash in hand, a UPI
   * transfer out of band — and the pass prints the method beside the amount.
   * Labelling a hand-recorded payment "UPI" would put a claim on somebody's
   * receipt that no provider ever confirmed.
   */
  participant.payment.method = status === 'paid' ? 'manual' : null;

  /**
   * A host marking somebody paid is one of the three ways a seat gets confirmed,
   * so it has to move the seat too — not just the money.
   *
   * Leaving the row at `reserved` meant the person had paid, the host could see
   * they had paid, and they still had no entry pass and still appeared under the
   * "awaiting payment" tab until their hold quietly expired.
   */
  if (status === 'paid' && participant.status === 'reserved') {
    participant.status = 'going';
    participant.payment.holdExpiresAt = null;
  }
  await participant.save();
  // Chat slice 8: marked paid by hand — a member of the group now.
  hotspotChanged(hotspot._id, 'paid_by_host');

  const totals = await syncTotals(hotspot);

  res.status(200).json({
    success: true,
    data: {
      userId: participant.userId,
      payment: participant.payment,
      revenue: { ...totals, currency: hotspot.pricing.currency },
    },
  });
});

/**
 * Moving somebody off the waitlist by hand.
 *
 * The automatic promotion on `leaveHotspot` covers the ordinary case. This covers
 * the host raising the spot count, or deciding to squeeze one more person in —
 * both of which are decisions rather than events, so they need a button.
 */
export const promoteFromWaitlist = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.joinedCount >= hotspot.maxSpots) {
    throw new ApiError(409, 'No spots left — raise the limit first');
  }

  const participant = await Participant.findOne({
    hotspot: hotspot._id,
    userId: req.params.userId,
    status: 'waitlist',
  });
  if (!participant) throw new ApiError(404, 'That person is not on the waitlist');

  const claimed = await Hotspot.findOneAndUpdate(
    { _id: hotspot._id, $expr: { $lt: ['$joinedCount', '$maxSpots'] } },
    { $inc: { joinedCount: 1, 'funnel.joined': 1 } },
    { new: true }
  );
  if (!claimed) throw new ApiError(409, 'No spots left — raise the limit first');

  /**
   * Promoted exactly as the automatic path promotes: a paid seat is **held**
   * for the waitlist offer window (30 minutes, or until kick-off), not handed
   * over as `going` with a payment pending and no clock — that row could never
   * lapse.
   */
  const isPaid = hotspot.pricing.mode === 'paid' && hotspot.pricing.splitPerPerson > 0;
  participant.status = isPaid ? 'reserved' : 'going';
  participant.waitlistPosition = null;
  participant.joinedAt = new Date();
  participant.payment = isPaid
    ? {
        status: 'pending',
        amount: hotspot.pricing.splitPerPerson,
        currency: hotspot.pricing.currency,
        holdExpiresAt: waitlistOfferDeadline(claimed),
        holdMinutes: env.hotspot.waitlistOfferMinutes,
        reminderSentAt: new Date(),
        refundCutoffHours: env.hotspot.refundCutoffHours,
      }
    : { status: 'not_required', currency: hotspot.pricing.currency };
  await participant.save();

  notify({
    userId: participant.userId,
    type: 'hotspot_waitlist_promoted',
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}`,
  });
  hotspotChanged(hotspot._id, 'promoted');

  res.status(200).json({
    success: true,
    message: 'Moved off the waitlist',
    data: {
      userId: participant.userId,
      status: participant.status,
      holdExpiresAt: participant.payment?.holdExpiresAt ?? null,
      spotsLeft: Math.max(claimed.maxSpots - claimed.joinedCount, 0),
    },
  });
});

/**
 * "Export" on the attendees screen — CSV, because the host is taking this into a
 * spreadsheet and nothing else is worth the argument.
 *
 * Streams the whole list rather than the current page: an export that silently
 * gave you the first fifty of eighty rows would be worse than no export.
 */
export const exportAttendees = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  const rows = await Participant.find({ hotspot: hotspot._id }).sort({ status: 1, joinedAt: 1 });
  const profiles = await getProfiles(req.accessToken, rows.map((row) => row.userId));

  const escape = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    // Quote anything that could break a cell, and double any quote inside it.
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  const header = ['Name', 'Username', 'Status', 'Joined at', 'Checked in at', 'Payment', 'Amount', 'Reference'];
  const lines = [header.join(',')];

  for (const row of rows) {
    const profile = profiles.get(row.userId);
    lines.push(
      [
        profile?.displayName ?? row.displayName,
        profile?.username ?? row.username,
        row.checkedInAt ? 'checked_in' : row.status,
        row.joinedAt?.toISOString(),
        row.checkedInAt?.toISOString(),
        row.payment?.status,
        row.payment?.amount,
        row.payment?.reference,
      ]
        .map(escape)
        .join(',')
    );
  }

  const fileName = `${hotspot.slug ?? hotspot._id}-attendees.csv`;
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="${fileName}"`);
  res.status(200).send(lines.join('\n'));
});

/**
 * "Message all attendees".
 *
 * There is no chat service in this system yet, so this sends a notification to
 * everybody going rather than opening a thread. That is a smaller thing than the
 * button implies and it is said plainly in the response, because the alternative
 * — a 501, or a button that does nothing — leaves a host with no way to tell
 * sixteen people the pitch has moved.
 */
export const messageAttendees = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  const message = String(req.body?.message ?? '').trim();
  if (message.length < 2) throw new ApiError(400, 'Write something to send');
  if (message.length > 280) throw new ApiError(400, 'Keep it under 280 characters');

  const rows = await Participant.find({
    hotspot: hotspot._id,
    status: 'going',
    userId: { $ne: req.user.id },
  }).select('userId');

  for (const row of rows) {
    notify({
      userId: row.userId,
      type: 'hotspot_host_message',
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: message },
      deepLink: `/hotspots/${hotspot._id}`,
    });
  }

  // Chat slice 8 (decision #20): the announcement is also a message from the
  // host in the hotspot's group chat. The notification above stays.
  getProfiles(req.accessToken, [req.user.id])
    .then((profiles) => {
      const me = profiles.get?.(String(req.user.id)) ?? null;
      hostAnnounced({
        hotspotId: hotspot._id,
        hostUserId: req.user.id,
        text: message,
        host: me ? { displayName: me.displayName ?? null, username: me.username ?? null, avatarUrl: me.avatarUrl ?? null } : null,
      });
    })
    .catch(() => hostAnnounced({ hotspotId: hotspot._id, hostUserId: req.user.id, text: message, host: null }));

  res.status(202).json({
    success: true,
    message: `Sent to ${rows.length} attendees`,
    data: {
      recipients: rows.length,
      // 'notification' kept for older clients; it is in the group chat too now.
      channel: 'notification',
      chat: true,
    },
  });
});
