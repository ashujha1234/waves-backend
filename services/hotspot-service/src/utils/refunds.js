import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { gatewayFor } from '../services/gateways/index.js';
import { notify } from '../services/notification.client.js';
import { refundBreakdown } from './fees.js';
import { logger } from './logger.js';

/**
 * Giving money back.
 *
 * Three decisions are baked in here, and they are product decisions rather than
 * technical ones. They are written down because the alternative is that they get
 * rediscovered from the code six months from now:
 *
 *   1. **The processing fee is not returned.** It was charged on top, named on
 *      screen before the attendee agreed to it — "₹200 + ₹4 fee = ₹204" — and
 *      the gateway keeps its cut whether or not the hotspot happens. So the
 *      refund is the host's price back in full, and the cancellation screen says
 *      so in as many words: "Processing fee (non-refundable) −₹4".
 *
 *      This reverses an earlier decision to absorb it. Absorbing it meant the
 *      platform paid a real cost for an event it did not cancel, on a screen
 *      that never mentioned a fee at all — invisible either way to the attendee,
 *      and unbounded for the platform. Showing the fee once, at the point of
 *      payment, is the version that survives being read aloud. Set
 *      `PAYMENT_PROCESSING_FEE_PERCENT=0` to go back to absorbing it, and every
 *      fee line disappears from every screen on its own.
 *   2. **The platform's own fee is waived.** Keeping a cut of a hotspot that did
 *      not happen is not defensible. Unlike the processing fee this one is the
 *      platform's margin, not a cost it has already paid out.
 *   3. **All or nothing.** Full refund before the cutoff, none after. Partial
 *      refunds need a rule for what fraction and why, and no such rule exists
 *      yet. The withheld processing fee is not a partial refund: it is a
 *      separate charge that was never part of the price.
 *
 * Change any of these and change this comment with it.
 */

/**
 * Whether this person can still get their money back, and how much.
 *
 * Reads the cutoff **frozen on the participant** at payment time, never the
 * current setting. A host who changes the policy on Friday must not rewrite the
 * terms somebody accepted on Monday.
 */
export const refundQuote = (hotspot, participant, { reason } = {}) => {
  const hours = participant.payment?.refundCutoffHours ?? env.hotspot.refundCutoffHours;
  const amount = participant.payment?.amount ?? 0;

  /**
   * The fee lines the cancellation screen prints, on every quote.
   *
   * `amount` is the host's price and is also the refund — the fee was charged on
   * top and is not coming back — so these three fields are not arithmetic the
   * caller could skip. Without `paidTotal` a screen reporting "you paid ₹200"
   * understates what actually left the account by exactly the fee.
   */
  const fees = refundBreakdown(amount, participant.payment?.currency ?? 'INR');

  /**
   * A cancellation is not a late withdrawal.
   *
   * The cutoff exists to stop somebody dropping out too late for the seat to be
   * refilled — a reason that only applies when *they* chose to leave. When the
   * host cancels, or the hotspot is called off, nobody gets what they paid for
   * and the clock is irrelevant.
   */
  if (reason === 'hotspot_cancelled') {
    return {
      eligible: amount > 0,
      amount,
      paidAmount: amount,
      paidTotal: fees.paidTotal,
      processingFee: fees.processingFee,
      processingFeePercent: fees.processingFeePercent,
      cutoffHours: hours,
      cutoffAt: null,
      reason,
    };
  }

  const cutoffAt = hotspot.startsAt
    ? new Date(hotspot.startsAt.getTime() - hours * 3600_000)
    : null;
  const eligible = amount > 0 && (!cutoffAt || Date.now() < cutoffAt.getTime());

  return {
    eligible,
    amount: eligible ? amount : 0,
    /**
     * What they actually paid, kept separate from what they are getting back.
     *
     * `amount` is zeroed when the cutoff has passed, so it cannot also be used to
     * answer "did this person pay anything" — reading it that way told somebody
     * who missed the deadline that they had never paid.
     */
    paidAmount: amount,
    paidTotal: fees.paidTotal,
    processingFee: fees.processingFee,
    processingFeePercent: fees.processingFeePercent,
    cutoffHours: hours,
    cutoffAt,
    reason,
  };
};

/**
 * Refunds one participant, if there is anything to refund.
 *
 * Returns `{ refunded: false, why }` rather than throwing when there is nothing
 * to do — every caller here is in the middle of something else (a cancellation,
 * somebody leaving) and a free participant with no payment is the ordinary case,
 * not an error.
 *
 * **Idempotent.** The ledger row is claimed by moving it out of `captured` in the
 * same update that selects it, so two concurrent refunds cannot both call the
 * provider.
 */
export const refundParticipant = async (hotspot, participant, { reason, recordAs, actorId } = {}) => {
  const quote = refundQuote(hotspot, participant, { reason });

  if (!quote.eligible) {
    // Read `paidAmount`, not `amount` — the latter is already zeroed for anyone
    // past the cutoff, and would report "you never paid" to somebody who did.
    return { refunded: false, why: quote.paidAmount ? 'past_cutoff' : 'nothing_paid', quote };
  }

  /**
   * The Refund Status screen's first two rows are written in the same update
   * that claims the row: "Refund requested" and "Approved automatically" are
   * the same moment today, because the policy decides, not a person.
   */
  const now = new Date();

  /**
   * After the hold is released the host's share has left their linked account
   * for their bank, and `reverse_all` has nothing to pull back — Razorpay
   * refuses the refund, or takes it from the platform's balance. Refused here,
   * before anything is claimed, so the ledger is untouched and the caller can
   * say why. Only possible for a host refund after the hotspot ended; every
   * attendee-initiated refund closes at the cutoff, long before the release.
   */
  const released = await Payment.exists({
    participant: participant._id,
    status: 'captured',
    payoutAccountId: { $ne: null },
    payoutHoldUntil: { $lte: now },
    // Held for a report: still in the linked account, so it can be reversed.
    'reportHold.active': { $ne: true },
  });
  if (released) return { refunded: false, why: 'payout_released', quote };

  const payment = await Payment.findOneAndUpdate(
    { participant: participant._id, status: 'captured' },
    {
      $set: {
        status: 'refunded',
        refundedAt: now,
        'refund.reason': recordAs ?? REFUND_REASONS[reason] ?? reason ?? null,
        'refund.amountMinor': Math.round(quote.amount * 100),
        'refund.requestedAt': now,
        'refund.approvedAt': now,
        'refund.sentAt': null,
        'refund.status': null,
        'refund.failedAt': null,
        'refund.failureReason': null,
      },
    },
    { new: true }
  );

  // Nothing captured — they were on a free hotspot, still holding, or already
  // refunded. All three mean "no money to return".
  if (!payment) return { refunded: false, why: 'nothing_captured', quote };

  const amountMinor = Math.round(quote.amount * 100);

  // Kept across a retry, so the number an attendee quoted to support still works.
  const reference = payment.refund?.reference ?? (await newRefundReference());

  try {
    const gateway = gatewayFor(payment.provider);
    const result = await gateway.refund({ payment, amountMinor, reference });

    const sentAt = new Date();
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          refundedMinor: result.amountMinor ?? amountMinor,
          'refund.reference': reference,
          'refund.providerRefundId': result.refundId ?? null,
          'refund.status': 'processing',
          'refund.sentAt': sentAt,
          'refund.expectedBy': addWorkingDays(sentAt, env.hotspot.refundExpectedWorkingDays),
        },
      }
    );
  } catch (error) {
    /**
     * Put the ledger back so a retry is possible.
     *
     * Leaving it `refunded` after a failed provider call would mean the money is
     * still with the provider and nothing here says so — the worst of both.
     */
    // The error goes on the refund, not on `failureReason` — that field is the
    // Payment Failed screen's, and a refund error there would tell the payer
    // their *payment* failed.
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          status: 'captured',
          refundedAt: null,
          'refund.reference': reference,
          'refund.status': 'failed',
          'refund.failedAt': new Date(),
          'refund.failureReason': error.message,
        },
      }
    );
    logger.error(`Refund failed for participant ${participant._id}: ${error.message}`);
    return { refunded: false, why: 'provider_error', error: error.message, quote };
  }

  await Participant.updateOne(
    { _id: participant._id },
    {
      $set: {
        'payment.status': 'refunded',
        'payment.refundedAt': new Date(),
        'payment.refundedBy': actorId ?? null,
      },
    }
  );

  // The host's takings shrink by what went back. Clamped, because a figure that
  // has already drifted should not be driven negative by a correction.
  await Hotspot.updateOne({ _id: hotspot._id }, [
    { $set: { 'revenue.collected': { $max: [0, { $subtract: ['$revenue.collected', quote.amount] }] } } },
  ]);

  notify({
    userId: participant.userId,
    type: 'hotspot_refunded',
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}/refund`,
  });

  return { refunded: true, amount: quote.amount, currency: payment.currency, quote };
};

/**
 * Gives back a capture that never became a seat.
 *
 * The provider took the money, but by the time the webhook arrived there was no
 * held seat to confirm: the hotspot was cancelled while the sheet was open, or
 * the hold lapsed. Nobody got anything, so the whole charge goes back, fee
 * included — the fee rule in the header is about refunds of seats somebody
 * held, and this person never held one.
 *
 * Works off the ledger row alone; there is no confirmed participant to read
 * terms from. Claimed `captured` → `refunded` in one update, like
 * `refundParticipant`, and put back on a provider error so a retry can find it.
 */
export const refundUnseatedCapture = async (payment, { hotspot, reason = null } = {}) => {
  const now = new Date();
  const amountMinor = (payment.amountMinor ?? 0) + (payment.processingFeeMinor ?? 0);

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, status: 'captured' },
    {
      $set: {
        status: 'refunded',
        refundedAt: now,
        'refund.reason': reason,
        'refund.amountMinor': amountMinor,
        'refund.requestedAt': now,
        'refund.approvedAt': now,
        'refund.status': null,
        'refund.failedAt': null,
        'refund.failureReason': null,
      },
    },
    { new: true }
  );
  if (!claimed) return { refunded: false, why: 'nothing_captured' };

  const reference = claimed.refund?.reference ?? (await newRefundReference());

  try {
    const result = await gatewayFor(claimed.provider).refund({ payment: claimed, amountMinor, reference });
    const sentAt = new Date();
    await Payment.updateOne(
      { _id: claimed._id },
      {
        $set: {
          refundedMinor: result.amountMinor ?? amountMinor,
          'refund.reference': reference,
          'refund.providerRefundId': result.refundId ?? null,
          'refund.status': 'processing',
          'refund.sentAt': sentAt,
          'refund.expectedBy': addWorkingDays(sentAt, env.hotspot.refundExpectedWorkingDays),
        },
      }
    );
  } catch (error) {
    await Payment.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: 'captured',
          refundedAt: null,
          'refund.reference': reference,
          'refund.status': 'failed',
          'refund.failedAt': new Date(),
          'refund.failureReason': error.message,
        },
      }
    );
    logger.error(`Refund of unseated capture ${claimed._id} failed: ${error.message}`);
    return { refunded: false, why: 'provider_error', error: error.message };
  }

  await Participant.updateOne(
    { _id: claimed.participant, 'payment.status': { $ne: 'paid' } },
    { $set: { 'payment.status': 'refunded', 'payment.refundedAt': new Date() } }
  );

  notify({
    userId: claimed.userId,
    type: 'hotspot_refunded',
    subject: { kind: 'hotspot', id: String(claimed.hotspot), preview: hotspot?.name },
    deepLink: `/hotspots/${claimed.hotspot}/refund`,
  });

  return { refunded: true, amount: amountMinor / 100, currency: claimed.currency };
};

/**
 * Sends a bounced refund again — the bank refused it after it left
 * (`refund.failed` webhook), so the money is back in the platform's Razorpay
 * balance. The attendee is already marked refunded and the host's takings
 * already reduced; only the provider call is repeated. Claimed by clearing the
 * failed status in the same update that selects the row, so two retries
 * cannot both send.
 */
const resendBouncedRefund = async (payment) => {
  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, status: 'refunded', 'refund.status': 'failed' },
    { $set: { 'refund.status': null, 'refund.failureReason': null } },
    { new: true }
  );
  if (!claimed) return { sent: false, error: 'Already being retried' };

  const amountMinor = claimed.refund.amountMinor || claimed.refundedMinor;
  try {
    const result = await gatewayFor(claimed.provider).refund({
      payment: claimed,
      amountMinor,
      reference: claimed.refund.reference,
    });
    const sentAt = new Date();
    await Payment.updateOne(
      { _id: claimed._id },
      {
        $set: {
          'refund.providerRefundId': result.refundId ?? null,
          'refund.status': 'processing',
          'refund.sentAt': sentAt,
          'refund.failedAt': null,
          'refund.processedAt': null,
          'refund.expectedBy': addWorkingDays(sentAt, env.hotspot.refundExpectedWorkingDays),
        },
      }
    );
    return { sent: true };
  } catch (error) {
    await Payment.updateOne(
      { _id: claimed._id },
      { $set: { 'refund.status': 'failed', 'refund.failedAt': new Date(), 'refund.failureReason': error.message } }
    );
    return { sent: false, error: error.message };
  }
};

/**
 * Tries every failed refund on a hotspot again — the host's (or support's) way
 * to clear a non-zero `refundsFailed`.
 *
 * Two kinds of failure, told apart by whether the refund ever left:
 *
 *   - **Refused by the provider** (`refund.sentAt` null): the ledger was put back
 *     to `captured` and the attendee still reads as paid. Re-run through
 *     `refundParticipant`, with the cutoff waived — the refund was already
 *     approved once — and the original reason kept for the Refund Status screen.
 *   - **Bounced by the bank** (`refund.sentAt` set): see `resendBouncedRefund`.
 *
 * Sequential for the same reason as `refundAllForHotspot`.
 */
export const retryFailedRefunds = async (hotspot, { userId, actorId, paymentIds } = {}) => {
  const failed = await Payment.find({
    hotspot: hotspot._id,
    'refund.status': 'failed',
    ...(userId ? { userId } : {}),
    ...(paymentIds ? { _id: { $in: paymentIds } } : {}),
  });

  const results = [];
  for (const payment of failed) {
    let outcome;
    if (payment.status === 'refunded') {
      // eslint-disable-next-line no-await-in-loop
      outcome = await resendBouncedRefund(payment);
    } else {
      // eslint-disable-next-line no-await-in-loop
      const participant = await Participant.findById(payment.participant);
      if (participant && participant.payment?.status !== 'paid') {
        // A capture that never became a seat (see `refundUnseatedCapture`) —
        // nothing on the participant describes it, so it is retried off the ledger.
        // eslint-disable-next-line no-await-in-loop
        const result = await refundUnseatedCapture(payment, { hotspot, reason: payment.refund?.reason ?? null });
        outcome = result.refunded ? { sent: true } : { sent: false, error: result.error ?? result.why };
      } else if (!participant) {
        outcome = { sent: false, error: 'They are no longer on this hotspot — settle with support' };
      } else {
        // eslint-disable-next-line no-await-in-loop
        const result = await refundParticipant(hotspot, participant, {
          reason: 'hotspot_cancelled',
          recordAs: payment.refund?.reason ?? undefined,
          actorId,
        });
        outcome = result.refunded
          ? { sent: true }
          : {
              sent: false,
              error:
                result.why === 'payout_released'
                  ? 'The payout was already released to the host — the host refunds this attendee directly'
                  : (result.error ?? result.why),
            };
      }
    }
    results.push({ userId: payment.userId, reference: payment.refund?.reference ?? null, ...outcome, error: outcome.error ?? null });
  }

  // The cancelled card's "N refunds failed" follows what is still outstanding,
  // whether the host or the timer did the retry.
  if (results.some((r) => r.sent) && hotspot.status === 'cancelled') {
    const outstanding = await Payment.countDocuments({ hotspot: hotspot._id, 'refund.status': 'failed' });
    await Hotspot.updateOne({ _id: hotspot._id }, { $set: { 'cancellation.refundsFailed': outstanding } });
  }

  return {
    retried: results.length,
    sent: results.filter((r) => r.sent).length,
    failed: results.filter((r) => !r.sent).length,
    results,
  };
};

/**
 * One pass over every refund that is still failed, across all hotspots.
 *
 * Without it a refused refund waited for the host to find and tap "Retry
 * refunds" — and a guest who left with a refused refund has no host action
 * behind them at all. Each payment is tried at most `maxAttempts` times by the
 * timer, and not until `minAgeMs` after its last failure, so a refund the
 * provider will never accept is not hammered forever; past the cap it waits
 * for the host's retry or support.
 */
export const sweepFailedRefunds = async ({ maxAttempts, minAgeMs }) => {
  const due = await Payment.find({
    'refund.status': 'failed',
    'refund.failedAt': { $lte: new Date(Date.now() - minAgeMs) },
    'refund.autoRetries': { $not: { $gte: maxAttempts } },
  })
    .select('_id hotspot')
    .limit(200)
    .lean();

  if (!due.length) return { retried: 0, sent: 0, failed: 0 };

  // Counted before the attempt, so a crash mid-retry still uses one up.
  await Payment.updateMany({ _id: { $in: due.map((p) => p._id) } }, { $inc: { 'refund.autoRetries': 1 } });

  const byHotspot = new Map();
  for (const p of due) {
    const key = String(p.hotspot);
    byHotspot.set(key, [...(byHotspot.get(key) ?? []), p._id]);
  }

  const totals = { retried: 0, sent: 0, failed: 0 };
  for (const [hotspotId, paymentIds] of byHotspot) {
    // eslint-disable-next-line no-await-in-loop
    const hotspot = await Hotspot.findById(hotspotId);
    if (!hotspot) continue;
    // eslint-disable-next-line no-await-in-loop
    const result = await retryFailedRefunds(hotspot, { paymentIds });
    totals.retried += result.retried;
    totals.sent += result.sent;
    totals.failed += result.failed;
  }
  return totals;
};

/** Starts the refund retry timer. Returns a stop function, like `startHoldSweeper`. */
export const startRefundRetrier = ({ intervalSeconds, maxAttempts, minAgeMinutes }) => {
  if (!intervalSeconds) {
    logger.info('Refund retrier disabled (REFUND_RETRY_INTERVAL_SECONDS=0)');
    return () => {};
  }

  const tick = async () => {
    try {
      const { retried, sent, failed } = await sweepFailedRefunds({ maxAttempts, minAgeMs: minAgeMinutes * 60_000 });
      if (retried) logger.info(`Refunds retried: ${sent} sent, ${failed} still failing (of ${retried})`);
    } catch (error) {
      logger.warn('Refund retry sweep failed:', error.message);
    }
  };

  const handle = setInterval(tick, intervalSeconds * 1000);
  handle.unref?.();
  logger.info(`Refund retrier running every ${intervalSeconds}s`);
  return () => clearInterval(handle);
};

/** The quote reasons, as the Refund Status screen names them. */
const REFUND_REASONS = {
  hotspot_cancelled: 'hotspot_cancelled',
  left: 'left_before_cutoff',
};

/**
 * "CHM-RF-8821" — what an attendee reads out to support.
 *
 * Six characters from an alphabet without 0/O or 1/I, so it survives being
 * read over the phone. Checked against the ledger rather than trusted to be
 * unique; the unique index on `refund.reference` is the backstop.
 */
const REFERENCE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const newRefundReference = async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const bytes = crypto.randomBytes(6);
    const code = Array.from(bytes, (b) => REFERENCE_ALPHABET[b % REFERENCE_ALPHABET.length]).join('');
    const reference = `CHM-RF-${code}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await Payment.exists({ 'refund.reference': reference }))) return reference;
  }
  throw new Error('Could not mint a unique refund reference');
};

/** Mon–Fri only. Bank holidays are not modelled — it is an estimate. */
const addWorkingDays = (from, days) => {
  const date = new Date(from);
  let left = days;
  while (left > 0) {
    date.setDate(date.getDate() + 1);
    const day = date.getDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return date;
};

/**
 * Refunds everybody who paid for a hotspot, for a cancellation.
 *
 * Sequential rather than parallel. Each call reaches a payment provider, and
 * firing thirty at once at Razorpay is how a cancellation turns into a rate-limit
 * error halfway through — leaving half the attendees refunded and no record of
 * which half.
 *
 * A failure on one person does not stop the rest: the ledger row is put back so
 * it can be retried, and the summary says how many are outstanding.
 */
export const refundAllForHotspot = async (hotspot, { actorId } = {}) => {
  const paid = await Participant.find({
    hotspot: hotspot._id,
    'payment.status': 'paid',
  });

  const results = { refunded: 0, failed: 0, amount: 0 };

  for (const participant of paid) {
    // eslint-disable-next-line no-await-in-loop
    const result = await refundParticipant(hotspot, participant, {
      reason: 'hotspot_cancelled',
      actorId,
    });

    if (result.refunded) {
      results.refunded += 1;
      results.amount += result.amount;
    } else if (result.why === 'provider_error') {
      results.failed += 1;
    }
  }

  if (results.failed) {
    logger.warn(
      `${results.failed} refund(s) failed on hotspot ${hotspot._id} — they stay captured and can be retried`
    );
  }

  return results;
};
