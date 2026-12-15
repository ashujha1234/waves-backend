import mongoose from 'mongoose';

import { PAYMENT_METHODS } from './participant.model.js';

export const PAYMENT_PROVIDERS = ['razorpay'];

/**
 * `created` — an order exists at the provider, nobody has paid.
 * `captured` — money taken. This is the only state that confirms a seat.
 * `failed`   — the attempt did not go through. The hold survives; they can retry.
 * `refunded` — money returned, in full or in part.
 */
export const PAYMENT_RECORD_STATUSES = ['created', 'captured', 'failed', 'refunded'];

/**
 * The money ledger, kept apart from the participant row.
 *
 * `Participant.payment` answers "does this person owe anything", which is what
 * the attendee screen renders. This collection answers "what happened, when, and
 * what did the provider say" — the question asked during a dispute, a
 * reconciliation, or an argument about whether a refund was actually issued.
 * Folding the second into the first would mean overwriting the history every
 * time the state changed.
 *
 * Amounts are stored in the **minor unit** — paise, cents — because that is what
 * every provider works in and because floating-point rupees lose money in
 * arithmetic. `amountMinor: 12500` is ₹125.00.
 */
const paymentSchema = new mongoose.Schema(
  {
    hotspot: { type: mongoose.Schema.Types.ObjectId, ref: 'Hotspot', required: true, index: true },
    participant: { type: mongoose.Schema.Types.ObjectId, ref: 'Participant', required: true },
    userId: { type: String, required: true, index: true },

    provider: { type: String, enum: PAYMENT_PROVIDERS, required: true },

    /**
     * The provider's order id, and the join key the webhook arrives with.
     *
     * Unique, so a retry that somehow created a second order for the same id
     * cannot produce two ledger rows.
     */
    providerOrderId: { type: String, required: true, unique: true },
    providerPaymentId: { type: String, default: null },

    status: { type: String, enum: PAYMENT_RECORD_STATUSES, default: 'created', index: true },

    /**
     * The rail the money came down — `upi`, `card`, `netbanking`.
     *
     * Only known once the payment is captured, so null on a `created` row rather
     * than guessed from what the sheet offered. Read off the provider event rather
     * than dug out of `providerRaw` at render time: one normalisation at the edge
     * beats every reader knowing the provider's shape.
     */
    method: { type: String, enum: [...PAYMENT_METHODS, null], default: null },

    /**
     * The **host's price**, and deliberately not what the card was charged.
     *
     * The attendee pays this plus a processing fee — ₹200 becomes ₹204 — but
     * every figure the host is shown is built from this field: `collected`, the
     * payout total, the revenue on the insights screen. Widening it to the
     * charged amount would inflate all of them by the fee, which is money the
     * host never sees.
     *
     * `chargedMinor` below is what actually goes to the provider.
     */
    amountMinor: { type: Number, required: true, min: 0 },

    /**
     * The processing fee, charged on top and not returned on a refund.
     *
     * Stored per row rather than recomputed from the current percentage, because
     * a rate change must not retroactively alter what a settled payment says it
     * collected. Zero on a deployment that absorbs the fee, which makes
     * `chargedMinor` and `amountMinor` identical and every fee line vanish.
     */
    processingFeeMinor: { type: Number, default: 0, min: 0 },

    currency: { type: String, required: true, default: 'INR' },
    refundedMinor: { type: Number, default: 0, min: 0 },

    /**
     * Every provider event id this row has already acted on.
     *
     * Gateways retry webhooks and send duplicates as a matter of routine. Without
     * this, one payment seats one person twice and refunds them once. Checked and
     * appended in the same atomic update that applies the event, so two
     * deliveries racing each other cannot both pass the check.
     */
    handledEventIds: { type: [String], default: [], index: true },

    /** The provider's own payload, kept verbatim for disputes. */
    providerRaw: { type: mongoose.Schema.Types.Mixed, default: null },

    capturedAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },

    /**
     * Why the last attempt failed — the Payment Failed screen.
     *
     * `failureReason` is the provider's sentence ("Payment was unsuccessful as
     * the request timed out"); `failureCode` / `failureReasonCode` are its
     * machine codes (Razorpay `error_code` / `error_reason`), which is what the
     * app maps to its own copy. A failed
     * attempt does not end the row: the next attempt on the same order
     * overwrites these, and a capture leaves them as history.
     */
    failureReason: { type: String, default: null },
    failureCode: { type: String, default: null },
    failureReasonCode: { type: String, default: null },
    failedAt: { type: Date, default: null },

    /**
     * What the money came from, as the provider reported it — the "Refunded to
     * UPI · aayushi@okhdfc" row. Only the parts safe to show back to the payer:
     * a VPA, the last four of a card, a bank or wallet name. Never a full number.
     */
    payer: {
      vpa: { type: String, default: null },
      cardLast4: { type: String, default: null },
      cardNetwork: { type: String, default: null },
      bank: { type: String, default: null },
      wallet: { type: String, default: null },
    },

    /**
     * Where the host's share went, and when it is released.
     *
     * The host is paid through their own linked account, but the transfer is
     * **held there** until `payoutHoldUntil` (the hotspot's `endsAt` plus
     * `PAYOUT_DELAY_HOURS`) — Razorpay Route `on_hold_until`. Stored so a refund
     * knows to reverse the transfer, and so the release time a host is shown is
     * the one actually written onto the transfer. Null when the host has no
     * linked account yet: the money then sits with the platform.
     */
    payoutAccountId: { type: String, default: null },
    payoutHoldUntil: { type: Date, default: null },
    /** Razorpay's `trf_...` for this payment's host share, read at capture or from `transfer.*`. */
    payoutTransferId: { type: String, default: null },
    payoutTransferStatus: { type: String, default: null },

    /**
     * Report hold (console only, never in app responses). While any report on
     * the hotspot is open or in review, the host's share is held at Razorpay
     * with no release date. When the last report closes, the original release
     * (`payoutHoldUntil`) comes back, or the money is released at once if that
     * time has already passed. See utils/reportHold.js.
     *
     *   active - we are holding (or trying to hold) this payment for a report.
     *   state  - held (Razorpay confirmed) | pending (not confirmed yet, the
     *            timer retries) | releasing (release not confirmed, retried).
     */
    reportHold: {
      active: { type: Boolean, default: false },
      since: { type: Date, default: null },
      state: { type: String, enum: ['held', 'pending', 'releasing', null], default: null },
      error: { type: String, default: null },
      attempts: { type: Number, default: 0 },
      releasedAt: { type: Date, default: null },
    },

    /** AD-6: a console admin released the host's share early (Payments page). */
    adminRelease: {
      at: { type: Date, default: null },
      by: { type: String, default: null },
      note: { type: String, default: null },
    },

    /**
     * The refund, stage by stage — the Refund Status screen.
     *
     * One per payment, because refunds are all-or-nothing (see utils/refunds.js).
     *
     *   requestedAt  — something asked for it: a cancellation, the host
     *                  removing somebody, or the attendee leaving in time.
     *   approvedAt   — the policy said yes. Automatic today, so the same moment.
     *   sentAt       — the provider accepted the refund and it is on its way.
     *   processedAt  — the provider reports it done (`refund.processed`).
     *   failedAt     — the provider gave up (`refund.failed`); support follows up.
     *
     * `expectedBy` is sentAt plus `REFUND_EXPECTED_WORKING_DAYS` working days —
     * an estimate for "Expected by 16 Aug", never a promise the bank made.
     */
    refund: {
      reference: { type: String, default: null },
      providerRefundId: { type: String, default: null, index: true },
      reason: {
        type: String,
        enum: ['hotspot_cancelled', 'removed_by_host', 'left_before_cutoff', 'admin_refund', null],
        default: null,
      },
      status: { type: String, enum: ['processing', 'processed', 'failed', null], default: null },
      amountMinor: { type: Number, default: 0, min: 0 },
      requestedAt: { type: Date, default: null },
      approvedAt: { type: Date, default: null },
      sentAt: { type: Date, default: null },
      processedAt: { type: Date, default: null },
      failedAt: { type: Date, default: null },
      failureReason: { type: String, default: null },
      expectedBy: { type: Date, default: null },
      /** How many times the timer has retried a failed refund — see `sweepFailedRefunds`. */
      autoRetries: { type: Number, default: 0, min: 0 },
    },
  },
  { timestamps: true, toJSON: { transform: (doc, ret) => { ret.id = ret._id; delete ret._id; delete ret.__v; delete ret.reportHold; delete ret.adminRelease; return ret; } } }
);

/**
 * What the provider is actually asked for.
 *
 * A virtual rather than a stored field, because it is the sum of two stored ones
 * and a stored copy is a third number that can disagree with them. Every gateway
 * reads this when creating an order; nothing reads it for a host-facing figure.
 */
paymentSchema.virtual('chargedMinor').get(function chargedMinor() {
  return (this.amountMinor ?? 0) + (this.processingFeeMinor ?? 0);
});

// "Does this person have a live order for this hotspot?" — asked before minting
// a second one.
paymentSchema.index({ hotspot: 1, userId: 1, status: 1 });
paymentSchema.index({ 'reportHold.active': 1 }, { partialFilterExpression: { 'reportHold.active': true } });
// "CHM-RF-8821" is quoted to support; it must find exactly one row.
paymentSchema.index({ 'refund.reference': 1 }, { unique: true, partialFilterExpression: { 'refund.reference': { $type: 'string' } } });

export const Payment = mongoose.model('Payment', paymentSchema);
