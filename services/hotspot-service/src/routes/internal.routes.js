import { Router } from 'express';

import { accountDeleted, getAccountSummary, getHotspotChat, getHotspotPreview, getSupportHotspots } from '../controllers/internal.controller.js';
import { exportPayments, exportReports, overview as adminOverview, search as adminSearch } from '../controllers/adminOverviewInternal.controller.js';
import { activityUsage, hostSummary, liftHostingRestriction, listHosts, setHostingRestriction, userPayments } from '../controllers/adminUsersInternal.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';

/**
 * Service-to-service routes, mounted at `/internal`.
 *
 * Guarded by the shared `x-internal-key` (INTERNAL_API_KEY) rather than a user
 * token — user-service calls these while deleting an account, when the user's
 * own token may already be revoked. Never exposed by the gateway. Names are
 * fixed by the 1 Oct 2026 own-profile contract.
 */
const router = Router();
router.use(internalAuth);

/**
 * @openapi
 * /internal/users/{userId}/account-summary:
 *   get:
 *     tags: [Internal]
 *     summary: What blocks deleting this account, and what it holds
 *     description: >
 *       Called by user-service for the Delete Account screen ("Cancel your
 *       hotspots first · ₹3,200 held"). Deletion is blocked while
 *       `hosting.blocking` is non-empty **or** `balance.unwithdrawn > 0`.
 *
 *
 *       **heldAmount** (per hotspot) = the host share (`amountMinor` — the host's
 *       price; the 2% processing fee is never the host's, the platform fee is 0)
 *       of every `captured` payment on the hotspot (refunded rows excluded; a
 *       refund the provider rejected goes back to `captured` and counts) that has
 *       not been released to the host yet: on the host's Razorpay linked account
 *       while `payoutHoldUntil` (= `endsAt + PAYOUT_DELAY_HOURS`) is in the future
 *       or unknown; with the platform (no linked account) until the hotspot is
 *       marked settled. Rupees.
 *
 *
 *       **balance.unwithdrawn** = the same sum across every hotspot the user
 *       hosts, finished, hidden and host-deleted ones included.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The summary
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountSummary'
 *       401:
 *         description: Missing or wrong x-internal-key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/account-summary', getAccountSummary);

/**
 * @openapi
 * /internal/users/{userId}/account-deleted:
 *   post:
 *     tags: [Internal]
 *     summary: Clean up after an account is deleted (idempotent)
 *     description: >
 *       Re-checks the blockers first (409 `ACCOUNT_DELETION_BLOCKED` with
 *       `details.blocking` and `details.balance`). Then: pending join requests →
 *       withdrawn; waitlist rows removed; seats on not-yet-ended hotspots released
 *       through the ordinary leave path (refund per the leave policy frozen on
 *       the seat); hosted live/upcoming hotspots with zero joined → cancelled;
 *       their reviews → `authorDeleted`, shown as "Deleted user"; name snapshots
 *       on their participant/request rows scrubbed. Payments, refunds, payouts,
 *       reviews and hotspots are kept. A second call returns zeros.
 *
 *
 *       A refund the provider rejects leaves that seat untouched and answers 502
 *       `REFUND_FAILED` (`details.hotspotIds`) — do not finish the deletion;
 *       retry.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       description: No body is read.
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       200:
 *         description: What was cleaned up
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountDeletedResult'
 *       401:
 *         description: Missing or wrong x-internal-key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Blockers still exist (ACCOUNT_DELETION_BLOCKED)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CodedError'
 *       502:
 *         description: A refund could not be sent (REFUND_FAILED) — retry
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CodedError'
 */
router.post('/users/:userId/account-deleted', accountDeleted);

/**
 * @openapi
 * /internal/users/{userId}/support-hotspots:
 *   get:
 *     tags: [Internal]
 *     summary: Hotspots for the "Related hotspot" dropdown on Email us
 *     description: >
 *       Joined, requested and hosted hotspots (cancelled and past included;
 *       drafts and host-deleted out), newest start first, at most 20. Called by
 *       user-service for `GET /support/email-form`.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Dropdown rows
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       title: { type: string, example: Football match }
 *                       startsAt: { type: string, format: date-time, nullable: true }
 *       401:
 *         description: Missing or wrong x-internal-key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/support-hotspots', getSupportHotspots);

/**
 * @openapi
 * /internal/hotspots/{hotspotId}/chat:
 *   get:
 *     tags: [Internal]
 *     summary: A hotspot's group-chat facts and members (for chat-service)
 *     description: >
 *       Header facts (name, host, times, place, cover, status, cancellation)
 *       and the user ids with a going seat. chat-service reads this after
 *       every change it is told of and settles the group to match.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: hotspotId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { hotspot: { id, name, hostUserId, status, startsAt, endsAt, place, city, coverUrl, category, cancellation, archived }, memberIds }" }
 *       404: { description: Not found, or a draft }
 */
router.get('/hotspots/:hotspotId/chat', getHotspotChat);

/**
 * @openapi
 * /internal/hotspots/preview/{handle}:
 *   get:
 *     tags: [Internal]
 *     summary: A public hotspot's link-preview card (for the gateway's /h page)
 *     description: >
 *       `handle` is the id or the slug. Only a public, published, not-deleted
 *       hotspot answers; anything else is the same 404.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: handle, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { id, name, heading, startsAt, endsAt, place, city, coverUrl, category }" }
 *       404: { description: Not found, or not public }
 */
router.get('/hotspots/preview/:handle', getHotspotPreview);

// Admin console Users (AD-3) — read by user-service.
// AD-15: Overview, notifications, search, export (user-service adds names and role checks).
router.get('/admin/overview', adminOverview);
router.get('/admin/search', adminSearch);
router.get('/admin/export/reports', exportReports);
router.get('/admin/export/payments', exportPayments);
router.get('/admin/hosts', listHosts);
router.get('/admin/activity-usage', activityUsage);
router.get('/admin/users/:userId/payments', userPayments);
router.get('/admin/users/:userId/host-summary', hostSummary);
router.put('/admin/users/:userId/hosting-restriction', setHostingRestriction);
router.delete('/admin/users/:userId/hosting-restriction', liftHostingRestriction);

export default router;
