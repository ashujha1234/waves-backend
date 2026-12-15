import { Router } from 'express';

import {
  createPaymentIntent,
  devCompletePayment,
  exportPayments,
  getPaymentStatus,
  getMyRefund,
  getPayoutStatus,
  listPayments,
  refundAttendee,
  remindPendingPayments,
  retryRefunds,
} from '../controllers/payment.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { strictRateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import { remindPaymentSchema } from '../validators/hotspot.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /hotspots/{id}/payment/intent:
 *   post:
 *     tags: [Payments]
 *     summary: Start paying for a held seat
 *     description: >
 *       Creates an order with the provider and returns what the app hands to its
 *       checkout sheet. Only a **reserved** participant can pay — a free hotspot
 *       has nothing to charge for, somebody already going has paid, and an
 *       expired hold no longer owns a seat.
 *
 *
 *       Calling twice returns the **same** order rather than minting a second, so
 *       backgrounding the app mid-payment does not leave an orphan.
 *
 *
 *       The provider is always Razorpay (INR). `provider` is still in the
 *       response; the rest of the payload is the Razorpay SDK's input.
 *
 *
 *       **This call does not confirm anything.** The seat becomes `going` only
 *       when the provider's webhook reaches the server. Poll
 *       GET /hotspots/{id}/payment/status after the sheet closes.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: No fields. The amount and provider come from the held seat and the host's country.
 *           example:
 *             {}
 *     responses:
 *       201:
 *         description: Order created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaymentIntent'
 *       200:
 *         description: An order already existed; the same one is returned
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaymentIntent'
 *       404:
 *         description: Not on this hotspot
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: >
 *           Already paid, hold expired, the hotspot is free, or the hotspot is
 *           not published — "This hotspot was cancelled — there is nothing to
 *           pay for". Hide the Pay button on that answer.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       503:
 *         description: No payment provider is configured on this deployment
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/payment/intent', strictRateLimit, createPaymentIntent);

/**
 * @openapi
 * /hotspots/{id}/payment/status:
 *   get:
 *     tags: [Payments]
 *     summary: Has the payment landed yet
 *     description: >
 *       Poll after the checkout sheet closes. `participantStatus` is the answer
 *       that matters — `going` means confirmed. `ledgerStatus` and
 *       `failureReason` are there so a failed attempt can say why rather than
 *       spinning.
 *
 *
 *       **Payment Failed screen** (`ledgerStatus: failed`): `failureReason` is the
 *       provider's sentence, `failureCode` / `failureReasonCode` its machine codes
 *       (Razorpay `error_code` / `error_reason`) to map to your own copy, `failedAt` the "attempted 10:42 AM" and
 *       `attemptMethod` the "via UPI". The seat is still held —
 *       `holdSecondsRemaining` is the "Retry within 5:42" clock. Try again = a new
 *       `POST /payment/intent`; Cancel my request = `DELETE /hotspots/{id}/join`.
 *
 *
 *       `passReady` is the signal to move on to the "You Are In" screen — read it
 *       rather than inferring from `paymentStatus`, which goes to `paid` a moment
 *       before the seat is confirmed. `method` is the rail (`upi`, `card`) for the
 *       receipt line, null until captured. `holdHours` is the "Pay within 24 hours"
 *       figure, sent so the copy never goes stale when the window is tuned.
 *
 *
 *       A failed attempt does **not** forfeit the seat: the hold is left exactly as
 *       it was, so they can retry inside the window.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Current state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaymentStatus'
 *       404:
 *         description: Not on this hotspot
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id/payment/status', getPaymentStatus);

/**
 * @openapi
 * /hotspots/{id}/payments:
 *   get:
 *     tags: [Payments]
 *     summary: The host's Payments screen — who has paid, who has not
 *     description: >
 *       **Host only.** Its own endpoint rather than a filter on `/attendees`,
 *       because the two answer different questions and carry different summaries:
 *       the attendee list is about attendance (going / checked-in / waitlist tabs,
 *       a check-in button), this is about money (expected versus collected, the
 *       rail and timestamp each payment arrived on, a Remind button). Folding them
 *       together would mean one screen's tabs filtering the other's summary.
 *
 *
 *       **`summary.expected` is not `maxSpots × splitPerPerson`.** It is the sum
 *       of what the people actually on the hotspot were each asked for, frozen
 *       when they joined — a host who raised the price on Friday is owed the old
 *       amount by everybody who joined on Monday, and multiplying today's price by
 *       today's headcount would quietly overstate the total.
 *
 *
 *       **Refunded tab** includes people who are no longer on the hotspot — left
 *       before the cutoff or removed by the host — read from the payment ledger
 *       (their participant row is gone). **One row per person**: a refunded row's
 *       `amount` is everything returned to them, `refundCount` / `refunds[]` the
 *       entries (someone who left, came back and paid again can have two).
 *       `joinedAt` is null on ledger-only rows. `summary.refundedAmount` is every
 *       refund on the hotspot and matches `GET /hotspots/{id}/payout` `refunded`.
 *
 *
 *       `pendingReason` picks between the design's two pending subtitles:
 *       `link_sent` ("payment link sent") means an order exists at the provider,
 *       `no_payment_yet` means they have not opened the sheet. The distinction
 *       comes from the ledger, which is joined in one query rather than per row.
 *
 *
 *       Waitlisted people and the host are excluded — a waitlist row reading
 *       "Pending ₹0" is a chase nobody should start. Lapsed holds are released
 *       first, so `pending` counts only people who can still pay.
 *
 *
 *       `summary.payoutEtaAt` is the "Payout settles to your account 24h after the
 *       hotspot ends" line, computed from `PAYOUT_DELAY_HOURS`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, paid, pending, refunded], default: all } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Payment rows, chip counts and the money summary
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaymentList'
 *       403: { description: Not the host }
 *       409: { description: Free hotspot — nothing to collect }
 */
router.get('/:id/payments', listPayments);

/**
 * @openapi
 * /hotspots/{id}/payments/export:
 *   get:
 *     tags: [Payments]
 *     summary: Export the payment list as CSV
 *     description: >
 *       "Export payment list (CSV)". The money list, which is **not** the attendee
 *       export at `/attendees/export` — different columns, and only the people who
 *       owe or have paid something.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: CSV
 *         content:
 *           text/csv: { schema: { type: string } }
 *       409: { description: Free hotspot }
 */
router.get('/:id/payments/export', exportPayments);

/**
 * @openapi
 * /hotspots/{id}/payments/remind:
 *   post:
 *     tags: [Payments]
 *     summary: Chase an outstanding payment, or all of them
 *     description: >
 *       Send `userId` for the **Remind** button on one row; omit it for
 *       **"Remind all 4 pending"**. One endpoint rather than two, because the
 *       difference is the size of the set and nothing else — and two would be two
 *       places for the throttle to be applied to only one of them.
 *
 *
 *       **Throttled per person, not per request.** The design draws one button
 *       with no cooldown on it, so the ceiling lives here: a host tapping Remind
 *       all three times in a minute does not send three notifications.
 *       `PAYMENT_REMINDER_COOLDOWN_HOURS` (6 by default) is the floor, and it
 *       shares `reminderSentAt` with the automatic T−2h hold nudge on purpose — a
 *       manual chase and an automatic one arriving minutes apart reads as a system
 *       that has lost count.
 *
 *
 *       `data.skippedRecentlyReminded` is named rather than silently dropped: a
 *       host who taps Remind and sees nothing happen deserves to know it was the
 *       cooldown and not a failure.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId:
 *                 type: string
 *                 description: Omit to remind everybody outstanding.
 *           example:
 *             {}
 *     responses:
 *       200: { description: How many were reminded, and how many the cooldown skipped }
 *       404: { description: Nobody has a payment outstanding }
 *       409: { description: Free hotspot }
 */
router.post('/:id/payments/remind', strictRateLimit, validate(remindPaymentSchema), remindPendingPayments);

/**
 * @openapi
 * /hotspots/{id}/attendees/{userId}/refund:
 *   post:
 *     tags: [Payments]
 *     summary: Refund an attendee and remove them
 *     description: >
 *       Host only. The counterpart to `/unapprove`, which deliberately refuses
 *       once somebody has paid — this is the version that does the thing properly
 *       by giving the money back first.
 *
 *
 *       **The cutoff does not apply here.** It exists to stop somebody dropping
 *       out too late for their seat to be refilled, which is a rule about the
 *       attendee's choice; a host deciding to remove somebody is not that.
 *
 *
 *       The participant is removed as well as refunded — refunding and leaving
 *       them listed would show a confirmed attendee who has paid nothing. Works on
 *       a free attendee too: nothing to refund, but the seat still goes back.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Refunded and removed, or removed with nothing to refund
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RefundResult'
 *       404:
 *         description: Not on this hotspot
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: >
 *           That is the host — or `details.reason: payout_released`: the seat's
 *           share was already released from hold to the host's bank (after
 *           `endsAt` + 24h), so there is nothing for Razorpay to reverse. Nothing
 *           was changed; the host refunds them directly.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       502:
 *         description: The provider refused the refund — nothing was changed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/attendees/:userId/refund', strictRateLimit, refundAttendee);

/**
 * @openapi
 * /hotspots/{id}/refunds/retry:
 *   post:
 *     tags: [Payments]
 *     summary: Retry failed refunds
 *     description: >
 *       Host or admin. Sends every failed refund on the hotspot again — the
 *       `refundsFailed` count a cancellation reports, and refunds the bank
 *       bounced after they left (`refund.failed` webhook). The Refund Status
 *       screen goes back to "Sent to your bank" with a new `expectedBy`; the
 *       `CHM-RF-…` reference stays the same. Send `userId` to retry one attendee.
 *
 *
 *       Refund reversals pull the host's share back from hold, so a retry after
 *       the share was released fails with that reason in `results[].error`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               userId: { type: string, description: Only this attendee }
 *     responses:
 *       200:
 *         description: What was retried and how each went
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RefundRetryResult'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/refunds/retry', strictRateLimit, retryRefunds);

/**
 * @openapi
 * /hotspots/{id}/payout:
 *   get:
 *     tags: [Payments]
 *     summary: Where the host's money is
 *     description: >
 *       Host only. `collected`, `refunded` and `net` come from this service's own
 *       ledger and are correct whether or not a provider is reachable.
 *
 *
 *       `hold` is the payout rule: each seat's share goes to the host's linked
 *       account at payment but is **held** until `endsAt` + `PAYOUT_DELAY_HOURS`
 *       (24h), then Razorpay releases it — `status` held / released,
 *       `releaseAt`. `untransferred` is money taken before the host activated
 *       their payout account (`GET /hotspots/me/payout-account`), settled by hand.
 *
 *
 *       `provider` is what Razorpay says about the host's account, and
 *       is `not_applicable` until they have finished onboarding — payments still
 *       work before that, the money simply sits with the platform. It comes back
 *       `unknown` rather than failing if the provider is down.
 *
 *
 *       Razorpay settles on its own schedule, so there is nothing to
 *       trigger here. `POST /hotspots/{id}/payout/settle` stays as the manual
 *       marker for hosts settling in cash.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Takings and settlement state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PayoutStatus'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id/payout', getPayoutStatus);

/**
 * @openapi
 * /hotspots/{id}/refund:
 *   get:
 *     tags: [Payments]
 *     summary: My refund for this hotspot — the Refund Status screen
 *     description: >
 *       The attendee's own refund, stage by stage. `stages[]` is the four-row
 *       timeline — requested → approved → sent → credited — each already
 *       resolved to `done`, `now`, `pending` or `failed`; render it straight down.
 *
 *
 *       `amount` is the **price** (₹200), not what was charged (₹204): the 2%
 *       processing fee is not refunded. `expectedBy` is an estimate —
 *       `sentAt` plus `REFUND_EXPECTED_WORKING_DAYS` (default 7) working days —
 *       and `expectedWorkingDays` is the footnote's number. `reference`
 *       (`CHM-RF-XXXXXX`) is what the attendee quotes to support.
 *
 *
 *       `status` moves `processing` → `processed` on the provider's
 *       `refund.processed` webhook, or → `failed` on `refund.failed`, and the
 *       attendee gets a `hotspot_refund_processed` / `hotspot_refund_failed`
 *       notification deep-linking here. Reached from the cancelled-hotspot
 *       card, the Request Status screen (`nextAction.kind: view_refund`) and
 *       the `hotspot_refunded` notification.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The refund
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 amount: 200
 *                 currency: INR
 *                 status: processing
 *                 reason: hotspot_cancelled
 *                 reasonLabel: Hotspot cancelled by host
 *                 reference: CHM-RF-8K2Q7M
 *                 expectedBy: "2026-08-22T09:00:00.000Z"
 *                 expectedWorkingDays: 7
 *                 failureReason: null
 *                 refundedTo: { method: upi, label: "UPI · aayushi@okhdfc" }
 *                 stages:
 *                   - { key: requested, label: Refund requested, at: "2026-08-12T16:20:00.000Z", state: done }
 *                   - { key: approved, label: Approved automatically, at: "2026-08-12T16:20:00.000Z", state: done }
 *                   - { key: sent, label: Sent to your bank, at: "2026-08-12T16:20:02.000Z", state: now }
 *                   - { key: credited, label: Credited to your account, at: null, state: pending, expectedBy: "2026-08-21T16:20:02.000Z" }
 *                 hotspot: { id: 6a93ba0d, name: Football match, startsAt: "2026-08-24T04:30:00.000Z" }
 *       404: { description: Nothing was ever refunded for you on this hotspot }
 */
router.get('/:id/refund', getMyRefund);

/**
 * @openapi
 * /hotspots/{id}/payment/dev/complete:
 *   post:
 *     tags: [Payments]
 *     summary: Finish a payment locally, as the provider would (development only)
 *     description: >
 *       **Development only — 404 in every other environment.** The same guard, and
 *       the same reason, as `POST /auth/dev/token`.
 *
 *
 *       Razorpay cannot call a laptop, so on a dev machine the callback that
 *       confirms a seat never arrives: the sheet closes, the seat stays
 *       `reserved`, and every screen after payment is unreachable. Call this
 *       instead of paying, and the flow completes.
 *
 *
 *       Call `POST /hotspots/{id}/payment/intent` first — this completes the open
 *       order for the caller, and answers 409 when there is not one.
 *
 *
 *       It is **not** a shortcut past confirmation. The callback is signed with
 *       the real `RAZORPAY_WEBHOOK_SECRET` and posted to this service's own
 *       webhook route, so the real signature check, event de-duplication and seat
 *       confirmation all run.
 *
 *
 *       Calling it again after a capture answers 409: the order is no longer
 *       open, so there is nothing to complete. To exercise the **redelivery**
 *       path — the duplicate every provider sends as a matter of routine — use
 *       `node tools/razorpayWebhook.mjs <orderId>` twice, which posts regardless
 *       of the ledger's state and answers `"Already handled"` the second time.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               outcome:
 *                 type: string
 *                 enum: [captured, failed]
 *                 default: captured
 *                 description: >
 *                   `failed` leaves the hold exactly as it was, so the retry path
 *                   can be driven without waiting for anything to expire.
 *               method:
 *                 type: string
 *                 default: upi
 *                 example: card
 *                 description: >
 *                   The rail the pass and receipt print. When omitted, the method
 *                   Razorpay recorded on the order's payment is used, and "upi"
 *                   only when there is none.
 *               providerPaymentId:
 *                 type: string
 *                 pattern: '^pay_[A-Za-z0-9]{4,}$'
 *                 example: pay_RJ8kQz2mNbVx01
 *                 description: >
 *                   The real `razorpay_payment_id` when you actually opened the
 *                   checkout sheet (`response.paymentId` in the Flutter SDK).
 *                   **Send it** — refunds go to this id. When omitted, the
 *                   service reads the order's payments back from Razorpay and
 *                   uses the captured one; only when the order has none (the
 *                   sheet was skipped) is a `pay_LOCAL…` stand-in minted. A
 *                   refund of a `pay_LOCAL…` id is simulated in development,
 *                   since no money moved.
 *     responses:
 *       200:
 *         description: >
 *           Callback delivered. `participantStatus` and `passReady` are what the
 *           app would see on its next poll, so one call is enough to check the
 *           screen being built.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: 'boolean', example: true }
 *                 message: { type: 'string' }
 *                 data:
 *                   type: object
 *                   properties:
 *                     outcome: { type: 'string', example: 'captured' }
 *                     orderId: { type: 'string', example: 'order_TVvVkMfzyAXCra' }
 *                     providerPaymentId: { type: 'string', example: 'pay_LOCAL3DFD3E56D079' }
 *                     webhook:
 *                       type: object
 *                       properties:
 *                         status: { type: 'integer', example: 200 }
 *                         message: { type: 'string', example: 'Handled' }
 *                     participantStatus: { type: 'string', example: 'going' }
 *                     paymentStatus: { type: 'string', example: 'paid' }
 *                     passReady: { type: 'boolean', example: true }
 *       404:
 *         description: Not development — the route does not exist
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: No open order — call /payment/intent first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/payment/dev/complete', devCompletePayment);

export default router;
