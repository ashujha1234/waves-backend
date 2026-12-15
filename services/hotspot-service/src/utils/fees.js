import { env } from '../config/env.js';

/**
 * The payment processing fee, and who ends up carrying it.
 *
 * The design puts this on two screens and they have to agree. Request Status
 * prints "Includes a 2% payment processing fee · ₹200 + ₹4 fee = ₹204" above a
 * button reading "Pay ₹204 Now"; the cancellation screen prints "Amount paid
 * ₹200 · Processing fee (non-refundable) −₹4 · Your refund ₹196". Two different
 * numbers derived from one rate, so the rate lives here and both screens read
 * the same helper rather than each doing its own arithmetic.
 *
 * **The attendee carries it, and it does not come back.** That is a product
 * decision, not a rounding detail: the gateway keeps its cut whether or not the
 * hotspot happens, so a "full" refund means the platform pays the fee for an
 * event it did not cancel. Charging it once, visibly, at the moment of payment
 * is the honest version — the attendee sees ₹204 before they agree to anything,
 * and the cancellation screen names the ₹4 rather than quietly returning less
 * than was paid.
 *
 * Set `PAYMENT_PROCESSING_FEE_PERCENT=0` and every screen collapses back to a
 * single figure with no fee lines, which is what a free-of-fee deployment wants.
 */

/**
 * Rounded to whole currency units, not minor units.
 *
 * The fee is printed as "₹4", so a fee of ₹4.32 shown as ₹4 and charged as ₹4.32
 * would make the breakdown on screen fail to add up — ₹200 + ₹4 ≠ ₹204.32. The
 * displayed figure is the charged figure.
 */
export const processingFee = (amount, percent = env.payments.processingFeePercent) => {
  if (!amount || amount <= 0 || !percent) return 0;
  return Math.round((amount * percent) / 100);
};

/**
 * What somebody actually pays, itemised the way the screen draws it.
 *
 * `total` is the charge. `base` is the host's price and is what the host is
 * owed — the fee never reaches their takings, which is why `revenue.collected`
 * is moved by `base` and not by `total`.
 */
export const feeBreakdown = (amount, currency = 'INR') => {
  const base = Math.max(0, amount ?? 0);
  const fee = processingFee(base);

  return {
    base,
    processingFee: fee,
    total: base + fee,
    processingFeePercent: env.payments.processingFeePercent,
    currency,
  };
};

/**
 * What comes back when a hotspot is called off.
 *
 * Separate from `feeBreakdown` because it is a different question with a
 * different shape — one starts from a price and adds, the other starts from a
 * charge and subtracts — and folding them into one helper with a flag produced
 * exactly the sort of off-by-a-fee bug this file exists to prevent.
 *
 * `paidTotal` is what left the attendee's account, so `refund` is derived from
 * it rather than from the host's price. On a fee-free deployment the two are
 * equal and the fee lines drop out on their own.
 */
export const refundBreakdown = (baseAmount, currency = 'INR') => {
  const { base, processingFee: fee, total, processingFeePercent } = feeBreakdown(
    baseAmount,
    currency
  );

  return {
    base,
    processingFee: fee,
    paidTotal: total,
    refund: base,
    processingFeePercent,
    currency,
  };
};
