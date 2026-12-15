import { Router } from 'express';

import {
  createMyPayoutAccount,
  createMyPayoutAccountLegacy,
  getMyPayoutAccount,
  getMyPayoutAccountById,
  listMyPayoutAccounts,
  listPayoutStates,
  lookupPayoutIfsc,
  removeMyPayoutAccount,
  resubmitMyPayoutAccount,
  setMyDefaultPayoutAccount,
  updateMyPayoutAccount,
  updateMyPayoutAccountById,
} from '../controllers/payoutAccount.controller.js';
import { getMyPayout, listMyPayouts } from '../controllers/hostPayouts.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { strictRateLimit } from '../middlewares/rateLimit.js';
import { validate } from '../middlewares/validate.js';
import {
  createPayoutAccountSchema,
  updatePayoutAccountSchema,
} from '../validators/payoutAccount.validator.js';

const router = Router();

/**
 * The host's payout accounts — Razorpay Route linked account onboarding.
 *
 * Mounted ahead of the other /hotspots routers so `/me/payout-accounts` is never
 * read as a hotspot id. The fixed paths (`/states`, `/ifsc/:ifsc`) come before
 * `/:accountId` for the same reason.
 */

/**
 * @openapi
 * /hotspots/me/payout-accounts/states:
 *   get:
 *     tags: [Payments]
 *     summary: State Picker — India's states and union territories
 *     description: Send `code` as `address.state`. The picker prints `name` with its `code`.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: 36 states and union territories
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data: { states: [{ code: DL, name: Delhi }, { code: MH, name: Maharashtra }] }
 */
router.get('/me/payout-accounts/states', authenticate, listPayoutStates);

/**
 * @openapi
 * /hotspots/me/payout-accounts/ifsc/{ifsc}:
 *   get:
 *     tags: [Payments]
 *     summary: IFSC lookup — bank and branch for the Bank account screen
 *     description: >
 *       Call once the IFSC field has 11 characters. 200 → show the bank card.
 *       404 `ifsc_not_found` → red "We couldn't find this IFSC", Continue disabled.
 *       503 `lookup_unavailable` → grey "Couldn't check right now", Continue allowed
 *       (Submit checks again and Razorpay verifies the bank anyway).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: ifsc, required: true, schema: { type: string, example: HDFC0001234 } }
 *     responses:
 *       200:
 *         description: The branch
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/IfscBranch' }
 *       404:
 *         description: "No such IFSC — details.reason = ifsc_not_found"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       503:
 *         description: "Lookup service unreachable — details.reason = lookup_unavailable"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/me/payout-accounts/ifsc/:ifsc', authenticate, lookupPayoutIfsc);

/**
 * @openapi
 * /hotspots/me/payout-accounts:
 *   get:
 *     tags: [Payments]
 *     summary: Payout accounts list — also the Create Hotspot account picker
 *     description: >
 *       Every live account, default first. Empty `accounts` → show Get Started.
 *       `canAddMore` false → hide "Add another account" (limit `max`, default 3).
 *       In the Create Hotspot picker show accounts whose status is `activated`
 *       or `under_review`; send the chosen `id` as the hotspot's `payoutAccountId`.
 *
 *
 *       Accounts still verifying are refreshed from Razorpay at most once a
 *       minute per call; Route webhooks also move them.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: The host's payout accounts
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountList' }
 *   post:
 *     tags: [Payments]
 *     summary: Add payout account — one form, one Submit
 *     description: >
 *       Creates a Razorpay linked account (individual), adds the host as its
 *       stakeholder with their PAN, requests Route and sets the bank — four
 *       Razorpay calls behind one request. The first account is the default.
 *       **Only an active account can be the default** (ruled 2026-10-01): a
 *       later one takes the default at once only while the current default is
 *       not active (with `makeDefault: true`, or when that default never reached
 *       Razorpay). Otherwise `makeDefault` waits — the account becomes the
 *       default by itself when Razorpay activates it, if the default then is
 *       still not active. An active default is never replaced automatically.
 *
 *
 *       Razorpay allows one linked account per email, so from the second
 *       account on the backend gives Razorpay a `+2` / `+3` alias of the host's
 *       email. The host sees and receives mail at their own address.
 *
 *
 *       The IFSC is checked first: unknown → 400 `settlement.ifsc`.
 *
 *
 *       **If Razorpay refuses a step** the 502 names `details.step`
 *       (`account`, `stakeholder`, `product`, `settlement`), `details.fixStep`
 *       (`details`, `address`, `bank`) and `details.payoutAccountId`. The
 *       account is kept as `incomplete` — fix it and send the whole form to
 *       `POST /hotspots/me/payout-accounts/{id}/resubmit`.
 *
 *
 *       409 `incomplete_exists` while another account's setup is unfinished
 *       at Razorpay (`details.payoutAccountId`); 409 `limit_reached` at the limit.
 *       An unfinished account that never reached Razorpay (`accountId: null`)
 *       does not block — the new one is added, and takes the default over if
 *       that account was the default. The stuck one stays in the list; remove
 *       it once it is no longer the default.
 *
 *
 *       409 `needs_support` (`details.payoutAccountId`) when Razorpay already has
 *       a linked account for this submission (our reference_id is in use — its
 *       earlier reply was lost). Nothing to fix in the form: the account now
 *       shows `issue.kind: needs_support`, our team attaches it, and the host is
 *       notified (`payout_account_setup_resumed`) to Continue setup.
 *       **Live keys only.** On test keys the backend retries with a fresh
 *       reference_id (and email alias if the email clashes) by itself, so this
 *       409 does not occur there — test-mode clashes are leftovers of old runs.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/PayoutAccountInput' }
 *           example:
 *             legalName: Anshul Sharma
 *             email: anshul@gmail.com
 *             phone: "+91 98765 43210"
 *             pan: ABCPE1234F
 *             address: { street1: "B-42, Sector 9, Rohini", street2: Near Aryan stadium, city: New Delhi, state: DL, postalCode: "110085" }
 *             settlement: { method: bank, accountNumber: "502938471625", ifsc: HDFC0001234, beneficiaryName: Anshul Sharma }
 *             makeDefault: false
 *             tncAccepted: true
 *     responses:
 *       201:
 *         description: Submitted — usually under_review, sometimes activated at once
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *       400:
 *         description: A field failed validation (incl. unknown IFSC) — `details` maps field to message
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "`incomplete_exists`, `limit_reached` or `needs_support`"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       502:
 *         description: Razorpay refused a step — resubmit that account to resume
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *             example:
 *               success: false
 *               message: "Razorpay: The ifsc code field is invalid."
 *               details: { provider: razorpay, field: ifsc_code, step: settlement, fixStep: bank, payoutAccountId: 66f6b1c2e4a1f20012ab34cd }
 *       503:
 *         description: Razorpay keys are not configured on this deployment
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/me/payout-accounts', authenticate, listMyPayoutAccounts);
router.post(
  '/me/payout-accounts',
  authenticate,
  strictRateLimit,
  validate(createPayoutAccountSchema),
  createMyPayoutAccount
);

/**
 * @openapi
 * /hotspots/me/payout-accounts/{id}:
 *   get:
 *     tags: [Payments]
 *     summary: One payout account — Account detail, Verification in progress / failed
 *     description: >
 *       Same shape as a list item plus `usage` — the hotspots linked to this
 *       account (information only) — and `canRemove` / `removeBlockedReason`:
 *       when `canRemove` is false, disable Remove and print the reason (e.g.
 *       "This account is linked to 2 hotspots that haven't ended yet — you can
 *       remove it once they end"). Switch the screen on
 *       `status`; draw the progress screen from `timeline`, the failed screens
 *       from `issue`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 66f6b1c2e4a1f20012ab34cd }, description: "The account's `id` from GET /hotspots/me/payout-accounts — not the Razorpay `accountId` (acc_…), which answers 404." }
 *     responses:
 *       200:
 *         description: The account
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *       404:
 *         description: Not the host's, or removed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     tags: [Payments]
 *     summary: Fix and resubmit, or Change bank
 *     description: >
 *       For `needs_clarification` send the fields `issue.fields` names (the
 *       screen is `issue.fixStep`). To change the bank send `settlement`. On an
 *       activated account the new bank waits in `pendingSettlement` ("New bank
 *       verifying") and payouts keep going to the old one until Razorpay
 *       verifies it. 409 while setup is unfinished (use resubmit) or when the
 *       account is rejected / suspended.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 66f6b1c2e4a1f20012ab34cd }, description: "The account's `id` from GET /hotspots/me/payout-accounts — not the Razorpay `accountId` (acc_…), which answers 404." }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/PayoutAccountUpdate' }
 *           example:
 *             settlement: { method: bank, accountNumber: "602345678840", ifsc: ICIC0004567, beneficiaryName: Anshul Sharma }
 *     responses:
 *       200:
 *         description: Updated and re-read from Razorpay
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *       400:
 *         description: Validation failed, unknown IFSC, or nothing to update
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Not the host's, or removed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "`incomplete`, `rejected` or `suspended`"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       502:
 *         description: Razorpay refused the change
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   delete:
 *     tags: [Payments]
 *     summary: Remove payout account
 *     description: >
 *       Takes the account off the host's list and stops it receiving payouts.
 *       Razorpay cannot delete a linked account, so it stays there unused.
 *
 *
 *       **Not allowed while a linked hotspot has not ended** (ruled 2026-10-01):
 *       409 `in_use` with `details.upcomingHotspots` (a count) — a published
 *       paid hotspot not yet ended pays into this account (picked it, or picked
 *       none while this is the default). No move flow: the host removes it once
 *       those hotspots end. Ended hotspots never block, money still on hold
 *       included — it releases to this bank regardless. 409 `last_active` when
 *       it is the host's only activated account — add and verify another first
 *       (ruled 2026-10-01; a not-yet-active account is not held back by this). 409 `is_default` when
 *       the host has other accounts — make another the default first.
 *
 *
 *       GET /payout-accounts/{id} answers `canRemove` / `removeBlockedReason`
 *       up front, so the app can disable Remove instead of waiting for the 409.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 66f6b1c2e4a1f20012ab34cd }, description: "The account's `id` from GET /hotspots/me/payout-accounts — not the Razorpay `accountId` (acc_…), which answers 404." }
 *     responses:
 *       200:
 *         description: Removed — `data` is the updated list
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountList' }
 *       404:
 *         description: Not the host's, or already removed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "`in_use`, `last_active` or `is_default`"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *             example:
 *               success: false
 *               message: This account is linked to 2 hotspots that haven't ended yet — you can remove it once they end
 *               details:
 *                 reason: in_use
 *                 upcomingHotspots: 2
 */
router.get('/me/payout-accounts/:accountId', authenticate, getMyPayoutAccountById);
router.patch(
  '/me/payout-accounts/:accountId',
  authenticate,
  strictRateLimit,
  validate(updatePayoutAccountSchema),
  updateMyPayoutAccountById
);
router.delete('/me/payout-accounts/:accountId', authenticate, removeMyPayoutAccount);

/**
 * @openapi
 * /hotspots/me/payout-accounts/{id}/resubmit:
 *   post:
 *     tags: [Payments]
 *     summary: Setup not finished → Continue setup
 *     description: >
 *       For an `incomplete` account: send the whole form again (same body as
 *       POST); it carries on from the step that failed. 409 `already_configured`
 *       once all four steps are done — use PATCH. 409 `needs_support` while
 *       `issue.kind` is `needs_support` — our team is finishing it; no retry helps.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 66f6b1c2e4a1f20012ab34cd }, description: "The account's `id` from GET /hotspots/me/payout-accounts — not the Razorpay `accountId` (acc_…), which answers 404." }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/PayoutAccountInput' }
 *     responses:
 *       200:
 *         description: Submitted
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *       400:
 *         description: Validation failed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "`already_configured` or `needs_support`"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       502:
 *         description: Razorpay refused a step again
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post(
  '/me/payout-accounts/:accountId/resubmit',
  authenticate,
  strictRateLimit,
  validate(createPayoutAccountSchema),
  resubmitMyPayoutAccount
);

/**
 * @openapi
 * /hotspots/me/payout-accounts/{id}/default:
 *   post:
 *     tags: [Payments]
 *     summary: Set as default
 *     description: Hotspots that picked no account are paid into the default. **Only an activated account** (ruled 2026-10-01) — 409 `not_active` (`details.status`) otherwise. Hide "Set as default" unless `status` is `activated`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 66f6b1c2e4a1f20012ab34cd }, description: "The account's `id` from GET /hotspots/me/payout-accounts — not the Razorpay `accountId` (acc_…), which answers 404." }
 *     responses:
 *       200:
 *         description: Now the default
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *       404:
 *         description: Not the host's, or removed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "`not_active` — the account is not activated"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/me/payout-accounts/:accountId/default', authenticate, setMyDefaultPayoutAccount);

/**
 * @openapi
 * /hotspots/me/payout-account:
 *   get:
 *     tags: [Payments]
 *     deprecated: true
 *     summary: "Legacy: the default payout account"
 *     description: "Kept for apps built before multi-account. status = not_started when there is none. Use /hotspots/me/payout-accounts."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Default account, or status not_started
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *   post:
 *     tags: [Payments]
 *     deprecated: true
 *     summary: "Legacy: set up the first payout account, or resume an unfinished one"
 *     description: 409 once an account exists — use `POST /hotspots/me/payout-accounts` to add another.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/PayoutAccountInput' }
 *     responses:
 *       201:
 *         description: Submitted
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 *   patch:
 *     tags: [Payments]
 *     deprecated: true
 *     summary: "Legacy: fix or change the default payout account"
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/PayoutAccountUpdate' }
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PayoutAccountResponse' }
 */
router.get('/me/payout-account', authenticate, getMyPayoutAccount);
router.post(
  '/me/payout-account',
  authenticate,
  strictRateLimit,
  validate(createPayoutAccountSchema),
  createMyPayoutAccountLegacy
);
router.patch(
  '/me/payout-account',
  authenticate,
  strictRateLimit,
  validate(updatePayoutAccountSchema),
  updateMyPayoutAccount
);

/**
 * @openapi
 * /hotspots/me/payouts:
 *   get:
 *     tags: [Payout accounts]
 *     summary: Payout history (#100) - what each paid hotspot earned you and where the money is
 *     description: >
 *       One row per paid hotspot you hosted that took money. Amounts in rupees;
 *       `netAmount` is your share after the Chum fee (`chumFeePercent`), the
 *       attendee's processing fee is never part of it. `status` per hotspot:
 *       `paid` (released to your bank; `releasedAt`), `upcoming` (still inside
 *       the hold; `releaseAt`), `on_hold` (a report is being reviewed, or
 *       Chum paused your payouts; `onHoldReason`), `no_account` (no payout
 *       account was linked; the money is with Chum), `refunded` (every seat
 *       refunded). `amounts` splits `netAmount` across those states. The
 *       `summary` covers all rows whatever the filter; `upcoming` there
 *       includes `no_account` money. Filter `upcoming` also returns
 *       `no_account` rows. Newest hotspot first.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [all, paid, upcoming, on_hold], default: all } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "data: { summary: { total, paid, upcoming, onHold, hotspots, holdHours }, items: [{ hotspotId, title, coverUrl, startsAt, endsAt, cancelled, paidCount, refundedCount, grossAmount, refundedAmount, chumFeeAmount, chumFeePercent, netAmount, amounts: { paid, upcoming, onHold, noAccount }, status, releaseAt, releasedAt, onHoldReason, payoutTo: { bankName, accountLast4 }, transferRef }] }" }
 *       400: { description: VALIDATION_FAILED (status) }
 */
router.get('/me/payouts', authenticate, listMyPayouts);

/**
 * @openapi
 * /hotspots/me/payouts/{hotspotId}:
 *   get:
 *     tags: [Payout accounts]
 *     summary: One hotspot's payout - breakdown and status timeline
 *     description: >
 *       The same row as the list, plus `timeline`: [{ step: ended | held |
 *       paid | on_hold | no_account | refunded, label, at, done }]. 404 PAYOUT_NOT_FOUND
 *       when it is not your paid hotspot or nobody paid.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: hotspotId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the payout row + timeline" }
 *       404: { description: "PAYOUT_NOT_FOUND, HOTSPOT_NOT_FOUND" }
 */
router.get('/me/payouts/:hotspotId', authenticate, getMyPayout);

export default router;
