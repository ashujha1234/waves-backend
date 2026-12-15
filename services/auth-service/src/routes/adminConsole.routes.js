import { Router } from 'express';

import {
  acceptInvite,
  cancelInvite,
  changeMemberRole,
  consoleEnable,
  consoleLogin,
  consoleMe,
  consoleSetup,
  consoleVerify,
  inviteMember,
  listTeam,
  previewInvite,
  removeMember,
  resendInvite,
  resetMemberTwoStep,
} from '../controllers/adminConsole.controller.js';
import {
  addFreeMail,
  exportAudit,
  getSettings,
  listAudit,
  logExport,
  removeFreeMail,
  updateSettings,
} from '../controllers/adminAudit.controller.js';
import { requireConsole, requirePermission } from '../middlewares/adminAccess.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  adminAcceptInviteSchema,
  adminChallengeSchema,
  adminCodeSchema,
  adminVerifySchema,
  adminInviteSchema,
  adminExportLogSchema,
  adminRoleChangeSchema,
  loginSchema,
} from '../validators/auth.validator.js';

/**
 * Admin console (AD-1), mounted at /auth/admin.
 *
 * @openapi
 * tags:
 *   - name: Admin console
 *     description: >
 *       Console sign-in (password + authenticator, always), Team & roles and
 *       invites. Roles: owner, safety_lead, moderator, support, finance — see
 *       GET /auth/admin/team for the permission matrix. Only these sign-in
 *       routes give a console session; every admin route in every service
 *       refuses an app token with 403 CONSOLE_SESSION_REQUIRED.
 */
const router = Router();

/**
 * @openapi
 * /auth/admin/login:
 *   post:
 *     tags: [Admin console]
 *     summary: Console sign-in step 1 - email + password
 *     description: >
 *       Never returns tokens. `twoStepRequired` → POST /auth/admin/login/verify.
 *       `twoStepSetupRequired` (first sign-in, or after the owner reset 2-step)
 *       → /login/2fa/setup then /login/2fa/enable. Wrong password is
 *       INVALID_CREDENTIALS; NOT_AN_ADMIN / ADMIN_ROLE_MISSING only after the
 *       password is right.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/LoginRequest' }
 *     responses:
 *       200: { description: "data: { twoStepRequired | twoStepSetupRequired, challengeToken, expiresIn, email }" }
 *       401: { description: INVALID_CREDENTIALS }
 *       403: { description: "NOT_AN_ADMIN, ADMIN_ROLE_MISSING, account disabled" }
 */
router.post('/login', validate(loginSchema), consoleLogin);

/**
 * @openapi
 * /auth/admin/login/verify:
 *   post:
 *     tags: [Admin console]
 *     summary: Console sign-in step 2 - 6-digit authenticator code
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [challengeToken, code]
 *             properties: { challengeToken: { type: string }, code: { type: string, example: '123456' } }
 *     responses:
 *       200: { description: "data: { admin: { id, email, name, adminRole, roleLabel, permissions[], twoStep }, accessToken, refreshToken }" }
 *       400: { description: TWO_STEP_CODE_INCORRECT (attemptsRemaining) }
 *       401: { description: ADMIN_CHALLENGE_INVALID - start again }
 *       429: { description: TWO_STEP_LOCKED }
 */
router.post('/login/verify', validate(adminVerifySchema), consoleVerify);

/**
 * @openapi
 * /auth/admin/login/2fa/setup:
 *   post:
 *     tags: [Admin console]
 *     summary: First sign-in - new authenticator secret (show otpauthUrl as QR)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [challengeToken], properties: { challengeToken: { type: string } } }
 *     responses:
 *       200: { description: "data: { secret, secretGrouped, otpauthUrl, issuer, accountName, digits, period, expiresInSeconds }" }
 */
router.post('/login/2fa/setup', validate(adminChallengeSchema), consoleSetup);

/**
 * @openapi
 * /auth/admin/login/2fa/enable:
 *   post:
 *     tags: [Admin console]
 *     summary: First sign-in - first code turns the authenticator on and signs in
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [challengeToken, code]
 *             properties: { challengeToken: { type: string }, code: { type: string } }
 *     responses:
 *       200: { description: "Same as /login/verify plus backupCodes (shown once)" }
 *       400: { description: "TWO_STEP_CODE_INCORRECT, TWO_STEP_SETUP_NOT_STARTED (call setup again)" }
 */
router.post('/login/2fa/enable', validate(adminCodeSchema), consoleEnable);

/**
 * @openapi
 * /auth/admin/invites/{token}:
 *   get:
 *     tags: [Admin console]
 *     summary: Accept-invite screen - who invited, which role, does the account exist
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { email, adminRole, roleLabel, invitedBy, expiresAt, accountExists }" }
 *       404: { description: INVITE_INVALID }
 *       410: { description: INVITE_EXPIRED }
 */
router.get('/invites/:token', previewInvite);

/**
 * @openapi
 * /auth/admin/invites/{token}/accept:
 *   post:
 *     tags: [Admin console]
 *     summary: Accept invite - set a password (or enter your Chum password), then add the authenticator
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, password]
 *             properties: { name: { type: string }, password: { type: string } }
 *     responses:
 *       200: { description: "data: { twoStepSetupRequired | twoStepRequired, challengeToken, email, adminRole } - continue as console sign-in" }
 *       401: { description: INVALID_CREDENTIALS (existing account, wrong password) }
 *       404: { description: INVITE_INVALID }
 *       410: { description: INVITE_EXPIRED }
 */
router.post('/invites/:token/accept', validate(adminAcceptInviteSchema), acceptInvite);

// --- console session from here ---------------------------------------------
router.use(authenticate, requireConsole);

/**
 * @openapi
 * /auth/admin/me:
 *   get:
 *     tags: [Admin console]
 *     summary: Signed-in console user, role and permissions (sidebar footer, hide buttons)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { id, email, name, adminRole, roleLabel, permissions[], twoStep: { enabled } }" }
 *       403: { description: CONSOLE_SESSION_REQUIRED }
 */
router.get('/me', consoleMe);

/**
 * @openapi
 * /auth/admin/team:
 *   get:
 *     tags: [Admin console]
 *     summary: Team & roles - members, pending invites, roles, permission matrix
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { members: [{ id, name, email, adminRole, roleLabel, twoStep, lastActiveAt, status, you }], invites: [{ id, email, adminRole, roleLabel, status: invited|expired, invitedAt, lastSentAt, expiresAt, invitedBy }], count, roles, permissions: [{ key, label, roles[] }] }" }
 */
router.get('/team', listTeam);

// Changing the team = owner only ("Team & settings").
router.use('/team', requirePermission('team'));

/**
 * @openapi
 * /auth/admin/team/invites:
 *   post:
 *     tags: [Admin console]
 *     summary: Invite (owner) - role is safety_lead, moderator, support or finance
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, role]
 *             properties: { email: { type: string }, role: { type: string, enum: [safety_lead, moderator, support, finance] } }
 *     responses:
 *       201: { description: "data: { invite } (+ devLink in development)" }
 *       409: { description: "ALREADY_ON_TEAM, INVITE_PENDING" }
 */
router.post('/team/invites', validate(adminInviteSchema), inviteMember);

/**
 * @openapi
 * /auth/admin/team/invites/{id}/resend:
 *   post:
 *     tags: [Admin console]
 *     summary: Resend invite (owner) - new link, old link stops working
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { invite }" }
 *       404: { description: INVITE_NOT_FOUND }
 *       429: { description: INVITE_RESEND_TOO_SOON }
 */
router.post('/team/invites/:id/resend', resendInvite);

/**
 * @openapi
 * /auth/admin/team/invites/{id}:
 *   delete:
 *     tags: [Admin console]
 *     summary: Cancel invite (owner)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Cancelled }
 *       404: { description: INVITE_NOT_FOUND }
 */
router.delete('/team/invites/:id', cancelInvite);

/**
 * @openapi
 * /auth/admin/team/{userId}:
 *   patch:
 *     tags: [Admin console]
 *     summary: Change role (owner) - not the owner, not yourself; their console sessions end
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [role], properties: { role: { type: string, enum: [safety_lead, moderator, support, finance] } } }
 *     responses:
 *       200: { description: "data: { member, from }" }
 *       404: { description: MEMBER_NOT_FOUND }
 *       409: { description: "OWNER_LOCKED, CANNOT_CHANGE_SELF" }
 *   delete:
 *     tags: [Admin console]
 *     summary: Remove from team (owner) - back to a normal app account
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { id, from }" }
 *       409: { description: "OWNER_LOCKED, CANNOT_CHANGE_SELF" }
 */
router.patch('/team/:userId', validate(adminRoleChangeSchema), changeMemberRole);
router.delete('/team/:userId', removeMember);

/**
 * @openapi
 * /auth/admin/team/{userId}/reset-2fa:
 *   post:
 *     tags: [Admin console]
 *     summary: Reset 2-step (owner) - lost device; next sign-in sets up a new authenticator
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Reset }
 */
router.post('/team/:userId/reset-2fa', resetMemberTwoStep);

// --- Audit log (AD-2): any console user reads; the log itself is append-only.

/**
 * @openapi
 * /auth/admin/audit:
 *   get:
 *     tags: [Admin console]
 *     summary: Audit log - newest first (tabs = category)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: category, schema: { type: string }, description: "comma list: refunds, enforcement, verification, moderation, catalog, support, team, settings, access, export, other. Tabs: Refunds=refunds, Bans & suspensions=enforcement, Verification=verification" }
 *       - { in: query, name: q, schema: { type: string }, description: "Search by case, user, target, moderator" }
 *       - { in: query, name: actorId, schema: { type: string } }
 *       - { in: query, name: targetId, schema: { type: string } }
 *       - { in: query, name: caseId, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date-time } }
 *       - { in: query, name: to, schema: { type: string, format: date-time } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, at, actor: { type: admin|system, id, name, adminRole, roleLabel }, action, summary, tone: danger|success|warning|neutral|system, category, target: { type, id, label }, caseId, reversible, amountMinor, reason, changes? }], meta: { page, limit, total, pages }" }
 */
router.get('/audit', listAudit);

/**
 * @openapi
 * /auth/admin/audit/export:
 *   get:
 *     tags: [Admin console]
 *     summary: Audit log CSV (same filters, max 10,000 rows) - the export is itself logged
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: text/csv }
 */
router.get('/audit/export', exportAudit);

/**
 * @openapi
 * /auth/admin/audit/exports:
 *   post:
 *     tags: [Admin console]
 *     summary: Log a CSV export the console made of another screen (Users, Payments, ...)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [area, rows], properties: { area: { type: string, example: Users }, rows: { type: integer }, filters: { type: object } } }
 *     responses:
 *       201: { description: Logged }
 */
router.post('/audit/exports', validate(adminExportLogSchema), logExport);

// --- Settings (AD-2): any console user reads; owner changes.

/**
 * @openapi
 * /auth/admin/settings:
 *   get:
 *     tags: [Admin console]
 *     summary: Console settings by tab + free-mail blocklist
 *     description: >
 *       applied=false - shown and saved, but the owning service still uses its
 *       fixed value; switched on in the AD step that owns it.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { values: { key: value }, tabs: { general, card_verification, payments, notifications: [{ key, label, type, value, default, options?, min?, max?, unit?, applied }] }, freeMail: { domains[], applied }, updatedAt }" }
 *   patch:
 *     tags: [Admin console]
 *     summary: Save changes (owner) - all or nothing; one audit entry per changed key
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [values], properties: { values: { type: object, example: { codeMinutes: 15 } } } }
 *     responses:
 *       200: { description: "Same as GET plus changed[]" }
 *       400: { description: "VALIDATION_FAILED - details: { key: message }" }
 */
router.get('/settings', getSettings);
router.use('/settings', requirePermission('team'));
router.patch('/settings', updateSettings);

/**
 * @openapi
 * /auth/admin/settings/free-mail:
 *   post:
 *     tags: [Admin console]
 *     summary: Add to free-mail blocklist (owner) - { domain } or { domains[] } for Import list
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: "data: { added[], skipped[], freeMail }" }
 *       400: { description: INVALID_DOMAIN }
 *       409: { description: ALREADY_LISTED }
 * /auth/admin/settings/free-mail/{domain}:
 *   delete:
 *     tags: [Admin console]
 *     summary: Remove from free-mail blocklist (owner)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: domain, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 *       404: { description: NOT_LISTED }
 */
router.post('/settings/free-mail', addFreeMail);
router.delete('/settings/free-mail/:domain', removeFreeMail);

export default router;
