import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Hotspot, cancelReasonLabel } from '../models/hotspot.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { Payment } from '../models/payment.model.js';
import { HostSubscription } from '../models/hostSubscription.model.js';
import { OCCUPYING_STATUSES, Participant } from '../models/participant.model.js';
import { notify } from '../services/notification.client.js';
import { formatWhen } from '../utils/startingSoon.js';
import { getMutualCounts, getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { passStatus } from '../utils/entryPass.js';
import { feeBreakdown, refundBreakdown } from '../utils/fees.js';
import { holdSecondsRemaining, releaseExpiredHolds } from '../utils/holds.js';
import { loadOwnHotspot, parseQuery } from '../utils/hostGuard.js';
import {
  fillFromWaitlist,
  holdWindow,
  holdWindowLabel,
  peopleAhead,
  seatParticipant,
  waitlistParticipant,
} from '../utils/seating.js';
import { assertCanView } from '../utils/visibility.js';
import { assertMayRequest } from '../utils/blocking.js';
import { hostedCountFilter } from '../utils/hostedVisibility.js';
import { buildPublicUrl } from '../utils/storage.js';
import { myRequestsQuerySchema, requestsQuerySchema } from '../validators/hotspot.validator.js';
import { pageMeta } from '../utils/pagination.js';

/**
 * Keeps the badge on the hotspot in step with the requests underneath it.
 *
 * Recounted rather than incremented. A counter nudged up on create and down on
 * each decision drifts the first time two approvals land together or a request
 * is withdrawn on a path that forgot to decrement, and the number is printed on
 * the host's card where a wrong value is immediately visible. One extra count
 * against an indexed field is a cheap way never to be wrong.
 */
const syncPendingCount = async (hotspotId) => {
  const pending = await JoinRequest.countDocuments({ hotspot: hotspotId, status: 'pending' });
  await Hotspot.updateOne({ _id: hotspotId }, { $set: { 'joinPolicy.pendingRequestCount': pending } });
  return pending;
};

const toRequestJson = (request, { hotspot, participant } = {}) => ({
  requestId: String(request._id),
  status: request.status,
  message: request.message,
  requestedAt: request.createdAt,
  decidedAt: request.decidedAt,
  mutualConnections: request.mutualConnections,
  profile: {
    userId: request.userId,
    displayName: request.displayName,
    username: request.username,
    avatarUrl: request.avatarUrl,
  },
  /**
   * Whether an approved person has actually paid — the whole Approved tab.
   *
   * Money lives on the participant, not on the request, so without this the host
   * sees sixteen identical rows and no way to tell who to chase. `Cancel` belongs
   * on the `pending` ones and nowhere else: taking a seat back from somebody who
   * has paid is a refund, and the endpoint refuses it as one.
   *
   * Absent on a pending or declined request, because there is no seat yet.
   */
  ...(participant
    ? {
        seat: {
          status: participant.status,
          payment: {
            status: participant.payment?.status ?? 'not_required',
            amount: participant.payment?.amount ?? 0,
            currency: participant.payment?.currency ?? 'INR',
            holdExpiresAt: participant.payment?.holdExpiresAt ?? null,
            // Seconds off the server's clock, for the "4h left" line — never
            // computed from the deadline on a device whose clock may be fast.
            holdSecondsRemaining:
              participant.status === 'reserved'
                ? holdSecondsRemaining(participant.payment?.holdExpiresAt)
                : null,
          },
        },
      }
    : {}),
  // The chip on the card — "Football match · Sat, 24 Aug". Denormalised into the
  // response so the list renders in one pass rather than one lookup per row.
  hotspot: hotspot
    ? { id: String(hotspot._id ?? hotspot.id), name: hotspot.name, startsAt: hotspot.startsAt }
    : undefined,
});

/**
 * "Request to join" on an approval-mode hotspot.
 *
 * Capacity is checked, but no spot is held. A request is not a reservation, and
 * holding capacity for an unanswered request would let a handful of speculative
 * asks make a hotspot look full to everybody else.
 */
export const createJoinRequest = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  // A connections-only hotspot must not take requests from strangers who were
  // forwarded the link — see utils/visibility.js.
  await assertCanView(req, hotspot);
  if (hotspot.hostUserId === req.user.id) throw new ApiError(409, 'You host this hotspot');
  // A host-deleted hotspot is gone; and blocks apply here (404 when blocked)
  // — see utils/blocking.js.
  if (hotspot.archivedAt) throw new ApiError(404, 'Hotspot not found');
  await assertMayRequest(hotspot.hostUserId, req.user.id);
  if (hotspot.status !== 'published') throw new ApiError(409, `This hotspot is ${hotspot.status}`);
  if (hotspot.joinPolicy?.closed) throw new ApiError(409, 'The host has closed entries');
  if (hotspot.startsAt.getTime() <= Date.now()) throw new ApiError(409, 'This hotspot has already started');

  /**
   * Only a seat they currently hold blocks a request.
   *
   * `expired` and `left` rows are history — somebody whose hold lapsed, or who
   * dropped out, is not on this hotspot and may ask again. Testing for any row at
   * all told them "You are already on this hotspot" when they plainly were not,
   * and left them with no way back.
   */
  const already = await Participant.exists({
    hotspot: hotspot._id,
    userId: req.user.id,
    status: { $in: [...OCCUPYING_STATUSES, 'waitlist'] },
  });
  if (already) throw new ApiError(409, 'You are already on this hotspot');

  /**
   * Capacity is deliberately **not** checked.
   *
   * A request holds no spot, so a hotspot whose seats are all held by people who
   * have not paid yet should still take names — those holds expire, and the host
   * needs somebody to give the seat to when they do. The pending queue is what
   * replaced the waitlist.
   *
   * `approveRequest` is where capacity bites, and that is the right place: it is
   * the moment a seat is actually claimed.
   */

  const [profiles, mutuals] = await Promise.all([
    getProfiles(req.accessToken, [req.user.id]),
    getMutualCounts(req.accessToken, [req.user.id]),
  ]);
  const profile = profiles.get(req.user.id);

  let request;
  try {
    request = await JoinRequest.create({
      hotspot: hotspot._id,
      hostUserId: hotspot.hostUserId,
      userId: req.user.id,
      message: req.body.message ?? null,
      source: req.body.source ?? 'direct',
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
      mutualConnections: Number(mutuals.get(req.user.id) ?? 0),
    });
  } catch (error) {
    if (error.code !== 11000) throw error;

    const existing = await JoinRequest.findOne({ hotspot: hotspot._id, userId: req.user.id });

    /**
     * Three ways an old request may be re-sent, and one that may not.
     *
     * `withdrawn` — they changed their mind. Allowed.
     *
     * `expired` — the hold ran out before they paid. This is the ordinary way
     * back in: the seat went to the pool, the row says so, and asking again is
     * the move the Request Status screen offers them ("Ask again").
     *
     * `approved` **and no longer holding a seat** — they left, or a row was
     * stamped before this status existed. Kept as a reopen case rather than
     * removed: refusing here would make a lapsed window permanent for anybody
     * whose request predates the `expired` stamp.
     *
     * `declined` stays terminal. That was the host's answer, and a button that
     * lets you ask again until they relent is a way to pester somebody.
     */
    const canReopen =
      existing?.status === 'withdrawn' ||
      existing?.status === 'expired' ||
      // `already` above has confirmed they hold no seat, so an approved request
      // here can only be a finished one.
      existing?.status === 'approved';

    if (canReopen) {
      existing.status = 'pending';
      existing.message = req.body.message ?? null;
      existing.decidedAt = null;
      existing.decidedBy = null;
      await existing.save();
      request = existing;
    } else if (existing?.status === 'declined') {
      throw new ApiError(409, 'The host has already declined this request');
    } else {
      throw new ApiError(409, 'You have already asked to join this hotspot');
    }
  }

  await Promise.all([
    syncPendingCount(hotspot._id),
    Hotspot.updateOne({ _id: hotspot._id }, { $inc: { 'funnel.requested': 1 } }),
  ]);

  notify({
    userId: hotspot.hostUserId,
    type: 'hotspot_join_request',
    actor: {
      userId: req.user.id,
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
    },
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}/requests`,
    groupKey: `hotspot_join_request:${hotspot._id}`,
  });

  res.status(202).json({
    success: true,
    message: 'Request sent, waiting for the host',
    data: toRequestJson(request, { hotspot }),
  });
});

/**
 * Where the attendee's own request stands — the Request Status screen.
 *
 * Its own endpoint, and not simply "read `requestState` off the detail response",
 * because the two answer different questions. The detail screen needs one word to
 * put on a button. This screen is the *account* of what happened: two timestamps,
 * who approved it, what is owed, when the hold runs out, and which of those steps
 * is the one waiting on the viewer right now.
 *
 * Deliberately does not require a JoinRequest to exist. Somebody who arrived via
 * an invite, or was promoted off the waitlist, has a seat and no request — and
 * still needs a screen that tells them where they stand. Reading the participant
 * row as the primary source and the request as history is what makes all five
 * entry paths land on one screen.
 */
/**
 * Every hotspot I have asked to join — the attendee's own outbox.
 *
 * The counterpart to `/hotspots/me/requests`, which is the *host's* inbox. Two
 * endpoints and not one filter on the same route, because the two lists have
 * different shapes: a host's row is about a person, an attendee's row is about a
 * hotspot, and the statuses that matter differ. A host has no use for `expired`;
 * for an attendee it is one of the two states that were previously unreachable.
 *
 * `declined` and `expired` are why this exists. Both were live states somebody
 * could be sitting in with no screen anywhere that would tell them so — a request
 * the host said no to, and a hold that ran out while they were asleep. Neither
 * appeared on any list they could open.
 */
export const listMyOutgoingRequests = asyncHandler(async (req, res) => {
  const q = parseQuery(myRequestsQuerySchema, req.query);

  /**
   * A lapsed hold is stamped onto the request now — see `releaseExpiredHolds` —
   * so `status: 'expired'` is a real query.
   *
   * The participant lookup stays as the second half of it. Rows written before
   * that stamp existed still sit at `approved` with an expired seat behind them,
   * and a tab that showed those under Active would offer a Pay button for a place
   * that had gone. The sweep only rewrites rows for hotspots somebody opens, so
   * this is not a migration that finishes.
   */
  const expiredHotspotIds = ['active', 'expired'].includes(q.status)
    ? await Participant.find({ userId: req.user.id, status: 'expired' }).distinct('hotspot')
    : [];

  const filter = { userId: req.user.id };

  if (q.status === 'expired') {
    filter.$or = [{ status: 'expired' }, { hotspot: { $in: expiredHotspotIds } }];
  } else if (q.status === 'active') {
    /**
     * Waiting on a host, or holding a seat not yet paid for — and *not* one whose
     * hold has already lapsed.
     *
     * The exclusion is the subtle half. A lapsed hold leaves the request sitting
     * at `approved` for good, because that is what the host decided; without
     * filtering those hotspots out, every expired seat would sit in the Active
     * tab forever offering a Pay button for a place that had gone.
     */
    // `expired` is excluded by the list itself; the `$nin` covers the older
    // rows that are still sitting at `approved`.
    filter.status = { $in: ['pending', 'approved'] };
    if (expiredHotspotIds.length) filter.hotspot = { $nin: expiredHotspotIds };
  } else if (q.status !== 'all') {
    filter.status = q.status;
  }

  const [rows, total] = await Promise.all([
    JoinRequest.find(filter)
      .sort({ createdAt: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate('hotspot', 'name slug startsAt endsAt coverKey location pricing status visibility')
      .lean(),
    JoinRequest.countDocuments(filter),
  ]);

  const participants = await Participant.find({
    userId: req.user.id,
    hotspot: { $in: rows.map((row) => row.hotspot?._id).filter(Boolean) },
  })
    .select('hotspot status payment.amount payment.currency payment.holdExpiresAt payment.status')
    .lean();

  const seatByHotspot = new Map(participants.map((p) => [String(p.hotspot), p]));

  res.status(200).json({
    success: true,
    data: rows
      // A request whose hotspot was hard-deleted — a draft, or a cancelled one the
      // host removed. Dropped rather than rendered as a row with no title.
      .filter((row) => row.hotspot)
      .map((row) => {
        const seat = seatByHotspot.get(String(row.hotspot._id));
        return {
          requestId: String(row._id),
          // The request's own status, and then the *effective* one. Both, because
          // "the host approved this" and "your hold then expired" are two facts and
          // collapsing them loses the first.
          status: row.status,
          effectiveStatus:
            seat?.status === 'going'
              ? 'confirmed'
              : seat?.status === 'reserved'
                ? 'approved_awaiting_payment'
                : seat?.status === 'expired'
                  ? 'expired'
                  : row.status,
          requestedAt: row.createdAt,
          decidedAt: row.decidedAt,
          holdExpiresAt: seat?.payment?.holdExpiresAt ?? null,
          // My own outgoing asks. A row reading "approved — pay" needs the same
          // countdown the Request Status screen behind it shows, or the two
          // disagree about how long is left.
          holdSecondsRemaining: holdSecondsRemaining(seat?.payment?.holdExpiresAt),
          amountDue:
            seat?.status === 'reserved' && seat?.payment?.status === 'pending'
              ? seat.payment.amount
              : 0,
          currency: seat?.payment?.currency ?? row.hotspot.pricing?.currency ?? 'INR',
          hotspot: {
            id: String(row.hotspot._id),
            name: row.hotspot.name,
            slug: row.hotspot.slug,
            coverUrl: buildPublicUrl(row.hotspot.coverKey),
            startsAt: row.hotspot.startsAt,
            status: row.hotspot.status,
            locationName: row.hotspot.location?.name ?? null,
            pricing: {
              mode: row.hotspot.pricing?.mode ?? 'free',
              currency: row.hotspot.pricing?.currency ?? 'INR',
              splitPerPerson: row.hotspot.pricing?.splitPerPerson ?? 0,
            },
          },
        };
      }),
    meta: pageMeta(q, total, req),
  });
});

export const getMyRequestStatus = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  /**
   * Holds are released before anything is read.
   *
   * Without this, the one screen whose entire job is to say "pay within 24 hours"
   * would be the screen most likely to show a hold that expired an hour ago as
   * still live, and offer a Pay button for a seat that had gone.
   */
  await releaseExpiredHolds(req.params.id);

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  await assertCanView(req, hotspot);

  const [request, participant, hostedCount] = await Promise.all([
    JoinRequest.findOne({ hotspot: hotspot._id, userId: req.user.id }).lean(),
    Participant.findOne({ hotspot: hotspot._id, userId: req.user.id }).lean(),
    Hotspot.countDocuments(
      hostedCountFilter(hotspot.hostUserId, { includeHidden: hotspot.hostUserId === req.user.id })
    ),
  ]);

  const profiles = await getProfiles(
    req.accessToken,
    [hotspot.hostUserId, request?.decidedBy].filter(Boolean)
  );
  const hostProfile = profiles.get(hotspot.hostUserId);
  // A refund record, even a failed one, is what the Refund Status screen shows —
  // so "Track refund" is offered whenever one exists, not only once it succeeded.
  const refundExists = Boolean(
    await Payment.exists({ hotspot: hotspot._id, userId: req.user.id, 'refund.requestedAt': { $ne: null } })
  );
  const hasRefund = hotspot.status === 'cancelled' && refundExists;
  const [waitlistAhead, hostSubscribed] =
    participant?.status === 'waitlist'
      ? await Promise.all([
          peopleAhead(hotspot._id, participant.waitlistPosition),
          HostSubscription.exists({ userId: req.user.id, hostUserId: hotspot.hostUserId }).then(Boolean),
        ])
      : [null, false];
  const decider = request?.decidedBy ? profiles.get(request.decidedBy) : null;

  const isPaid = hotspot.pricing?.mode === 'paid' && (participant?.payment?.amount ?? 0) > 0;
  const payment = participant?.payment ?? null;

  /**
   * The three figures under the Pay button — "₹200 + ₹4 fee = ₹204".
   *
   * Computed once here because both the button label and the `payment` block
   * below need them, and two separate roundings of the same percentage is how a
   * breakdown ends up not adding to its own total.
   */
  const charge = feeBreakdown(
    payment?.amount ?? 0,
    payment?.currency ?? hotspot.pricing?.currency ?? 'INR'
  );

  /**
   * One state, resolved from two sources in a fixed order: the seat first, the
   * request second.
   *
   * The seat wins because it is the fact — an `approved` request whose hold has
   * lapsed is not an approval any more, and reporting it as one was what put a
   * Pay button on a screen for a seat that had already gone back to the pool.
   * `expired` and `declined` are separate states rather than both folding to
   * "not in", because one is the clock and the other is a person's answer, and
   * the screen says different things about them.
   */
  const state = (() => {
    /**
     * A cancelled hotspot overrides everything below it, and this check was
     * missing.
     *
     * Without it the screen told somebody they were **confirmed** for a hotspot
     * the host had cancelled — while the Joined Hotspots list, which resolves the
     * same question through `utils/attendeeState.js`, correctly showed "Cancelled
     * by host". Two copies of one rule, and only one of them knew.
     *
     * Kept as its own check rather than folded into the participant tests below
     * because it is not a fact about the seat: whatever the seat says, nobody is
     * going. **If you add a state here, add it to `attendeeState` too** — until
     * these two share a resolver they can drift again.
     */
    if (hotspot.status === 'cancelled') return 'cancelled';
    // Read off the hotspot, not off a participant row. The host has no seat on
    // their own hotspot any more — see utils/seating.js — so `role: 'host'` is a
    // row that no longer gets written, and testing for it left a host looking at
    // their own Request Status screen in state `none`.
    if (hotspot.hostUserId === req.user.id) return 'hosting';
    if (participant?.status === 'going') return 'confirmed';
    if (participant?.status === 'reserved') return 'approved_awaiting_payment';
    if (participant?.status === 'waitlist') return 'waitlisted';
    if (participant?.status === 'expired') return 'expired';
    if (request?.status === 'expired') return 'expired';
    if (request?.status === 'pending') return 'pending';
    if (request?.status === 'declined') return 'declined';
    if (request?.status === 'withdrawn') return 'withdrawn';
    return 'none';
  })();

  /**
   * The three rows of the timeline, and what each one is doing right now.
   *
   * Built as data rather than assembled on the client, because the rule for which
   * row reads "Now" is not obvious — it is the first unfinished step, unless an
   * earlier one failed, in which case nothing after it is pending at all. Encoding
   * that once here beats three clients each getting it slightly wrong.
   *
   * The payment row is omitted entirely on a free hotspot rather than shown as
   * satisfied. "Payment — done" on something that cost nothing invites the
   * question of what was paid.
   */
  const timeline = [];

  if (request) {
    timeline.push({
      key: 'requested',
      label: 'Request sent',
      at: request.createdAt,
      state: 'done',
      detail: request.message ? 'With a note to the host' : null,
    });
  } else if (participant) {
    // The invite and waitlist-promotion paths. There was no request, and pretending
    // otherwise with a fabricated timestamp would be a lie on a receipt.
    timeline.push({
      key: 'joined',
      label: participant.source === 'invite' ? 'Invite accepted' : 'Added by the host',
      at: participant.joinedAt,
      state: 'done',
      detail: null,
    });
  }

  if (state === 'declined') {
    timeline.push({
      key: 'decided',
      label: 'Host declined',
      at: request?.decidedAt ?? null,
      state: 'failed',
      detail: 'The host is not taking this request further',
    });
  } else if (request) {
    // `expired` counts as approved here on purpose: the host did approve it, and
    // the row below that says so must not flip back to "Waiting on the host" when
    // the payment window closes. The failure belongs to the payment row.
    const approved =
      Boolean(request.decidedAt) && ['approved', 'expired'].includes(request.status);
    timeline.push({
      key: 'approved',
      label: approved ? 'Host approved' : 'Waiting on the host',
      at: approved ? request.decidedAt : null,
      state: approved ? 'done' : 'now',
      detail: approved && decider?.displayName ? `${decider.displayName} approved it` : null,
    });
  }

  /**
   * Approved, but every seat was taken. The row says where they stand and
   * reads Now, because the queue is the thing happening.
   */
  if (state === 'waitlisted') {
    timeline.push({
      key: 'waitlist',
      label: 'On the waitlist',
      at: participant?.joinedAt ?? null,
      state: 'now',
      detail: `Number ${(waitlistAhead ?? 0) + 1} in line`,
    });
  }

  if (isPaid && state !== 'declined' && state !== 'pending' && state !== 'none' && state !== 'waitlisted') {
    timeline.push({
      key: 'payment',
      label: 'Payment',
      at: payment?.paidAt ?? null,
      state:
        state === 'confirmed'
          ? 'done'
          : state === 'expired'
            ? 'failed'
            : state === 'approved_awaiting_payment'
              ? 'now'
              : 'pending',
      detail:
        state === 'approved_awaiting_payment'
          ? 'Pending — pay now'
          : state === 'expired'
            ? // Names the window rather than saying "the hold ran out", because
              // the screen's own heading is "Expired — 6 hour window passed" and
              // the number has to come from configuration to stay true when it
              // is tuned.
              `Expired — ${holdWindowLabel(payment)} window passed`
            : null,
    });
  }

  /**
   * What the primary button does, as an intent rather than a label.
   *
   * `endpoint` is included because the button's target is genuinely not guessable
   * from the state — paying, viewing a pass and re-requesting are three different
   * routes — and a client hard-coding the mapping is a client that breaks when one
   * of them moves.
   */
  const nextAction = {
    none: { kind: 'request', label: 'Request to Join', endpoint: `POST /hotspots/${hotspot._id}/requests` },
    // "Cancel Request" rather than "Withdraw request" — the wording on screen 80,
    // and the plainer of the two for somebody who just tapped Request to Join.
    pending: { kind: 'withdraw', label: 'Cancel Request', endpoint: `DELETE /hotspots/${hotspot._id}/requests` },
    approved_awaiting_payment: isPaid
      ? {
          kind: 'pay',
          // The symbol only for the one currency this product actually charges in.
          // A wrong symbol on a Pay button is worse than none, and `currency` is
          // read defensively because a draft that predates pricing has none.
          // The **total**, fee included — "Pay ₹204 Now" on a ₹200 hotspot. A
          // button quoting the price while the sheet asks for the total is the
          // one discrepancy this screen must never show.
          label: `Pay ${charge.currency === 'INR' ? '₹' : ''}${charge.total} Now`,
          endpoint: `POST /hotspots/${hotspot._id}/payment/intent`,
        }
      : { kind: 'none', label: 'You are in', endpoint: null },
    confirmed: { kind: 'view_pass', label: 'View entry pass', endpoint: `GET /hotspots/${hotspot._id}/pass` },
    // Leaving the queue is the only action; it is the same route as leaving a hotspot.
    waitlisted: { kind: 'leave_waitlist', label: 'Leave waitlist', endpoint: `DELETE /hotspots/${hotspot._id}/join` },
    // Both dead ends offer the only move that exists. Re-requesting after a
    // decline is refused by `createJoinRequest`; after an expiry it is allowed,
    // which is why the two states get different labels for the same kind.
    expired: { kind: 'request', label: 'Ask again', endpoint: `POST /hotspots/${hotspot._id}/requests` },
    withdrawn: { kind: 'request', label: 'Request to Join', endpoint: `POST /hotspots/${hotspot._id}/requests` },
    declined: { kind: 'none', label: 'Request declined', endpoint: null },
    hosting: { kind: 'manage', label: 'Manage hotspot', endpoint: `GET /hotspots/${hotspot._id}/attendees` },
    /**
     * Nothing to do, and deliberately no refund button.
     *
     * Cancelling already refunds everybody who paid — see `POST
     * /hotspots/{id}/cancel` — so offering "request a refund" here would invite
     * somebody to chase money that is already on its way back.
     */
    cancelled:
      hasRefund
        ? // Still no "request a refund" — it is already issued. This opens the
          // Refund Status screen that tracks it.
          { kind: 'view_refund', label: 'Track refund', endpoint: `GET /hotspots/${hotspot._id}/refund` }
        : { kind: 'none', label: 'Cancelled by host', endpoint: null },
  }[state];

  res.status(200).json({
    success: true,
    data: {
      state,
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        slug: hotspot.slug,
        coverUrl: buildPublicUrl(hotspot.coverKey),
        startsAt: hotspot.startsAt,
        endsAt: hotspot.endsAt,
        arriveMinutesEarly: hotspot.arriveMinutesEarly,
        location: {
          name: hotspot.location?.name ?? null,
          addressNote: hotspot.location?.addressNote ?? null,
          city: hotspot.location?.city ?? null,
        },
        pricing: {
          mode: hotspot.pricing?.mode ?? 'free',
          currency: hotspot.pricing?.currency ?? 'INR',
          splitPerPerson: hotspot.pricing?.splitPerPerson ?? 0,
        },
      },
      host: {
        userId: hotspot.hostUserId,
        displayName: hostProfile?.displayName ?? null,
        username: hostProfile?.username ?? null,
        avatarUrl: hostProfile?.avatarUrl ?? null,
        // The "Verified host · 12 hotspots" line on the request screen.
        identityVerified: Boolean(hostProfile?.identityVerified),
        hostedCount,
      },
      request: request
        ? {
            requestId: String(request._id),
            status: request.status,
            message: request.message,
            requestedAt: request.createdAt,
            decidedAt: request.decidedAt,
            decidedBy: request.decidedBy
              ? { userId: request.decidedBy, displayName: decider?.displayName ?? null }
              : null,
          }
        : null,
      timeline,
      /**
       * `required` distinguishes a free hotspot from one that is paid and already
       * settled. Both have nothing to pay; only one of them ever did, and the
       * screen prints a receipt for exactly one of them.
       */
      payment: {
        required: isPaid,
        status: payment?.status ?? 'not_required',
        amount: payment?.amount ?? 0,
        /**
         * The fee line the screen prints in grey above the button — "Includes a
         * 2% payment processing fee · ₹200 + ₹4 fee = ₹204".
         *
         * The percentage is sent as well as the money so the sentence can be
         * built without the client dividing one by the other and rendering
         * "2.0000000000000004%".
         */
        processingFee: charge.processingFee,
        processingFeePercent: charge.processingFeePercent,
        total: charge.total,
        currency: payment?.currency ?? hotspot.pricing?.currency ?? 'INR',
        method: payment?.method ?? null,
        paidAt: payment?.paidAt ?? null,
        holdExpiresAt: payment?.holdExpiresAt ?? null,
        /**
         * What the screen actually counts down from, seeded off the **server's**
         * clock.
         *
         * The deadline alone is not enough. A phone a few minutes fast turns
         * `holdExpiresAt − Date.now()` into a timer that reaches zero while the
         * seat is still held, or one still ticking after the sweeper gave it
         * away. Send the remaining seconds and the first frame is right;
         * decrement locally from there.
         *
         * Null when there is no hold running — free hotspot, already paid,
         * already expired.
         */
        holdSecondsRemaining:
          state === 'approved_awaiting_payment'
            ? holdSecondsRemaining(payment?.holdExpiresAt)
            : null,
        // The policy line — "Complete payment within 6 hours. If not paid in
        // time, your spot is released and you'll need to apply for the hotspot
        // again". A number, so the copy never goes stale when it is tuned.
        // A seat offered off the waitlist has the shorter window.
        ...holdWindow(payment),
        refundCutoffHours: payment?.refundCutoffHours ?? null,
      },
      /**
       * "Track refund" for anybody with a refund on this hotspot — after leaving
       * before the cutoff or being removed by the host too, not only after a
       * cancellation. `nextAction` stays the primary button (for a left
       * attendee that is "Request to Join"); this is the secondary link to the
       * Refund Status screen. Null when there has never been a refund.
       */
      refundTracking: refundExists
        ? { kind: 'view_refund', label: 'Track refund', endpoint: `GET /hotspots/${hotspot._id}/refund` }
        : null,
      /**
       * Present only on a hotspot the host called off, and only for somebody who
       * actually paid.
       *
       * The refund is already in flight — cancelling issues it — so this is a
       * receipt rather than an offer, and it names the withheld processing fee
       * because a refund that is ₹4 short with no explanation reads as an error.
       */
      cancellation:
        state === 'cancelled'
          ? {
              cancelledAt: hotspot.cancellation?.cancelledAt ?? null,
              message: hotspot.cancellation?.message ?? null,
              reason: hotspot.cancellation?.reason ?? null,
              reasonLabel: cancelReasonLabel(hotspot.cancellation?.reason),
              refundProcessingHours: env.hotspot.refundProcessingHours,
              refund:
                payment?.status === 'refunded' || payment?.status === 'paid'
                  ? refundBreakdown(
                      payment.amount ?? 0,
                      payment.currency ?? hotspot.pricing?.currency ?? 'INR'
                    )
                  : null,
              refundedAt: payment?.refundedAt ?? null,
            }
          : null,
      /**
       * The Waitlist screen. `position` is what to print ("#3"); it is counted,
       * because stored positions keep their gaps. `holdMinutes` is the window a
       * promoted person gets to pay — WAITLIST_OFFER_MINUTES (30), clamped to
       * kick-off; `holdHours` is the same number in hours.
       */
      waitlist:
        state === 'waitlisted'
          ? {
              position: (waitlistAhead ?? 0) + 1,
              peopleAhead: waitlistAhead ?? 0,
              spotsTaken: hotspot.joinedCount ?? 0,
              maxSpots: hotspot.maxSpots ?? 0,
              holdMinutes: env.hotspot.waitlistOfferMinutes,
              holdHours: env.hotspot.waitlistOfferMinutes / 60,
              notifyNewHotspots: hostSubscribed,
            }
          : null,
      pass: { status: passStatus(participant) },
      nextAction,
    },
  });
});

/** Withdrawing your own request, from the hotspot you asked about. */
export const withdrawJoinRequest = asyncHandler(async (req, res) => {
  const request = await JoinRequest.findOne({ hotspot: req.params.id, userId: req.user.id });
  if (!request || request.status !== 'pending') throw new ApiError(404, 'No pending request to withdraw');

  request.status = 'withdrawn';
  request.decidedAt = new Date();
  request.decidedBy = req.user.id;
  await request.save();

  await syncPendingCount(req.params.id);

  res.status(200).json({ success: true, message: 'Request withdrawn', data: { state: 'none' } });
});

/**
 * The Join requests screen — everything waiting on me, across every hotspot I
 * host.
 *
 * One query on `hostUserId`, which is why that field is denormalised onto the
 * request. The alternative is "find my hotspots, then find requests on any of
 * them", which is two round trips and an `$in` that grows with the number of
 * hotspots a host has ever run.
 *
 * The per-hotspot filter chips ("Football 2", "Rooftop 1") come back in `meta`
 * from the same rows, so opening the screen is one request.
 */
export const listHostRequests = asyncHandler(async (req, res) => {
  const q = parseQuery(requestsQuerySchema, req.query);

  /**
   * A request on a hotspot that is cancelled or over is not "waiting" for
   * anything — the host can no longer let anybody in. Cancelling now closes
   * them (they become `expired`), but rows from before that change, and
   * hotspots that simply ended, still read `pending`, and the inbox counted
   * them in "6 waiting". They are left out of the pending view and the chips;
   * the history views (`all`, `declined`, …) still show everything.
   */
  const now = new Date();
  const closed = await Hotspot.find({
    hostUserId: req.user.id,
    $or: [{ status: { $in: ['cancelled', 'completed'] } }, { endsAt: { $lte: now } }],
  }).distinct('_id');

  const filter = { hostUserId: req.user.id };
  if (q.status !== 'all') filter.status = q.status;
  if (q.status === 'pending') filter.hotspot = { $nin: closed };
  if (q.hotspotId) filter.hotspot = q.hotspotId;

  const [rows, total, chips] = await Promise.all([
    JoinRequest.find(filter).sort({ createdAt: 1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    JoinRequest.countDocuments(filter),
    // Chips always count *pending*, whatever the list is filtered to. A chip
    // reading "Football 2" while showing declined rows would be lying.
    JoinRequest.aggregate([
      { $match: { hostUserId: req.user.id, status: 'pending', hotspot: { $nin: closed } } },
      { $group: { _id: '$hotspot', count: { $sum: 1 } } },
    ]),
  ]);

  const hotspotIds = [...new Set([...rows.map((row) => String(row.hotspot)), ...chips.map((chip) => String(chip._id))])];
  const hotspots = await Hotspot.find({ _id: { $in: hotspotIds } }).select('name startsAt');
  const byId = new Map(hotspots.map((hotspot) => [String(hotspot._id), hotspot]));

  res.status(200).json({
    success: true,
    data: rows.map((row) => toRequestJson(row, { hotspot: byId.get(String(row.hotspot)) })),
    meta: {
      ...pageMeta(q, total, req),
      status: q.status,
      pendingTotal: chips.reduce((sum, chip) => sum + chip.count, 0),
      byHotspot: chips.map((chip) => ({
        hotspotId: String(chip._id),
        name: byId.get(String(chip._id))?.name ?? null,
        pending: chip.count,
      })),
    },
  });
});

/** The same list, narrowed to one hotspot — reached from its manage sheet. */
export const listRequestsForHotspot = asyncHandler(async (req, res) => {
  /**
   * Swept **before** the hotspot is read, not after.
   *
   * `loadOwnHotspot` takes a snapshot, and the sweep decrements `joinedCount` on
   * the document — so releasing afterwards leaves the capacity line one seat
   * behind while the Approved tab has already dropped that person. Same order as
   * the attendees screen, and for the same reason.
   */
  await releaseExpiredHolds(req.params.id);

  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  const q = parseQuery(requestsQuerySchema, req.query);

  /**
   * Approved means **approved and still in**, not "approved at some point".
   *
   * A lapsed hold now moves the request to `expired` — the sweep above does it
   * before anything here is counted — so those rows leave this tab on their own
   * and the person is free to ask again.
   *
   * The scope to currently-seated people stays on top of that, and is not
   * redundant: somebody who paid and then **left** keeps an `approved` request
   * with no seat behind it, and rows written before the `expired` stamp existed
   * are still sitting at `approved` too. Both would otherwise show the host
   * people who are not on the hotspot, each with a Cancel button and nothing to
   * cancel.
   */
  const seated = await Participant.find({
    hotspot: hotspot._id,
    status: { $in: OCCUPYING_STATUSES },
  }).select('userId status payment');

  const byUser = new Map(seated.map((p) => [String(p.userId), p]));
  const seatedIds = [...byUser.keys()];

  const scopeToSeated = (base) => ({ ...base, userId: { $in: seatedIds } });

  const filter = { hotspot: hotspot._id };
  if (q.status !== 'all') filter.status = q.status;
  if (q.status === 'approved') Object.assign(filter, scopeToSeated(filter));

  const [rows, total, pending, approved] = await Promise.all([
    JoinRequest.find(filter).sort({ createdAt: 1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    JoinRequest.countDocuments(filter),
    // Both chips on the first load, whichever tab the list is showing. A count
    // that needed its own round trip is a chip that renders a beat late.
    JoinRequest.countDocuments({ hotspot: hotspot._id, status: 'pending' }),
    JoinRequest.countDocuments(
      scopeToSeated({ hotspot: hotspot._id, status: 'approved' })
    ),
  ]);

  res.status(200).json({
    success: true,
    data: rows.map((row) => toRequestJson(row, { hotspot, participant: byUser.get(String(row.userId)) })),
    meta: {
      ...pageMeta(q, total, req),
      status: q.status,
      /** The two chips — "Requests 3 · Approved 16". */
      counts: { pending, approved },
      /**
       * "16 of 22 spots filled", and what disables Approve.
       *
       * In `meta` rather than on every row because this screen is one hotspot:
       * the same three numbers repeated down the list would be three chances for
       * a stale row to disagree with the header.
       */
      capacity: {
        joinedCount: hotspot.joinedCount ?? 0,
        maxSpots: hotspot.maxSpots ?? 0,
        spotsLeft: Math.max((hotspot.maxSpots ?? 0) - (hotspot.joinedCount ?? 0), 0),
        isFull: (hotspot.joinedCount ?? 0) >= (hotspot.maxSpots ?? 0),
      },
      /** The category chip above the list — "Sports". Same reasoning as capacity. */
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        startsAt: hotspot.startsAt,
        category: hotspot.category
          ? { id: String(hotspot.category.id), slug: hotspot.category.slug, label: hotspot.category.label }
          : null,
      },
    },
  });
});

/**
 * Turns one approved request into a participant.
 *
 * Shared by Approve and Approve all so the capacity claim, the counter and the
 * payment terms are written the same way both times. The atomic claim is the same
 * one the open-join path uses, and for the same reason: two approvals landing
 * together must not both take the last spot.
 *
 * Returns a reason rather than throwing when there is no room, because Approve
 * all has to keep going through the rest of the list. A batch that stops dead on
 * the first full hotspot would leave the host approving one at a time to find out
 * which ones worked.
 */
const approveOne = async (request, { actorId }) => {
  const hotspot = await Hotspot.findById(request.hotspot).select('_id name status startsAt pricing');
  if (!hotspot) return { ok: false, reason: 'missing' };

  const profile = {
    displayName: request.displayName,
    username: request.username,
    avatarUrl: request.avatarUrl,
  };

  // Seating is shared with the invite-accept path, so a request approved by the
  // host and an invite accepted by its recipient produce identical participants.
  const seated = await seatParticipant(hotspot, { userId: request.userId, profile, source: request.source });

  if (!seated.ok) {
    /**
     * Full is a queue, not a refusal.
     *
     * The host said yes; there is just no seat yet. The person goes on the
     * waitlist with the approval intact, and `fillFromWaitlist` offers them the
     * next seat that comes back with the usual 6-hour hold — no second decision
     * from the host. Only a live, not-yet-started hotspot queues anybody:
     * `seatParticipant` also answers `full` for one that is no longer published.
     */
    const queueable =
      seated.reason === 'full' &&
      hotspot.status === 'published' &&
      (!hotspot.startsAt || hotspot.startsAt.getTime() > Date.now());
    if (!queueable) return seated;

    const queued = await waitlistParticipant(hotspot, { userId: request.userId, profile, source: request.source });
    if (!queued.ok) return queued;

    request.status = 'approved';
    request.decidedAt = new Date();
    request.decidedBy = actorId;
    await request.save();

    notify({
      userId: request.userId,
      type: 'hotspot_waitlisted',
      subject: { kind: 'hotspot', id: String(request.hotspot), preview: hotspot.name },
      deepLink: `/hotspots/${request.hotspot}`,
    });

    return {
      ok: true,
      waitlisted: true,
      spotsLeft: 0,
      participantStatus: 'waitlist',
      waitlistPosition: queued.waitlistPosition,
      peopleAhead: queued.peopleAhead,
      holdExpiresAt: null,
      amountDue: 0,
    };
  }

  request.status = 'approved';
  request.decidedAt = new Date();
  request.decidedBy = actorId;
  await request.save();

  const startsAt = seated.hotspot.startsAt ? new Date(seated.hotspot.startsAt) : null;
  notify({
    userId: request.userId,
    type: 'hotspot_request_approved',
    subject: { kind: 'hotspot', id: String(request.hotspot), preview: seated.hotspot.name },
    deepLink: `/hotspots/${request.hotspot}`,
    // "Rooftop music night · Sat 8:00 PM" (D6).
    meta: startsAt ? { startsAt: startsAt.toISOString(), when: formatWhen(startsAt) } : null,
  });

  return {
    ok: true,
    spotsLeft: seated.spotsLeft,
    participantStatus: seated.status,
    holdExpiresAt: seated.holdExpiresAt,
    amountDue: seated.amountDue,
  };
};

/** Loads a request and refuses anyone who is not the host it was sent to. */
/**
 * A request on a hotspot this caller hosts, in a state they can act on.
 *
 * `expect` is which statuses the caller's action makes sense from. Approve and
 * decline want `pending`; unapprove wants `approved`, because reversing a
 * decision is only possible once one has been made. Passing the expectation in
 * rather than hard-coding `pending` is what lets both share the ownership and
 * existence checks — the parts that must never diverge.
 */
const loadRequest = async (requestId, hostUserId, { expect = ['pending'] } = {}) => {
  if (!mongoose.isValidObjectId(requestId)) throw new ApiError(400, 'Invalid request id');

  const request = await JoinRequest.findById(requestId);
  if (!request) throw new ApiError(404, 'Request not found');
  // 404 rather than 403: whether a request exists on somebody else's hotspot is
  // not information this caller is entitled to.
  if (request.hostUserId !== hostUserId) throw new ApiError(404, 'Request not found');

  if (!expect.includes(request.status)) {
    throw new ApiError(409, `This request was already ${request.status}`);
  }

  return request;
};

export const approveRequest = asyncHandler(async (req, res) => {
  const request = await loadRequest(req.params.requestId, req.user.id);
  const result = await approveOne(request, { actorId: req.user.id });

  if (!result.ok) {
    throw new ApiError(
      409,
      result.reason === 'already_on'
        ? 'They are already on this hotspot'
        : 'This hotspot is no longer taking people — it has started, ended or been cancelled'
    );
  }

  await syncPendingCount(request.hotspot);

  /**
   * On a paid hotspot, approving does not seat somebody — it holds the seat for
   * them. `participantStatus` and `holdExpiresAt` are what let the host's screen
   * say "approved, awaiting payment by 9am" rather than implying they are in.
   * On a full hotspot it queues them: `participantStatus: 'waitlist'`.
   */
  res.status(200).json({
    success: true,
    message: result.waitlisted
      ? `Approved — no seat free, so they are number ${result.peopleAhead + 1} on the waitlist`
      : result.participantStatus === 'reserved'
        ? 'Approved — seat held until they pay'
        : 'Approved',
    data: {
      requestId: String(request._id),
      status: 'approved',
      participantStatus: result.participantStatus,
      holdExpiresAt: result.holdExpiresAt,
      amountDue: result.amountDue,
      spotsLeft: result.spotsLeft,
      waitlistPosition: result.waitlisted ? result.peopleAhead + 1 : null,
    },
  });
});

/**
 * Undoing an approval, while the seat is still only held.
 *
 * Deliberately refuses once the participant is `going`. At that point money has
 * moved, and removing somebody is a refund decision with a policy attached — not
 * an admin action a host should be able to take with one tap. Cancel the hotspot
 * or talk to them.
 *
 * The request drops back to `pending` rather than `declined`: the host is
 * reversing their own action, not answering the person.
 */
export const unapproveRequest = asyncHandler(async (req, res) => {
  const request = await loadRequest(req.params.requestId, req.user.id, { expect: ['approved'] });

  const participant = await Participant.findOne({
    hotspot: request.hotspot,
    userId: request.userId,
  });

  /**
   * Read off the seat, not the hotspot's price: a free approval confirms on the
   * spot, so "they have already paid" told the host something untrue there.
   */
  if (participant?.status === 'going') {
    throw new ApiError(
      409,
      participant.payment?.status === 'paid'
        ? 'They have already paid and are confirmed — removing them now is a refund, not an unapproval'
        : "They're already confirmed — remove them from the attendee list instead"
    );
  }

  if (participant?.status === 'waitlist') {
    // Queued, not seated — nothing to hand back.
    await Participant.deleteOne({ _id: participant._id, status: 'waitlist' });
  } else if (participant) {
    // Filtered on `reserved` so a hold that expired a moment ago is not counted
    // twice: the sweeper would already have given that seat back.
    const undone = await Participant.deleteOne({ _id: participant._id, status: 'reserved' });
    if (undone.deletedCount) {
      await Hotspot.findOneAndUpdate({ _id: request.hotspot }, [
        { $set: { joinedCount: { $max: [0, { $subtract: ['$joinedCount', 1] }] } } },
      ]);
      await fillFromWaitlist(request.hotspot);
    }
  }

  request.status = 'pending';
  request.decidedAt = null;
  request.decidedBy = null;
  await request.save();

  const pending = await syncPendingCount(request.hotspot);
  const named = await Hotspot.findById(request.hotspot).select('name').lean();

  notify({
    userId: request.userId,
    type: 'hotspot_request_unapproved',
    // The name, so the row can say which hotspot (2 Nov 2026).
    subject: { kind: 'hotspot', id: String(request.hotspot), preview: named?.name ?? null },
    deepLink: `/hotspots/${request.hotspot}`,
  });

  res.status(200).json({
    success: true,
    message: 'Approval withdrawn — the seat is back in the pool',
    data: { requestId: String(request._id), status: 'pending', pendingRequestCount: pending },
  });
});

export const declineRequest = asyncHandler(async (req, res) => {
  const request = await loadRequest(req.params.requestId, req.user.id);

  request.status = 'declined';
  request.decidedAt = new Date();
  request.decidedBy = req.user.id;
  await request.save();

  await syncPendingCount(request.hotspot);
  const named = await Hotspot.findById(request.hotspot).select('name').lean();

  /**
   * The requester is told, and deliberately so.
   *
   * Silence would be kinder to the host and worse for everybody else: somebody
   * who asked to join is waiting on an answer, and leaving them to work it out
   * from a button that never changes is the least respectful option available.
   */
  notify({
    userId: request.userId,
    type: 'hotspot_request_declined',
    subject: { kind: 'hotspot', id: String(request.hotspot), preview: named?.name ?? null },
    deepLink: `/hotspots/${request.hotspot}`,
  });

  res.status(200).json({
    success: true,
    message: 'Declined',
    data: { requestId: String(request._id), status: 'declined' },
  });
});

/**
 * "Approve all".
 *
 * Sequential rather than parallel, on purpose. Each approval claims a spot, and
 * running them concurrently against the same hotspot would have every claim read
 * the same capacity — the atomic update would keep the count honest, but the
 * host would get a pile of "full" results in an order nobody can explain.
 *
 * Oldest first, so a partially-full hotspot admits the people who waited longest.
 * What did not fit comes back listed rather than swallowed: a host who taps
 * Approve all on 12 requests for 4 spots needs to know which 8 are still waiting.
 */
export const approveAllRequests = asyncHandler(async (req, res) => {
  const filter = { hostUserId: req.user.id, status: 'pending' };
  if (req.body.hotspotId) filter.hotspot = req.body.hotspotId;
  if (req.body.requestIds?.length) filter._id = { $in: req.body.requestIds };

  const requests = await JoinRequest.find(filter).sort({ createdAt: 1 }).limit(100);
  if (!requests.length) throw new ApiError(404, 'Nothing pending to approve');

  const approved = [];
  const waitlisted = [];
  const skipped = [];

  for (const request of requests) {
    // eslint-disable-next-line no-await-in-loop -- capacity is shared; see above
    const result = await approveOne(request, { actorId: req.user.id });
    if (result.ok && result.waitlisted) waitlisted.push(String(request._id));
    else if (result.ok) approved.push(String(request._id));
    else skipped.push({ requestId: String(request._id), reason: result.reason });
  }

  const touched = [...new Set(requests.map((request) => String(request.hotspot)))];
  await Promise.all(touched.map((hotspotId) => syncPendingCount(hotspotId)));

  res.status(200).json({
    success: true,
    message: [
      `Approved ${approved.length}`,
      waitlisted.length ? `${waitlisted.length} on the waitlist` : null,
      skipped.length ? `${skipped.length} skipped` : null,
    ]
      .filter(Boolean)
      .join(', '),
    /**
     * `waitlisted` are approved too — their request is `approved` — but hold no
     * seat yet. `skipped` is now only what could not be acted on at all (the
     * hotspot started or closed, or they were already on it); full no longer
     * lands there.
     */
    data: { approved, waitlisted, skipped },
  });
});
