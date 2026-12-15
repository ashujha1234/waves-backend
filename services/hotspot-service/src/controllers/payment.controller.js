import crypto from 'node:crypto';

import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { gatewayFor, providerForHost } from '../services/gateways/index.js';
import { notify } from '../services/notification.client.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { holdSecondsRemaining, releaseExpiredHolds } from '../utils/holds.js';
import { loadOwnHotspot, parseQuery } from '../utils/hostGuard.js';
import { paymentsQuerySchema } from '../validators/hotspot.validator.js';
import { processingFee } from '../utils/fees.js';
import { refundParticipant, refundUnseatedCapture, retryFailedRefunds } from '../utils/refunds.js';
import { onPayoutAccountEvent, payoutAccountIdFor } from '../utils/payoutAccount.js';
import { logger } from '../utils/logger.js';
import { rescoreOnly } from '../utils/trending.js';
import { fillFromWaitlist, holdWindow } from '../utils/seating.js';
import { hotspotChanged } from '../services/chat.client.js';
import { payoutDelayHours } from '../utils/consoleSettings.js';
import { isHostPaused } from '../utils/reportHold.js';

/**
 * Money, in the minor unit throughout.
 *
 * Paise and cents, never rupees and dollars — every provider works this way, and
 * floating-point currency loses money in arithmetic. `12500` is ₹125.00.
 */
const toMinor = (amount) => Math.round(Number(amount) * 100);

const toMajor = (minor) => (minor ?? 0) / 100;

/**
 * The three figures under the Pay button — "₹200 + ₹4 fee = ₹204".
 *
 * Returned in major units alongside the provider's payload, which is in minor
 * ones, because this is display copy rather than a charge instruction. A client
 * that derived the fee itself from a percentage would round it independently and
 * eventually print a breakdown that does not add up to the amount its own
 * payment sheet is about to take.
 */
const chargeLines = (payment) => ({
  amount: toMajor(payment.amountMinor),
  processingFee: toMajor(payment.processingFeeMinor),
  processingFeePercent: env.payments.processingFeePercent,
  total: toMajor(payment.chargedMinor),
  currency: payment.currency,
});

/**
 * Starts a payment for the caller's held seat.
 *
 * Only a `reserved` participant can pay: a free hotspot has nothing to charge
 * for, somebody already `going` has paid, and an expired hold no longer owns a
 * seat to confirm. Lapsed holds are released first so the third case is answered
 * honestly rather than by taking money for a seat that has gone.
 *
 * Reuses an existing `created` order rather than minting a second one. A host
 * tapping Pay, backgrounding the app and tapping again should not end up with
 * two orders, one of which is destined to be abandoned.
 */
export const createPaymentIntent = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  await releaseExpiredHolds(req.params.id);

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  /**
   * Checked before the seat, not after. A cancelled hotspot can still have a
   * `reserved` row on it from before the cancel, and the seat check alone
   * happily took ₹500 for an event that was never going to happen and minted a
   * valid entry pass for it.
   */
  if (hotspot.status !== 'published') {
    throw new ApiError(
      409,
      hotspot.status === 'cancelled'
        ? 'This hotspot was cancelled — there is nothing to pay for'
        : 'This hotspot is not taking payments'
    );
  }

  const participant = await Participant.findOne({ hotspot: hotspot._id, userId: req.user.id });
  if (!participant) throw new ApiError(404, 'You are not on this hotspot');

  if (participant.status === 'going') {
    throw new ApiError(409, 'You have already paid for this hotspot');
  }
  if (participant.status === 'expired') {
    throw new ApiError(409, 'Your hold ran out and the seat went back to the pool');
  }
  if (participant.status !== 'reserved') {
    throw new ApiError(409, `Nothing to pay — your place is "${participant.status}"`);
  }

  const existing = await Payment.findOne({
    hotspot: hotspot._id,
    userId: req.user.id,
    status: 'created',
  });

  const provider = providerForHost(hotspot.hostCountry);
  const gateway = gatewayFor(provider);

  if (existing) {
    // Re-issue the client payload for the order that already exists rather than
    // creating another. The provider order is the durable thing; the payload is
    // just what the SDK needs to open the sheet.
    const intent = await gateway.createIntent({
      payment: existing,
      hotspot,
      hostAccountId: existing.payoutAccountId,
      reuseOrderId: existing.providerOrderId,
    });

    return res.status(200).json({
      success: true,
      data: {
        paymentId: String(existing._id),
        ...intent.clientPayload,
        ...chargeLines(existing),
        expiresAt: participant.payment?.holdExpiresAt ?? null,
      },
    });
  }

  const payment = new Payment({
    hotspot: hotspot._id,
    participant: participant._id,
    userId: req.user.id,
    provider,
    // Filled in below. Required on the schema, so the row is not saved until the
    // provider has actually issued an order — a ledger row for an order that
    // does not exist is worse than no row.
    providerOrderId: 'pending',
    amountMinor: toMinor(participant.payment?.amount ?? 0),
    /**
     * Frozen onto the row at order time, not read from configuration when the
     * webhook lands. The attendee agreed to a figure on screen; a rate change
     * between the sheet opening and the money arriving must not move it.
     */
    processingFeeMinor: toMinor(
      processingFee(participant.payment?.amount ?? 0)
    ),
    currency: participant.payment?.currency ?? 'INR',
  });

  if (!payment.amountMinor) throw new ApiError(409, 'This hotspot is free — there is nothing to pay');

  /**
   * The host's **activated** payout account at this moment — read per order, not
   * copied onto the hotspot at creation, so a host who finishes payout setup
   * after publishing is paid for every seat sold from then on. Mirrored onto
   * the hotspot for the payout screen.
   */
  const hostAccountId = provider === 'razorpay'
    ? await payoutAccountIdFor(hotspot.hostUserId, hotspot.payoutAccountId ?? null)
    : hotspot.hostPayoutAccountId;
  if (hostAccountId && hostAccountId !== hotspot.hostPayoutAccountId) {
    await Hotspot.updateOne({ _id: hotspot._id }, { $set: { hostPayoutAccountId: hostAccountId } });
  }

  const intent = await gateway.createIntent({
    payment,
    hotspot,
    hostAccountId,
  });

  payment.providerOrderId = intent.providerOrderId;
  // Where the host's share goes and when it is released — read back by a refund
  // (to reverse the transfer) and by the payout screen.
  payment.payoutAccountId = intent.payoutAccountId ?? null;
  payment.payoutHoldUntil = intent.payoutHoldUntil ?? null;
  await payment.save();

  res.status(201).json({
    success: true,
    data: {
      paymentId: String(payment._id),
      ...intent.clientPayload,
      ...chargeLines(payment),
      expiresAt: participant.payment?.holdExpiresAt ?? null,
    },
  });
});

/**
 * The host's Payments screen — who has paid, who has not, and what is owed.
 *
 * Its own endpoint rather than a filter on `/attendees`, because the two answer
 * different questions and carry different summaries. The attendee list is about
 * *attendance*: tabs for going, checked-in and waitlist, and a check-in button.
 * This is about *money*: expected versus collected, a paid/pending/refunded
 * split, the rail and timestamp each payment came in on, and a Remind button.
 * Folding them together would mean one screen's tabs filtering the other's
 * summary.
 *
 * `expected` is deliberately **not** `maxSpots × splitPerPerson`. It is the sum
 * of what the people actually on the hotspot were each asked for, frozen at the
 * moment they joined — a host who raised the price on Friday is owed the old
 * amount by everybody who joined on Monday, and multiplying the current price by
 * the current headcount would quietly overstate the total.
 */
export const listPayments = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.pricing?.mode !== 'paid') {
    throw new ApiError(409, 'This hotspot is free — there is nothing to collect');
  }

  // A lapsed hold is not money in flight. Released first so `pending` counts only
  // the people who can still pay.
  await releaseExpiredHolds(hotspot._id);

  const q = parseQuery(paymentsQuerySchema, req.query);

  /**
   * Only rows that owe or have paid something. A host who is not charged, and
   * anybody on the waitlist, has no place on a payments screen — a waitlist row
   * showing "Pending ₹0" is a chase nobody should start.
   */
  const rows = await Participant.find({
    hotspot: hotspot._id,
    status: { $in: ['going', 'reserved'] },
    'payment.status': { $in: ['pending', 'paid', 'refunded'] },
  })
    .sort({ 'payment.status': 1, joinedAt: 1 })
    .lean();

  /**
   * The ledger, joined in one query rather than per row.
   *
   * It answers a question the participant row cannot: whether an order was ever
   * created. That is the difference between the design's two pending subtitles —
   * "payment link sent" and "no payment yet" — and it is worth distinguishing,
   * because one of them is somebody who started and stopped and the other has
   * not opened the sheet.
   */
  const ledger = await Payment.find({ hotspot: hotspot._id })
    .select('userId status providerOrderId method capturedAt createdAt refundedAt refundedMinor refund')
    .sort({ createdAt: -1 })
    .lean();

  const latestByUser = new Map();
  for (const entry of ledger) if (!latestByUser.has(entry.userId)) latestByUser.set(entry.userId, entry);

  /**
   * Every refund on this hotspot, per person, newest first.
   *
   * One person can have more than one: pay, leave before the cutoff (refund),
   * request again, pay again, then the host cancels (second refund). Each seat
   * was its own payment, so each refund is its own entry. The Payments screen
   * keeps one row per person — "₹400 returned · 2 refunds" — and `refunds[]`
   * carries the entries behind it.
   */
  const refundsByUser = new Map();
  for (const entry of ledger) {
    const minor = entry.refundedMinor || entry.refund?.amountMinor || 0;
    if (entry.status !== 'refunded' && !entry.refund?.requestedAt) continue;
    const list = refundsByUser.get(entry.userId) ?? [];
    list.push({
      amount: minor / 100,
      reason: entry.refund?.reason ?? null,
      reasonLabel: REFUND_REASON_LABELS[entry.refund?.reason] ?? null,
      reference: entry.refund?.reference ?? null,
      status: entry.refund?.status ?? (entry.status === 'refunded' ? 'processed' : null),
      refundedAt: entry.refundedAt ?? entry.refund?.sentAt ?? entry.refund?.requestedAt ?? null,
    });
    refundsByUser.set(entry.userId, list);
  }
  const refundTotal = (userId) => (refundsByUser.get(userId) ?? []).reduce((t, r) => t + r.amount, 0);
  const refundFields = (userId) => {
    const refunds = refundsByUser.get(userId) ?? [];
    return { refundCount: refunds.length, refundedTotal: refundTotal(userId), refunds };
  };

  /**
   * The Refunded tab. Leaving before the cutoff and being removed by the host
   * both delete the participant row, so those refunds exist only in the ledger —
   * without these rows the tab was always empty. Unless they are back on the
   * hotspot, such people get a row built from the ledger alone.
   */
  const onHotspot = new Set(rows.map((row) => row.userId));
  const refundedOnly = [...refundsByUser.keys()].filter((userId) => !onHotspot.has(userId));

  const profiles = await getProfiles(req.accessToken, [...rows.map((row) => row.userId), ...refundedOnly]);

  const refundedRows = refundedOnly.map((userId) => {
    const profile = profiles.get(userId);
    const last = latestByUser.get(userId) ?? null;
    const fields = refundFields(userId);
    return {
      userId,
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
      joinedAt: null,
      status: 'refunded',
      // Everything returned to this person — "₹400 returned · 2 refunds".
      amount: fields.refundedTotal,
      currency: hotspot.pricing.currency,
      method: last?.method ?? null,
      paidAt: last?.capturedAt ?? null,
      refundedAt: fields.refunds[0]?.refundedAt ?? null,
      holdExpiresAt: null,
      holdSecondsRemaining: null,
      reference: null,
      pendingReason: null,
      lastReminderAt: null,
      canRemind: false,
      ...fields,
    };
  });

  const decorated = rows.map((row) => {
    const profile = profiles.get(row.userId);
    const order = latestByUser.get(row.userId) ?? null;
    const status = row.payment?.status ?? 'pending';

    return {
      userId: row.userId,
      displayName: profile?.displayName ?? row.displayName,
      username: profile?.username ?? row.username,
      avatarUrl: profile?.avatarUrl ?? row.avatarUrl,
      joinedAt: row.joinedAt,
      status,
      amount: row.payment?.amount ?? 0,
      currency: row.payment?.currency ?? hotspot.pricing.currency,
      method: row.payment?.method ?? null,
      paidAt: row.payment?.paidAt ?? null,
      refundedAt: row.payment?.refundedAt ?? null,
      holdExpiresAt: row.payment?.holdExpiresAt ?? null,
      /**
       * How long this person has left, for the pending rows on the Payments
       * screen.
       *
       * The design's row reads "Joined 12 Aug · payment link sent", which was
       * fine on a twenty-four hour window and is not on a six-hour one — the
       * useful line is "2h 10m left". The field is here so that copy change costs
       * nothing extra to fetch.
       */
      holdSecondsRemaining: holdSecondsRemaining(row.payment?.holdExpiresAt),
      reference: row.payment?.reference ?? null,
      /**
       * Which of the two pending sentences to print. `link_sent` means an order
       * exists at the provider; `no_payment_yet` means they have not started.
       * Null once there is nothing left to chase.
       */
      pendingReason:
        status === 'pending' ? (order ? 'link_sent' : 'no_payment_yet') : null,
      lastReminderAt: row.payment?.reminderSentAt ?? null,
      // Whether a Remind button belongs on this row at all.
      canRemind: status === 'pending',
      // A paid row can carry an earlier refund too (left, came back, paid again).
      ...refundFields(row.userId),
    };
  });

  // A refunded row's amount is everything returned to that person, not one seat.
  for (const row of decorated) {
    if (row.status === 'refunded' && row.refundCount) row.amount = row.refundedTotal;
  }

  decorated.push(...refundedRows);

  const sum = (predicate) =>
    decorated.filter(predicate).reduce((total, row) => total + row.amount, 0);

  const counts = {
    all: decorated.length,
    paid: decorated.filter((r) => r.status === 'paid').length,
    pending: decorated.filter((r) => r.status === 'pending').length,
    refunded: decorated.filter((r) => r.status === 'refunded').length,
  };

  const visible =
    q.status === 'all' ? decorated : decorated.filter((row) => row.status === q.status);

  const searched = q.search
    ? visible.filter((row) =>
        [row.displayName, row.username].some((field) =>
          field?.toLowerCase().includes(q.search.toLowerCase())
        )
      )
    : visible;

  res.status(200).json({
    success: true,
    data: searched,
    meta: {
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        startsAt: hotspot.startsAt,
        endsAt: hotspot.endsAt,
        perPerson: hotspot.pricing.splitPerPerson,
        currency: hotspot.pricing.currency,
      },
      summary: {
        collected: sum((r) => r.status === 'paid'),
        // What the people on the hotspot were each asked for — see the note above
        // on why this is not maxSpots × price.
        expected: sum((r) => r.status !== 'refunded'),
        pendingAmount: sum((r) => r.status === 'pending'),
        // Every refund on the hotspot, from the ledger — matches /payout's `refunded`.
        refundedAmount: [...refundsByUser.values()].flat().reduce((t, r) => t + r.amount, 0),
        currency: hotspot.pricing.currency,
        payoutStatus: hotspot.revenue?.payoutStatus ?? 'not_applicable',
        payoutSettledAt: hotspot.revenue?.payoutSettledAt ?? null,
        // "Payout settles to your account 24h after the hotspot ends."
        payoutEtaAt: hotspot.endsAt
          ? new Date(hotspot.endsAt.getTime() + payoutDelayHours() * 3600_000)
          : null,
        payoutDelayHours: payoutDelayHours(),
      },
      counts,
      status: q.status,
    },
  });
});

/**
 * "Remind" on a row, and "Remind all 4 pending" at the foot of the screen.
 *
 * Send `userId` for one person, or omit it for everybody still pending. One
 * endpoint rather than two, because the difference is the size of the set and
 * nothing else — and two endpoints would be two places for the throttle below to
 * be applied to only one of them.
 *
 * **Throttled per person, not per request.** A host tapping "Remind all" three
 * times in a minute must not send three notifications to the same people; the
 * design has one button and no cooldown drawn on it, so the ceiling has to live
 * here. `reminderSentAt` is the same field the automatic T−2h nudge stamps, which
 * is deliberate: a person should not get a manual chase and an automatic one
 * minutes apart.
 */
export const remindPendingPayments = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.pricing?.mode !== 'paid') {
    throw new ApiError(409, 'This hotspot is free — there is nothing to chase');
  }

  await releaseExpiredHolds(hotspot._id);

  const cutoff = new Date(Date.now() - env.hotspot.reminderCooldownHours * 3600_000);

  const filter = {
    hotspot: hotspot._id,
    status: 'reserved',
    'payment.status': 'pending',
    ...(req.body?.userId ? { userId: req.body.userId } : {}),
  };

  const candidates = await Participant.find(filter).select('userId payment.reminderSentAt').lean();

  if (!candidates.length) {
    throw new ApiError(404, 'Nobody on this hotspot has a payment outstanding');
  }

  const dueForReminder = candidates.filter(
    (row) => !row.payment?.reminderSentAt || row.payment.reminderSentAt <= cutoff
  );

  /**
   * Stamped in the same update that selects them, so two taps racing cannot both
   * pass the cooldown check — the same reasoning as the sweeper's own reminder.
   */
  const stamped = await Participant.updateMany(
    {
      hotspot: hotspot._id,
      userId: { $in: dueForReminder.map((row) => row.userId) },
      status: 'reserved',
      $or: [
        { 'payment.reminderSentAt': null },
        { 'payment.reminderSentAt': { $lte: cutoff } },
      ],
    },
    { $set: { 'payment.reminderSentAt': new Date() } }
  );

  for (const row of dueForReminder) {
    notify({
      userId: row.userId,
      type: 'hotspot_payment_reminder',
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
      deepLink: `/hotspots/${hotspot._id}/requests/me`,
    });
  }

  const skipped = candidates.length - dueForReminder.length;

  res.status(200).json({
    success: true,
    message: stamped.modifiedCount
      ? `Reminded ${stamped.modifiedCount} ${stamped.modifiedCount === 1 ? 'person' : 'people'}`
      : 'Everybody outstanding was reminded recently',
    data: {
      reminded: stamped.modifiedCount,
      // Named rather than silently dropped: a host who taps Remind and sees
      // nothing happen deserves to know it was the cooldown, not a failure.
      skippedRecentlyReminded: skipped,
      cooldownHours: env.hotspot.reminderCooldownHours,
    },
  });
});

/** "Export payment list (CSV)" — the money list, not the attendee list. */
export const exportPayments = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.pricing?.mode !== 'paid') {
    throw new ApiError(409, 'This hotspot is free — there is nothing to export');
  }

  const rows = await Participant.find({
    hotspot: hotspot._id,
    status: { $in: ['going', 'reserved'] },
    'payment.status': { $in: ['pending', 'paid', 'refunded'] },
  })
    .sort({ 'payment.status': 1, joinedAt: 1 })
    .lean();

  const profiles = await getProfiles(req.accessToken, rows.map((row) => row.userId));

  const escape = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  const header = [
    'Name',
    'Username',
    'Status',
    'Amount',
    'Currency',
    'Method',
    'Joined at',
    'Paid at',
    'Refunded at',
    'Reference',
  ];
  const lines = [header.join(',')];

  for (const row of rows) {
    const profile = profiles.get(row.userId);
    lines.push(
      [
        profile?.displayName ?? row.displayName,
        profile?.username ?? row.username,
        row.payment?.status,
        row.payment?.amount,
        row.payment?.currency,
        row.payment?.method,
        row.joinedAt?.toISOString(),
        row.payment?.paidAt?.toISOString(),
        row.payment?.refundedAt?.toISOString(),
        row.payment?.reference,
      ]
        .map(escape)
        .join(',')
    );
  }

  const fileName = `${hotspot.slug ?? hotspot._id}-payments.csv`;
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="${fileName}"`);
  res.status(200).send(lines.join('\n'));
});

/** Where the app polls after the provider's sheet closes. */
export const getPaymentStatus = asyncHandler(async (req, res) => {
  const participant = await Participant.findOne({
    hotspot: req.params.id,
    userId: req.user.id,
  }).select('status payment');

  if (!participant) throw new ApiError(404, 'You are not on this hotspot');

  const payment = await Payment.findOne({ hotspot: req.params.id, userId: req.user.id }).sort({
    createdAt: -1,
  });

  res.status(200).json({
    success: true,
    data: {
      participantStatus: participant.status,
      paymentStatus: participant.payment?.status ?? 'not_required',
      amount: participant.payment?.amount ?? 0,
      /**
       * The fee lines, so the Pay button on Request Status reads the same figure
       * the sheet will charge.
       *
       * Taken from the ledger row when there is one and derived from the price
       * only as a fallback: the row froze the rate at order time, and a rate
       * changed since must not make this screen disagree with the order the
       * attendee is about to complete.
       */
      processingFee: payment
        ? toMajor(payment.processingFeeMinor)
        : processingFee(participant.payment?.amount ?? 0),
      processingFeePercent: env.payments.processingFeePercent,
      total: payment
        ? toMajor(payment.chargedMinor)
        : (participant.payment?.amount ?? 0) + processingFee(participant.payment?.amount ?? 0),
      currency: participant.payment?.currency ?? 'INR',
      holdExpiresAt: participant.payment?.holdExpiresAt ?? null,
      /**
       * Seconds left, off the server's clock — the same field screen 75 seeds
       * its countdown from. Sent here too because this endpoint is polled while
       * the provider's sheet is open, and the timer keeps running behind it.
       */
      holdSecondsRemaining:
        participant.status === 'reserved'
          ? holdSecondsRemaining(participant.payment?.holdExpiresAt)
          : null,
      // The policy line the app prints while polling — "Complete payment within
      // 6 hours" (30 min on a waitlist offer).
      ...holdWindow(participant.payment),
      settledAt: participant.payment?.paidAt ?? null,
      /** The rail — what the pass prints beside the amount. Null until captured. */
      method: participant.payment?.method ?? payment?.method ?? null,
      ledgerStatus: payment?.status ?? null,
      /**
       * The Payment Failed screen, when `ledgerStatus` is `failed`.
       *
       * `failureReason` is the provider's own sentence; `failureCode` and
       * `failureReasonCode` are its machine codes (Razorpay `error_code` /
       * `error_reason`, e.g. `BAD_REQUEST_ERROR` / `payment_timeout`) — map
       * those to your copy rather than printing them. `failedAt` is the
       * "attempted 10:42 AM" line, and `attemptMethod` the "₹200 via UPI".
       * The seat is still held: `holdSecondsRemaining` above is the retry clock.
       */
      failureReason: payment?.failureReason ?? null,
      failureCode: payment?.failureCode ?? null,
      failureReasonCode: payment?.failureReasonCode ?? null,
      failedAt: payment?.status === 'failed' ? (payment.failedAt ?? payment.updatedAt) : null,
      attemptMethod: payment?.method ?? null,
      /**
       * Whether the pass is ready, so the app polling this screen knows when to
       * move on to it rather than guessing from `paymentStatus`.
       */
      passReady: participant.status === 'going',
    },
  });
});

/**
 * Turns a captured payment into a confirmed seat.
 *
 * Split out so the webhook handler reads as routing and this reads as the state
 * change. Everything here is conditional on the row still being where it was
 * expected — a duplicate delivery finds nothing left to change and does nothing.
 */
const confirmSeat = async (payment, event) => {
  /**
   * A capture for a hotspot that is no longer on confirms nothing. Cancelling
   * releases held seats, but a sheet opened before the cancel can still be paid
   * after it — the caller refunds that capture instead of issuing a pass.
   */
  const live = await Hotspot.exists({ _id: payment.hotspot, status: 'published' });
  if (!live) return null;

  const participant = await Participant.findOneAndUpdate(
    { _id: payment.participant, status: 'reserved' },
    {
      $set: {
        status: 'going',
        'payment.status': 'paid',
        'payment.paidAt': new Date(),
        'payment.reference': event.paymentId,
        'payment.holdExpiresAt': null,
        // The rail, copied onto the row the pass screen reads. See the field's
        // comment on the model for why this is duplicated off the ledger.
        'payment.method': event.method ?? null,
      },
    },
    { new: true }
  );

  // Already confirmed by an earlier delivery of the same event. The ledger is
  // still updated below; the seat needs nothing.
  if (!participant) return null;
  // Chat slice 8: a paid seat is a member of the hotspot's group now.
  hotspotChanged(payment.hotspot, 'paid');

  const hotspot = await Hotspot.findOneAndUpdate(
    { _id: payment.hotspot },
    [
      ...rescoreOnly(),
      {
        $set: {
          'revenue.collected': {
            $add: [{ $ifNull: ['$revenue.collected', 0] }, participant.payment.amount],
          },
        },
      },
    ],
    { new: true }
  );

  /**
   * The entry pass is **not** minted here, deliberately.
   *
   * It could be — the seat is confirmed at this exact moment — but the code
   * carries the host's initials, and the host's display name lives in
   * user-service behind a bearer token this request does not have: the caller is
   * Razorpay. Minting here would mean either a second identity for
   * service-to-service profile reads on the webhook path, or a pass with two
   * random letters where the design shows `RM`.
   *
   * `GET /hotspots/{id}/pass` mints it instead, on the first read, where the host
   * profile is already being fetched for the "Show this to Rahul" line. One
   * indexed update on a screen open is the cheaper half of that trade.
   */

  // "₹200" on the row (D6): the seat price in major units, not the fee-inclusive charge.
  const paidMeta = { amount: (payment.amountMinor ?? 0) / 100, currency: payment.currency ?? 'INR' };

  notify({
    userId: participant.userId,
    type: 'hotspot_payment_confirmed',
    subject: { kind: 'hotspot', id: String(payment.hotspot), preview: hotspot?.name },
    deepLink: `/hotspots/${payment.hotspot}/pass`,
    meta: paidMeta,
  });

  // One row per payment — money is not grouped into "and 3 others" (D6).
  notify({
    userId: hotspot?.hostUserId,
    type: 'hotspot_payment_received',
    actor: { userId: participant.userId, displayName: participant.displayName },
    subject: { kind: 'hotspot', id: String(payment.hotspot), preview: hotspot?.name },
    deepLink: `/hotspots/${payment.hotspot}/attendees`,
    meta: paidMeta,
  });

  return participant;
};

/**
 * The provider calling us. **This is the only place a seat becomes confirmed.**
 *
 * The app's word that payment succeeded is worth nothing — a client can say
 * anything. The signature is verified before a single field of the body is read,
 * and the state change happens here or nowhere.
 *
 * Answers 200 to almost everything on purpose. A provider retries anything that
 * is not a 2xx, so returning an error for an event we do not care about, or for
 * one already handled, buys an escalating redelivery loop and no benefit. Only a
 * bad signature is worth a 400.
 */
export const handleWebhook = asyncHandler(async (req, res) => {
  const provider = req.params.provider;
  const gateway = gatewayFor(provider);

  // `req.rawBody` is captured by the JSON parser — signatures are computed over
  // the exact bytes sent, and a re-serialised object is not those bytes.
  const event = gateway.verifyWebhook({ headers: req.headers, rawBody: req.rawBody });

  if (event.type === 'refund_processed' || event.type === 'refund_failed') {
    await applyRefundEvent(event);
    return res.status(200).json({ success: true, message: 'Handled' });
  }

  // Host onboarding moved — re-read the linked account from Razorpay.
  if (event.type === 'payout_account') {
    await onPayoutAccountEvent(event.accountId);
    return res.status(200).json({ success: true, message: 'Handled' });
  }

  // The Route transfer behind a captured payment — its id is what the payout screen reads.
  if (event.type === 'transfer') {
    if (event.transferId && event.paymentId) {
      await Payment.updateOne(
        { providerPaymentId: event.paymentId },
        { $set: { payoutTransferId: event.transferId, payoutTransferStatus: event.transferStatus ?? null } }
      );
    }
    return res.status(200).json({ success: true, message: 'Handled' });
  }

  if (event.type === 'other' || !event.orderId) {
    return res.status(200).json({ success: true, message: 'Ignored' });
  }

  const payment = await Payment.findOne({ providerOrderId: event.orderId });
  if (!payment) {
    logger.warn(`Webhook for unknown order ${event.orderId} (${provider})`);
    return res.status(200).json({ success: true, message: 'Unknown order, ignored' });
  }

  /**
   * Dedupe and claim in one update.
   *
   * The event id is added only if it is not already there, and `modifiedCount`
   * tells us whether this delivery is the one that got it. Two deliveries racing
   * cannot both win, which a read-then-write check would allow.
   */
  const claim = await Payment.updateOne(
    { _id: payment._id, handledEventIds: { $ne: event.eventId } },
    { $addToSet: { handledEventIds: event.eventId } }
  );

  if (!claim.modifiedCount) {
    return res.status(200).json({ success: true, message: 'Already handled' });
  }

  if (event.type === 'captured') {
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: 'captured',
          providerPaymentId: event.paymentId,
          capturedAt: new Date(),
          method: event.method ?? null,
          ...(event.payer ? { payer: event.payer } : {}),
          providerRaw: event.raw,
        },
      }
    );
    await recordTransfer(payment, event.paymentId);
    const seated = await confirmSeat(payment, event);

    /**
     * Money in, no seat to give for it — the hotspot was cancelled, or the hold
     * lapsed, while the sheet was open. A repeat delivery for a seat that is
     * already `going` on this payment is the ordinary duplicate and is left
     * alone; anything else is refunded in full rather than kept.
     */
    if (!seated) {
      const current = await Participant.findById(payment.participant).select('status payment.reference');
      const alreadyConfirmed = current?.status === 'going' && current.payment?.reference === event.paymentId;
      if (!alreadyConfirmed) {
        const hotspot = await Hotspot.findById(payment.hotspot).select('name status');
        const fresh = await Payment.findById(payment._id);
        await refundUnseatedCapture(fresh, {
          hotspot,
          reason: hotspot?.status === 'cancelled' ? 'hotspot_cancelled' : null,
        });
      }
    }
  } else if (event.type === 'failed') {
    /**
     * A failed card is not a forfeited seat. The hold is left exactly as it was,
     * so they can try again inside the window.
     */
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: 'failed',
          failureReason: event.failureReason,
          failureCode: event.failureCode ?? null,
          failureReasonCode: event.failureReasonCode ?? null,
          failedAt: new Date(),
          method: event.method ?? null,
          providerRaw: event.raw,
        },
      }
    );
  }

  return res.status(200).json({ success: true, message: 'Handled' });
});

/**
 * Stores the Route transfer id for a captured payment, read straight from
 * Razorpay so it does not depend on the `transfer.processed` webhook being
 * enabled. Best effort: the seat is already confirmed, and a missing id only
 * means the payout screen falls back to the ledger.
 */
const recordTransfer = async (payment, providerPaymentId) => {
  if (payment.provider !== 'razorpay' || !payment.payoutAccountId || !providerPaymentId) return;
  try {
    const [transfer] = await gatewayFor('razorpay').paymentTransfers(providerPaymentId);
    if (transfer?.id) {
      await Payment.updateOne(
        { _id: payment._id },
        { $set: { payoutTransferId: transfer.id, payoutTransferStatus: transfer.status ?? null } }
      );
    }
  } catch (error) {
    logger.warn(`Could not read the transfer for ${providerPaymentId}: ${error.message}`);
  }
};

/**
 * Moves a refund past "Sent to your bank": processed, or failed.
 *
 * Found by the provider's refund id, stored when the refund was issued; a
 * Razorpay payment id is the fallback for a refund
 * issued before that id was recorded. Deduped like every other event.
 *
 * A failed refund is not retried here. The money is back in the platform's
 * balance and the attendee is told to contact support — a silent automatic
 * retry against a bank that just refused is how a refund loops.
 */
const applyRefundEvent = async (event) => {
  const payment = await Payment.findOne({
    $or: [
      ...(event.refundId ? [{ 'refund.providerRefundId': event.refundId }] : []),
      ...(event.paymentId ? [{ providerPaymentId: event.paymentId }] : []),
      ...(event.orderId ? [{ providerOrderId: event.orderId }] : []),
    ],
  });
  if (!payment) {
    logger.warn(`Refund webhook for unknown refund ${event.refundId}`);
    return;
  }

  const claim = await Payment.updateOne(
    { _id: payment._id, handledEventIds: { $ne: event.eventId } },
    { $addToSet: { handledEventIds: event.eventId } }
  );
  if (!claim.modifiedCount) return;

  const processed = event.type === 'refund_processed';
  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: processed
        ? { 'refund.status': 'processed', 'refund.processedAt': new Date() }
        : {
            'refund.status': 'failed',
            'refund.failedAt': new Date(),
            'refund.failureReason': event.failureReason ?? null,
          },
    }
  );

  if (!processed) {
    logger.error(`Refund ${payment.refund?.reference} failed at the provider — needs support follow-up`);
  }

  const hotspot = await Hotspot.findById(payment.hotspot).select('name');
  notify({
    userId: payment.userId,
    type: processed ? 'hotspot_refund_processed' : 'hotspot_refund_failed',
    subject: { kind: 'hotspot', id: String(payment.hotspot), preview: hotspot?.name },
    deepLink: `/hotspots/${payment.hotspot}/refund`,
  });
};

const REFUND_REASON_LABELS = {
  hotspot_cancelled: 'Hotspot cancelled by host',
  removed_by_host: 'Removed by the host',
  left_before_cutoff: 'You left before the refund cutoff',
  admin_refund: 'Refunded by the Chum team',
};

/** "UPI · aayushi@okhdfc" — never more of a card than its last four. */
const refundDestinationLabel = (payment) => {
  const p = payment.payer ?? {};
  if (p.vpa) return `UPI · ${p.vpa}`;
  if (p.cardLast4) return `${p.cardNetwork ?? 'Card'} •••• ${p.cardLast4}`;
  if (p.bank) return `Net banking · ${p.bank}`;
  if (p.wallet) return `Wallet · ${p.wallet}`;
  return payment.method ? payment.method.toUpperCase() : 'Original payment method';
};

/**
 * The Refund Status screen — one attendee's refund for one hotspot.
 *
 * The four rows are `stages`, each already resolved to done / now / pending /
 * failed, the same contract as the Request Status timeline. 404 when nothing
 * was ever refunded: the screen has nothing to say, and the app should not be
 * offering it.
 */
export const getMyRefund = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  const payment = await Payment.findOne({
    hotspot: req.params.id,
    userId: req.user.id,
    'refund.requestedAt': { $ne: null },
  }).sort({ 'refund.requestedAt': -1 });
  if (!payment) throw new ApiError(404, 'There is no refund for this hotspot');

  const hotspot = await Hotspot.findById(req.params.id).select('name startsAt');
  const r = payment.refund;
  const failed = r.status === 'failed';
  // Failed before it left (the provider refused the call) vs failed after it was
  // sent (the bank bounced it). Only one row reads "failed" either way.
  const failedToSend = failed && !r.sentAt;

  const stages = [
    { key: 'requested', label: 'Refund requested', at: r.requestedAt, state: 'done' },
    {
      key: 'approved',
      label: 'Approved automatically',
      at: r.approvedAt,
      state: r.approvedAt ? 'done' : 'now',
    },
    {
      key: 'sent',
      label: failedToSend ? 'Could not be sent to your bank' : 'Sent to your bank',
      at: failedToSend ? r.failedAt : r.sentAt,
      state: failedToSend
        ? 'failed'
        : r.status === 'processed' || (r.sentAt && r.status !== 'processing')
          ? 'done'
          : r.sentAt
            ? 'now'
            : 'pending',
    },
    {
      key: 'credited',
      label: failed && !failedToSend ? 'Refund failed' : 'Credited to your account',
      at: r.processedAt ?? (failed && !failedToSend ? r.failedAt : null),
      state: r.status === 'processed' ? 'done' : failed && !failedToSend ? 'failed' : 'pending',
      // "Expected by 16 Aug" under the last row while it is still on its way.
      expectedBy: r.status === 'processing' ? r.expectedBy : null,
    },
  ];

  res.status(200).json({
    success: true,
    data: {
      /** The ₹200 at the top — the price back; the processing fee is not refunded. */
      amount: toMajor(r.amountMinor),
      currency: payment.currency,
      /** processing · processed · failed → "Refund in progress" / "Refunded" / "Refund failed". */
      status: r.status,
      reason: r.reason,
      reasonLabel: REFUND_REASON_LABELS[r.reason] ?? null,
      reference: r.reference,
      expectedBy: r.expectedBy,
      /** The "Banks can take up to N working days" footnote. */
      expectedWorkingDays: env.hotspot.refundExpectedWorkingDays,
      failureReason: failed ? r.failureReason : null,
      /** Refunds go back where the money came from. */
      refundedTo: { method: payment.method ?? null, label: refundDestinationLabel(payment) },
      stages,
      hotspot: { id: String(req.params.id), name: hotspot?.name ?? null, startsAt: hotspot?.startsAt ?? null },
    },
  });
});

/**
 * A host refunding one attendee — the "remove and refund" the unapprove endpoint
 * deliberately refuses to do quietly.
 *
 * The cutoff is **not** applied. It exists to stop somebody dropping out too late
 * for their seat to be refilled, which is a rule about the attendee's choice; a
 * host deciding to remove somebody is not that. Requiring a host to wait for a
 * deadline before they can give money back would be perverse.
 *
 * The participant is removed as well as refunded. Refunding and leaving them on
 * the list would show a confirmed attendee who has paid nothing.
 */
export const refundAttendee = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id, {
    allowAdmin: true,
    role: req.user.role,
  });

  const participant = await Participant.findOne({
    hotspot: hotspot._id,
    userId: req.params.userId,
  });
  if (!participant) throw new ApiError(404, 'They are not on this hotspot');
  // A host is not on their own hotspot any more (see utils/seating.js), so this
  // only ever catches a legacy `role: 'host'` row left behind by the old flow.
  if (participant.userId === hotspot.hostUserId || participant.role === 'host') {
    throw new ApiError(409, 'The host has nothing to refund');
  }

  const result = await refundParticipant(hotspot, participant, {
    // No cutoff for a host's decision — but recorded as what it was, so the
    // attendee's Refund Status screen does not say the hotspot was cancelled.
    reason: 'hotspot_cancelled',
    recordAs: 'removed_by_host',
    actorId: req.user.id,
  });

  if (result.why === 'provider_error') {
    throw new ApiError(502, `The provider refused the refund: ${result.error}`);
  }
  if (result.why === 'payout_released') {
    throw new ApiError(
      409,
      'Your payout for this seat was already released to your bank, so it cannot be refunded through Chum — refund them directly',
      { reason: 'payout_released' }
    );
  }

  // The seat goes back whether or not money moved — a free attendee being removed
  // is a legitimate thing to do.
  await Participant.deleteOne({ _id: participant._id });
  await Hotspot.updateOne({ _id: hotspot._id }, [
    { $set: { joinedCount: { $max: [0, { $subtract: ['$joinedCount', 1] }] } } },
  ]);
  await fillFromWaitlist(hotspot._id);
  // Chat slice 8: refunded and removed — out of the hotspot's group.
  hotspotChanged(hotspot._id, 'refunded');

  res.status(200).json({
    success: true,
    message: result.refunded ? 'Refunded and removed' : 'Removed — there was nothing to refund',
    data: { refunded: Boolean(result.refunded), amount: result.amount ?? 0 },
  });
});

/**
 * Tries every failed refund on the hotspot again — `refundsFailed` on a
 * cancellation, or a refund the bank bounced. Host or admin. `userId` in the
 * body narrows it to one attendee.
 */
export const retryRefunds = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id, {
    allowAdmin: true,
    role: req.user.role,
  });

  const userId = req.body?.userId ? String(req.body.userId) : undefined;
  const summary = await retryFailedRefunds(hotspot, { userId, actorId: req.user.id });

  res.status(200).json({
    success: true,
    message: summary.retried
      ? `${summary.sent} of ${summary.retried} refund(s) sent again`
      : 'No failed refunds on this hotspot',
    data: summary,
  });
});

/**
 * Where the host's money is.
 *
 * Razorpay settles to the host on its own schedule, so this reports
 * rather than triggers. `POST /hotspots/{id}/payout/settle` stays as the manual
 * marker for hosts settling in cash, which is still a real case.
 */
export const getPayoutStatus = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id, {
    allowAdmin: true,
    role: req.user.role,
  });

  /**
   * `collected` counts everything ever captured, **including rows since
   * refunded** — a refund moves the row out of `captured`, and matching only on
   * that status made `net` come out negative once anything was returned.
   *
   * The two figures answer different questions: what came in, and what went back
   * out. `net` is the difference, and is what the host is actually owed.
   */
  const [collected, refunded] = await Promise.all([
    Payment.aggregate([
      { $match: { hotspot: hotspot._id, status: { $in: ['captured', 'refunded'] } } },
      { $group: { _id: null, total: { $sum: '$amountMinor' } } },
    ]),
    Payment.aggregate([
      { $match: { hotspot: hotspot._id, status: 'refunded' } },
      { $group: { _id: null, total: { $sum: '$refundedMinor' } } },
    ]),
  ]);

  const capturedMinor = collected[0]?.total ?? 0;
  const refundedMinor = refunded[0]?.total ?? 0;

  /**
   * The hold, from our own ledger: what was transferred to the host's linked
   * account and not reversed by a refund, and when Razorpay releases it. Rows
   * with no linked account are the platform's to settle by hand.
   */
  const [held] = await Payment.aggregate([
    { $match: { hotspot: hotspot._id, status: 'captured' } },
    {
      $group: {
        _id: null,
        transferredMinor: { $sum: { $cond: [{ $ifNull: ['$payoutAccountId', false] }, '$amountMinor', 0] } },
        untransferredMinor: { $sum: { $cond: [{ $ifNull: ['$payoutAccountId', false] }, 0, '$amountMinor'] } },
        releaseAt: { $max: '$payoutHoldUntil' },
        transferId: { $last: '$payoutTransferId' },
        reportHeld: { $sum: { $cond: [{ $eq: ['$reportHold.active', true] }, 1, 0] } },
      },
    },
  ]);
  /**
   * A report on this hotspot holds the payout with no date until the report is
   * closed (utils/reportHold.js): status held, releaseAt null, reason
   * under_review. `reason` is new and additive; it is null otherwise.
   */
  const underReview = Boolean(held?.reportHeld);
  const releaseAt = held?.transferredMinor && !underReview ? held.releaseAt : null;
  const hold = {
    status: underReview ? 'held' : !releaseAt ? 'not_applicable' : releaseAt > new Date() ? 'held' : 'released',
    // AD-7: 'paused' when the Chum team paused this host's payouts.
    reason: underReview ? ((await isHostPaused(hotspot.hostUserId)) ? 'paused' : 'under_review') : null,
    releaseAt,
    amount: toMajor(held?.transferredMinor),
    untransferred: toMajor(held?.untransferredMinor),
  };

  let provider = { status: 'not_applicable', settledAt: null };
  if (hotspot.hostPayoutAccountId) {
    try {
      const gateway = gatewayFor(providerForHost(hotspot.hostCountry));
      provider = await gateway.payoutStatus({
        hostAccountId: hotspot.hostPayoutAccountId,
        transferId: held?.transferId ?? null,
      });
    } catch (error) {
      // A provider outage should not take down the takings screen. The figures
      // above come from our own ledger and are correct regardless.
      logger.warn(`Payout status unavailable: ${error.message}`);
      provider = { status: 'unknown', settledAt: null };
    }
  }

  res.status(200).json({
    success: true,
    data: {
      currency: hotspot.pricing?.currency ?? 'INR',
      collected: capturedMinor / 100,
      refunded: refundedMinor / 100,
      net: (capturedMinor - refundedMinor) / 100,
      /** What this service records, which a host can settle by hand. */
      payoutStatus: hotspot.revenue?.payoutStatus ?? 'not_applicable',
      settledAt: hotspot.revenue?.payoutSettledAt ?? null,
      /** Held in the host's linked account until endsAt + PAYOUT_DELAY_HOURS, then released. */
      hold,
      /** What the provider says, when the host has an account with one. */
      provider,
    },
  });
});

/**
 * Completes a payment locally, the way the provider would have.
 *
 * Razorpay cannot reach a laptop, so on a dev machine the callback in
 * the middle of the flow never arrives: the sheet closes, the seat stays
 * `reserved`, and every screen after payment is unreachable. `tools/razorpayWebhook.mjs`
 * solves that for whoever has the repo and a terminal — which is not the person
 * building the payment screens if the API is running on somebody else's machine.
 * This is the same thing over HTTP, so it can be fired from Postman or the app
 * itself.
 *
 * **It does not shortcut the confirmation.** The body is signed with the real
 * webhook secret and posted to this service's own webhook route, so the real
 * signature check, the real event de-duplication and the real `confirmSeat` all
 * run. A second code path that set the seat directly would be a path production
 * never executes, and the bug it hid would surface for the first time on the day
 * a real provider called.
 *
 * 404 outside development, matching `POST /auth/dev/token` — the route does not
 * exist rather than existing and refusing, so a probe learns nothing.
 */
/**
 * The captured (or authorised) payment Razorpay holds for an order, if any.
 * Best effort: a failure here only means the development stand-in id is used.
 */
const paidOnOrder = async (orderId) => {
  try {
    const items = await gatewayFor('razorpay').orderPayments(orderId);
    const paid = items.find((item) => ['captured', 'authorized'].includes(item.status));
    return paid ? { id: paid.id, method: paid.method ?? null } : null;
  } catch (error) {
    logger.warn(`Could not read the payments on order ${orderId}: ${error.message}`);
    return null;
  }
};

export const devCompletePayment = asyncHandler(async (req, res) => {
  if (env.nodeEnv !== 'development') {
    throw new ApiError(404, `Cannot POST ${req.originalUrl}`);
  }

  const outcome = String(req.body?.outcome ?? 'captured');
  if (!['captured', 'failed'].includes(outcome)) {
    throw new ApiError(400, 'outcome must be "captured" or "failed"');
  }

  const payment = await Payment.findOne({
    hotspot: req.params.id,
    userId: req.user.id,
    status: 'created',
  }).sort({ createdAt: -1 });

  if (!payment) {
    throw new ApiError(
      409,
      'No open order to complete — call POST /hotspots/{id}/payment/intent first'
    );
  }

  if (payment.provider !== 'razorpay') {
    throw new ApiError(
      400,
      `Only razorpay callbacks can be simulated; this order is on ${payment.provider}`
    );
  }

  const secret = env.payments.razorpay.webhookSecret;
  if (!secret) {
    throw new ApiError(503, 'RAZORPAY_WEBHOOK_SECRET is not set — nothing to sign the callback with');
  }

  /**
   * The real payment id when the caller has one, a derived stand-in when not.
   *
   * Opening the actual Razorpay sheet against test keys works perfectly well on a
   * laptop — it is the browser talking to Razorpay, not to this service — so a
   * developer testing the sheet ends up holding a genuine `pay_...` that the
   * webhook was never able to deliver. Accepting it here is what keeps the ledger
   * reference, and therefore the receipt, matching what Razorpay's own dashboard
   * shows. Without it the row records a fabricated id and the two cannot be
   * reconciled by anybody looking at both.
   *
   * Derived from the order rather than the clock when absent, so repeated calls
   * name the same payment — a redelivery, which is what a provider actually
   * sends — instead of inventing a new one each time.
   */
  const supplied = String(req.body?.providerPaymentId ?? '').trim();
  if (supplied && !/^pay_[A-Za-z0-9]{4,}$/.test(supplied)) {
    throw new ApiError(400, 'providerPaymentId must look like a Razorpay id — pay_XXXXXXXXXXXX');
  }

  /**
   * No id from the app: ask Razorpay what was actually paid on this order.
   *
   * The debug app called this with an empty body right after a real test-mode
   * checkout, so the ledger recorded an invented `pay_LOCAL…` paid by "upi" —
   * and every refund of it failed at Razorpay with a 404. The order is real (the
   * intent created it there), so its payments can be read back. Only when the
   * order has none — a scripted run that never opened the sheet — is a
   * stand-in minted.
   *
   * Also asked when the app sends the id but not the rail — the Flutter SDK's
   * success callback carries no method, and defaulting to "upi" printed
   * "UPI" on the pass for a Netbanking payment. The method is taken only from
   * the payment the app named.
   */
  const lookup =
    outcome === 'captured' && (!supplied || !req.body?.method)
      ? await paidOnOrder(payment.providerOrderId)
      : null;
  const found = lookup && (!supplied || lookup.id === supplied) ? lookup : null;

  const providerPaymentId =
    supplied ||
    found?.id ||
    `pay_LOCAL${crypto
      .createHash('sha1')
      .update(payment.providerOrderId)
      .digest('hex')
      .slice(0, 12)
      .toUpperCase()}`;

  const body = JSON.stringify({
    event: outcome === 'failed' ? 'payment.failed' : 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: providerPaymentId,
          order_id: payment.providerOrderId,
          method: String(req.body?.method ?? found?.method ?? 'upi'),
          status: outcome,
          ...(outcome === 'failed'
            ? { error_description: 'Simulated failure from the development endpoint' }
            : {}),
        },
      },
    },
  });

  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const url = `http://127.0.0.1:${env.port}${env.apiPrefix}/webhooks/payments/razorpay`;

  const delivered = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signature },
    body,
  });

  const webhook = await delivered.json().catch(() => ({}));
  const participant = await Participant.findOne({ hotspot: req.params.id, userId: req.user.id });

  res.status(200).json({
    success: true,
    message: 'Development callback delivered. This route does not exist outside development.',
    data: {
      outcome,
      orderId: payment.providerOrderId,
      providerPaymentId,
      webhook: { status: delivered.status, message: webhook.message ?? null },
      // What the app would see on its next poll, so a single call is enough to
      // check the screen it is driving.
      participantStatus: participant?.status ?? null,
      paymentStatus: participant?.payment?.status ?? null,
      passReady: participant?.status === 'going',
    },
  });
});
