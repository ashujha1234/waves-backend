import { Router } from 'express';

import {
  banAccount,
  getAccount,
  getContact,
  getUserByPhone,
  markAccountDeleted,
  sendWorkEmailCode,
  unbanAccount,
} from '../controllers/internal.controller.js';
import { internalAudit, internalSettings } from '../controllers/adminAudit.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';

const router = Router();

// Service-to-service only: an X-Internal-Key header, not a user token.
router.use(internalAuth);

/**
 * @openapi
 * /internal/users/{userId}/account-deleted:
 *   post:
 *     tags: [Internal]
 *     summary: Disable the login of a deleted account
 *     description: >
 *       Called by user-service at the end of Delete account, never by a client —
 *       authenticated with the shared `X-Internal-Key` header. The blockers and
 *       the `confirm: "DELETE"` check have already happened in user-service.
 *
 *
 *       Revokes every refresh token, scrubs the email to a non-routable
 *       placeholder (`deleted+<id>@deleted.invalid`) so the real address can
 *       sign up again, clears the password, previous password, Google link and
 *       any pending email change, burns outstanding codes, and sets `deletedAt`.
 *       From then on password sign-in answers `INVALID_CREDENTIALS`, code
 *       sign-in `ACCOUNT_NOT_FOUND`, and refresh `SESSION_EXPIRED` — the same
 *       answers as for an account that never existed.
 *
 *
 *       The row is kept (other services' payment records reference the id).
 *       **Idempotent**: calling it again answers the same 200.
 *     parameters:
 *       - $ref: '#/components/parameters/InternalUserId'
 *       - $ref: '#/components/parameters/InternalKey'
 *     responses:
 *       200:
 *         description: Account disabled (or already was)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InternalAccountDeletedResponse'
 *       400:
 *         description: '`INVALID_USER_ID`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: '`ACCOUNT_NOT_FOUND` — no account has ever had this id'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/users/:userId/account-deleted', markAccountDeleted);

/**
 * @openapi
 * /internal/users/{userId}/contact:
 *   get:
 *     tags: [Internal]
 *     summary: The account's current email, for support replies
 *     description: >
 *       Read by user-service for the locked "Reply to" on support tickets. This
 *       service is the only owner of the address, so it is read here at the
 *       moment it is needed rather than copied. A deleted account answers 404.
 *     parameters:
 *       - $ref: '#/components/parameters/InternalUserId'
 *       - $ref: '#/components/parameters/InternalKey'
 *     responses:
 *       200:
 *         description: Current address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InternalContactResponse'
 *       400:
 *         description: '`INVALID_USER_ID`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: '`ACCOUNT_NOT_FOUND` — no such account, or it was deleted'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/contact', getContact);

/**
 * @openapi
 * /internal/mail/work-email-code:
 *   post:
 *     tags: [Internal]
 *     summary: Mail a Work email badge code (BE-5, for user-service)
 *     description: >
 *       Delivery only — user-service makes, stores and checks the code. Uses this
 *       service's mail driver (console in development, SMTP otherwise).
 *     parameters:
 *       - $ref: '#/components/parameters/InternalKey'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [to, code]
 *             properties:
 *               to: { type: string, example: 'riya@zerodha.com' }
 *               code: { type: string, example: '482913' }
 *               ttlSeconds: { type: integer, example: 600 }
 *     responses:
 *       200: { description: "data: { sent: true }" }
 *       400: { description: VALIDATION_FAILED }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/mail/work-email-code', sendWorkEmailCode);

/**
 * @openapi
 * /internal/users/by-phone:
 *   get:
 *     tags: [Internal]
 *     summary: The account holding a verified phone (BE-7, team invites)
 *     parameters:
 *       - $ref: '#/components/parameters/InternalKey'
 *       - { in: query, name: phone, required: true, schema: { type: string, example: '+919876543210' } }
 *     responses:
 *       200: { description: "data: { userId }" }
 *       400: { description: Not E.164 }
 *       404: { description: ACCOUNT_NOT_FOUND — nobody, unverified, or deleted }
 */
router.get('/users/by-phone', getUserByPhone);

// Admin audit log entries from the other services, and console settings (AD-2).
router.post('/audit', internalAudit);
router.get('/settings', internalSettings);

// Admin console Users (AD-3): account facts, ban / unban.
router.get('/users/:userId/account', getAccount);
router.post('/users/:userId/ban', banAccount);
router.post('/users/:userId/unban', unbanAccount);

export default router;
