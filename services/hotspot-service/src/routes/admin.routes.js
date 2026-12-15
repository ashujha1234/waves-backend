import { Router } from 'express';

import {
  createRequirement,
  createTag,
  deleteRequirement,
  deleteTag,
  listRequirementsAdmin,
  listTagsAdmin,
  reorderRequirements,
  setRequirementActivities,
  updateRequirement,
  updateTag,
  uploadRequirementIcon,
} from '../controllers/admin.controller.js';
import { attachProviderAccountAdmin, listPayoutAccountsNeedingSupportAdmin } from '../controllers/payoutAccount.controller.js';
import { listHotspotReportsAdmin, reviewHotspotReportAdmin } from '../controllers/report.controller.js';
import {
  cancelHotspotAdmin,
  getHotspotAdmin,
  hotspotsFilters,
  hotspotsStats,
  listHotspotsAdmin,
  messageHost,
  relistHotspot,
  unlistHotspot,
} from '../controllers/adminHotspots.controller.js';
import {
  addCaseNote,
  assignCases,
  caseStats,
  decideCase,
  getCase,
  listCases,
  updateCase,
} from '../controllers/adminReports.controller.js';
import { permissionByPath, requireConsole } from '../middlewares/adminAccess.js';
import { auditRoutes, catalogRules } from '../middlewares/adminAudit.js';
import { authenticate, requireRole } from '../middlewares/authenticate.js';
import { handleUploadErrors, requireFile, uploadIcon } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  reorderSchema,
  requirementActivitiesSchema,
  requirementCreateSchema,
  requirementUpdateSchema,
  tagCreateSchema,
  tagUpdateSchema,
} from '../validators/catalog.validator.js';
import { askHostToFix, getPayoutAccountAdmin, listPayoutAccountsAdmin, pausePayouts, payoutStats, recheckPayoutAccount, resumePayouts } from '../controllers/adminPayouts.controller.js';
import { getPayment, listPayments, paymentsStats, refundPayments, releasePayments } from '../controllers/adminPayments.controller.js';
import { attachProviderAccountSchema } from '../validators/payoutAccount.validator.js';
import { reviewHotspotReportSchema } from '../validators/report.validator.js';

const router = Router();

// Admin accounts are created with POST /auth/admin on auth-service.
// AD-1: console session + role permission (middlewares/adminAccess.js).
router.use(
  authenticate,
  requireRole('admin'),
  requireConsole,
  permissionByPath([
    { prefix: '/requirements', permission: 'catalog' },
    { prefix: '/tags', permission: 'catalog' },
    { prefix: '/payout-accounts', permission: 'payouts', reads: true },
    { prefix: '/hotspot-reports', permission: 'reports' },
    // AD-4: any console role reads; unlist / cancel & refund / message host = reports.
    { prefix: '/hotspots', permission: 'reports' },
    // AD-6: any console role reads; release / refund = payments (owner, finance).
    { prefix: '/payments', permission: 'payments' },
  ]),
  // AD-2: every successful change goes to the audit log.
  auditRoutes('hotspot-service', [
    { method: 'PUT', path: '/requirements/:id/activities', action: 'catalog.requirement_activities', summary: 'Changed activities of a requirement', category: 'catalog', reversible: true, targetType: 'requirement' },
    ...catalogRules('/requirements', 'requirement'),
    ...catalogRules('/tags', 'tag'),
    { method: 'POST', path: '/payout-accounts/:id/attach', action: 'payout_account.attached', summary: (req) => `Attached Razorpay account ${req.body?.accountId ?? ''}`, tone: 'success', category: 'verification', targetType: 'payout_account' },
    { method: 'PATCH', path: '/hotspot-reports/:id', action: 'hotspot_report.decided', summary: (req) => `Marked hotspot report ${req.body?.status ?? ''}`, category: 'moderation', reversible: true, targetType: 'hotspot_report', reasonField: 'adminNote' },
  ])
);

/**
 * @openapi
 * /admin/requirements:
 *   get:
 *     tags: [Requirements]
 *     summary: List requirements, including deactivated ones
 *     description: >
 *       Unlike the public catalog this keeps `activities`, since the mapping is
 *       what an admin screen exists to edit. Pass `hasCustomIcon=false` to list the
 *       rows still wearing the shared placeholder icon.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: isActive, schema: { type: boolean } }
 *       - in: query
 *         name: activitySlug
 *         schema: { type: string, example: football }
 *         description: Rows mapped to this activity slug, plus the universal ones.
 *       - in: query
 *         name: hasCustomIcon
 *         schema: { type: boolean }
 *         description: false lists requirements whose real icon has not been uploaded yet.
 *     responses:
 *       200:
 *         description: Requirements, with their activity mapping
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminRequirementList'
 *       403:
 *         description: Caller is not an admin
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 *   post:
 *     tags: [Requirements]
 *     summary: Create a requirement
 *     description: >
 *       Slug is derived from the label when omitted. Omitting `activities` leaves
 *       the requirement **universal** — it appears under every activity. Map it
 *       with PUT /admin/requirements/{id}/activities or send the entries here.
 *
 *
 *       The icon is **not** set here. A new requirement wears the shared
 *       placeholder until one is uploaded to
 *       POST /admin/requirements/{id}/icon, which can happen at any time.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label]
 *             properties:
 *               label: { type: string, example: 'Shin guards' }
 *               slug: { type: string, example: 'shin-guards' }
 *               activities:
 *                 $ref: '#/components/schemas/RequirementActivities'
 *               sortOrder: { type: integer }
 *               isActive: { type: boolean }
 *           example:
 *             label: Shin guards
 *             slug: shin-guards
 *             activities:
 *               - cricket
 *               - { slug: football, isOptional: true }
 *             sortOrder: 10
 *             isActive: true
 *     responses:
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminRequirementEnvelope'
 *       400:
 *         description: Validation failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Slug already exists
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.get('/requirements', listRequirementsAdmin);
router.post('/requirements', validate(requirementCreateSchema), createRequirement);

/**
 * @openapi
 * /admin/requirements/reorder:
 *   put:
 *     tags: [Requirements]
 *     summary: Set display order
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ReorderRequest'
 *           example:
 *             items:
 *               - { id: PASTE_A_REQUIREMENT_ID, sortOrder: 1 }
 *               - { id: PASTE_ANOTHER_REQUIREMENT_ID, sortOrder: 2 }
 *     responses:
 *       200:
 *         description: Order updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MessageResponse'
 */
router.put('/requirements/reorder', validate(reorderSchema), reorderRequirements);

/**
 * @openapi
 * /admin/requirements/{id}/icon:
 *   post:
 *     tags: [Requirements]
 *     summary: Upload the tile icon
 *     description: >
 *       Stored as `requirement-shin-guards-20260816-124512.png`. JPG, PNG or
 *       WebP, max 2MB.
 *
 *
 *       Every requirement ships wearing a shared grey placeholder, so this can be
 *       run at any point after seeding — one row at a time, whenever the artwork
 *       is ready. Uploading replaces the previous file and deletes it; the
 *       placeholder is never a row's stored icon, so it survives.
 *
 *
 *       `GET /admin/requirements?hasCustomIcon=false` lists what is still
 *       outstanding.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary }
 *     responses:
 *       201:
 *         description: Icon stored; `hasCustomIcon` is now true
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminRequirementEnvelope'
 *       400:
 *         description: Missing file, wrong type, or over 2MB
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Requirement not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.post('/requirements/:id/icon', uploadIcon, handleUploadErrors, requireFile, uploadRequirementIcon);

/**
 * @openapi
 * /admin/requirements/{id}/activities:
 *   put:
 *     tags: [Requirements]
 *     summary: Set which activities a requirement applies to
 *     description: >
 *       Replaces the mapping wholesale — send the full set, not a delta. Values
 *       are Interest **slugs** from user-service (`GET /catalog/interests`), not
 *       ids: the mapping has to survive a reseed of that service, which mints new
 *       ObjectIds but keeps the slugs.
 *
 *
 *       `isOptional` belongs to the pairing, not the requirement: the same Gloves
 *       row is optional for football and required for cricket, so the flag is set
 *       per entry here rather than once on the row.
 *
 *
 *       Send `[]` to mark the requirement **universal**: a water bottle then comes
 *       back for every activity — always as optional, since nothing universal is
 *       worth blocking a hotspot over. That is also what a requirement created
 *       without a mapping does.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [activities]
 *             properties:
 *               activities:
 *                 $ref: '#/components/schemas/RequirementActivities'
 *           example:
 *             activities:
 *               - cricket
 *               - { slug: football, isOptional: true }
 *     responses:
 *       200:
 *         description: Mapping replaced
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminRequirementEnvelope'
 *       400:
 *         description: Unknown shape, or an activity listed twice
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Requirement not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.put(
  '/requirements/:id/activities',
  validate(requirementActivitiesSchema),
  setRequirementActivities
);

/**
 * @openapi
 * /admin/requirements/{id}:
 *   patch:
 *     tags: [Requirements]
 *     summary: Edit a requirement
 *     description: >
 *       Partial — send only what changes. Sending `activities` replaces the whole
 *       mapping, same as the dedicated endpoint. The icon is not editable here;
 *       use POST /admin/requirements/{id}/icon.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             minProperties: 1
 *             properties:
 *               label: { type: string, example: 'Shin guards' }
 *               slug: { type: string, example: 'shin-guards' }
 *               activities:
 *                 $ref: '#/components/schemas/RequirementActivities'
 *               sortOrder: { type: integer }
 *               isActive: { type: boolean }
 *           example:
 *             label: Shin guards
 *             isActive: true
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminRequirementEnvelope'
 *       400:
 *         description: Validation failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Requirements]
 *     summary: Deactivate a requirement
 *     description: 'Soft delete by default; pass ?hard=true to remove the row outright.'
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: hard, schema: { type: boolean, default: false } }
 *     responses:
 *       200:
 *         description: Deactivated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MessageResponse'
 *       204: { description: Hard deleted, no body }
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.patch('/requirements/:id', validate(requirementUpdateSchema), updateRequirement);
router.delete('/requirements/:id', deleteRequirement);

/**
 * @openapi
 * /admin/tags:
 *   get:
 *     tags: [Tags]
 *     summary: The tag moderation queue
 *     description: >
 *       Anything a host types into "+ Add tag" lands here as `pending` and is
 *       **not** suggested to other hosts until it is approved — either by an
 *       admin, or automatically once `usageCount` reaches
 *       `TAG_APPROVAL_THRESHOLD` (default 3).
 *
 *
 *       Defaults to `status=pending`, the list worth working through. Pass an
 *       explicit `status`, or `all=true`, to see the rest.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, approved, rejected] }
 *       - { in: query, name: all, schema: { type: boolean }, description: 'Ignore the pending default' }
 *       - { in: query, name: isActive, schema: { type: boolean } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *     responses:
 *       200:
 *         description: Tags with their moderation state, most-used first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminTagList'
 *       403:
 *         description: Caller is not an admin
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 *   post:
 *     tags: [Tags]
 *     summary: Add a curated tag
 *     description: >
 *       Creates one of the designed chips — born approved, and sorted above
 *       organic tags in the public list regardless of usage. If the phrase already
 *       exists as a pending organic tag it is promoted rather than refused.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label]
 *             properties:
 *               label: { type: string, example: 'All levels' }
 *               slug: { type: string, example: 'all-levels' }
 *           example:
 *             label: All levels
 *             slug: all-levels
 *     responses:
 *       201:
 *         description: Created, or an existing pending tag promoted to approved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminTagEnvelope'
 *       400:
 *         description: Label failed the shape or wordlist check
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.get('/tags', listTagsAdmin);
router.post('/tags', validate(tagCreateSchema), createTag);

/**
 * @openapi
 * /admin/tags/{id}:
 *   patch:
 *     tags: [Tags]
 *     summary: Approve, reject or rename a tag
 *     description: >
 *       `status: approved` publishes it to the suggestion list;
 *       `status: rejected` is **terminal** — the phrase can no longer be written
 *       by hosts at all, which is what stops a removed tag from being recreated by
 *       the next person who types it.
 *
 *
 *       Hotspots already carrying the phrase are left alone either way. Those are
 *       the hosts' own words on their own events; this endpoint governs the
 *       suggestion list, not other people's content.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               label: { type: string }
 *               status: { type: string, enum: [pending, approved, rejected] }
 *               isActive: { type: boolean }
 *           example:
 *             status: approved
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminTagEnvelope'
 *       400:
 *         description: Label failed the shape or wordlist check
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Tags]
 *     summary: Reject and deactivate a tag
 *     description: >
 *       Soft by default; pass `?hard=true` to remove the row outright. Unlike the
 *       requirement equivalent this also sets `rejected`, because a deactivated
 *       tag left `pending` would be promoted back into circulation by the usage
 *       threshold as soon as a few more hosts typed it.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: hard, schema: { type: boolean, default: false } }
 *     responses:
 *       200:
 *         description: Rejected and deactivated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MessageResponse'
 *       204: { description: Hard deleted, no body }
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'

 */
router.patch('/tags/:id', validate(tagUpdateSchema), updateTag);
router.delete('/tags/:id', deleteTag);

/**
 * @openapi
 * /admin/payout-accounts/needs-support:
 *   get:
 *     tags: [Payout accounts]
 *     summary: Host payout accounts waiting on support
 *     description: >
 *       Today one reason — `provider_ref_conflict`: Razorpay refused the create
 *       call because the row's `reference_id` is already in use. In live mode
 *       that means an earlier create for this row succeeded and its response was
 *       lost, so the linked account exists at Razorpay but not in our DB. The host
 *       sees "We're finishing your setup" and cannot resubmit.
 *
 *
 *       To fix: in the Razorpay dashboard (Route → Linked accounts) find the
 *       account by `providerEmail` or `referenceId`, then send its `acc_…` to
 *       `POST /admin/payout-accounts/{id}/attach`. Oldest first.
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200:
 *         description: The queue
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 count: 1
 *                 accounts:
 *                   - id: 6abcadc394608f944d2434cb
 *                     userId: 6a8d451e37f8e007838d33b7
 *                     reason: provider_ref_conflict
 *                     flaggedAt: "2026-10-01T06:35:47.683Z"
 *                     legalName: Anshul Sharma
 *                     email: anshul@gmail.com
 *                     providerEmail: anshul@gmail.com
 *                     referenceId: 6a8d451e37f8e007838d
 *                     lastError: "Razorpay: This code is already in use, please try another."
 *                     createdAt: "2026-10-01T06:35:47.683Z"
 */
router.get('/payout-accounts/needs-support', listPayoutAccountsNeedingSupportAdmin);

/**
 * @openapi
 * /admin/payout-accounts/{id}/attach:
 *   post:
 *     tags: [Payout accounts]
 *     summary: Link the Razorpay account a lost create response left behind
 *     description: >
 *       `id` is our payout account id (from the needs-support list). Razorpay
 *       is asked for `accountId` and must answer with this row's own
 *       `reference_id` — otherwise 409 `reference_mismatch`, so a wrong
 *       account can never be attached. On success the row moves to
 *       `step: account`, the support flag clears, and the host is notified
 *       (`payout_account_setup_resumed`). Their Continue setup then resumes
 *       from the stakeholder call — no second linked account is created.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, example: 6abcadc394608f944d2434cb } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [accountId]
 *             properties:
 *               accountId: { type: string, example: acc_TiCWtU0JWHrXUX, description: Razorpay linked account id }
 *     responses:
 *       200:
 *         description: Attached — the payout account as the app sees it, plus `userId`
 *       400:
 *         description: accountId is not an acc_ id
 *       404:
 *         description: No such payout account (or removed)
 *       409:
 *         description: "`already_attached` (row already has an acc_ id), `attached_elsewhere` (another row holds it — `details.payoutAccountId`), `reference_mismatch` (`details.expected` / `details.found`)"
 *       502:
 *         description: Razorpay could not fetch that account (e.g. it does not exist)
 */
router.post('/payout-accounts/:id/attach', validate(attachProviderAccountSchema), attachProviderAccountAdmin);

// --- Payout accounts console (AD-7) ----------------------------------------------
// Reads and writes need the payouts permission (owner, finance): KYC data.

/**
 * @openapi
 * /admin/payout-accounts/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Payout accounts header numbers
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: "data: { total, active, pending, needsFix, paused }" }
 * /admin/payout-accounts:
 *   get:
 *     tags: [Admin]
 *     summary: Payout accounts list - one row per linked account (a host may have several)
 *     description: >
 *       status active | pending | needs_fix | paused. kyc verified | pending |
 *       failed. nameCheck matches | checking | mismatch | unknown (Razorpay has
 *       no separate name result; read from what it asks to fix). Needs fix first.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [all, active, pending, needs_fix, paused] } }
 *       - { in: query, name: q, schema: { type: string }, description: 'Host name, username, legal name, email, UPI, bank, last 4' }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, host: { userId, name, username, avatarUrl }, legalName, payoutTo: { method, label }, kyc, nameCheck, paidOutMinor, status, accountStatus, isDefault, kycChangedAt, pausedReason, fixRequestedAt }], meta: { page, limit, total, pages, tab, counts }" }
 */
router.get('/payout-accounts/stats', payoutStats);
router.get('/payout-accounts', listPayoutAccountsAdmin);

/**
 * @openapi
 * /admin/payout-accounts/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: Payout account detail - personal, bank/UPI, why KYC failed, timeline, pause, money held for the host
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { ...row, personal: { nameOnPan, pan (last 4 only), phone, email, state, city }, account: { method, holder, accountLast4, ifsc, bankName, vpa, pennyTest: returned|waiting|failed, pendingChange }, failure: { kind, title, detail, fields } | null, timeline, requirements, razorpay, pause, fixRequest, otherAccounts, held: { totalMinor, items: [{ txn, hotspotId, hotspot, amountMinor, status, reason }] }, pauseReasons, actions: { askFix, recheck, pause, resume } }" }
 *       404: { description: PAYOUT_ACCOUNT_NOT_FOUND }
 * /admin/payout-accounts/{id}/ask-fix:
 *   post:
 *     tags: [Admin]
 *     summary: Ask the host to fix their payout details
 *     description: Sends the app's existing payout_account_needs_clarification notification and a Chum Support message (message, or a default naming the issue).
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { message: { type: string, maxLength: 1000 } } }
 *     responses:
 *       200: { description: "data: { fixRequestedAt, supportMessage }" }
 *       409: { description: NOTHING_TO_FIX (account active) }
 * /admin/payout-accounts/{id}/recheck:
 *   post:
 *     tags: [Admin]
 *     summary: Check KYC again - reads the account from Razorpay now (KYC itself is re-run by Razorpay, not from here)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { before, after, changed }" }
 *       409: { description: NOT_SUBMITTED }
 *       502: { description: PROVIDER_ERROR }
 * /admin/payout-accounts/{id}/pause:
 *   post:
 *     tags: [Admin]
 *     summary: Pause payouts to this host (all their accounts)
 *     description: Every unreleased payment on the host's hotspots is held at Razorpay (platform money - "mark settled" blocked) until resumed. Attendees are not affected. The host is not notified; their takings show hold.reason paused.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, maxLength: 300 } } }
 *     responses:
 *       200: { description: "data: { status: paused, accounts, holds }" }
 *       409: { description: ALREADY_PAUSED }
 * /admin/payout-accounts/{id}/resume:
 *   post:
 *     tags: [Admin]
 *     summary: Resume payouts - held money goes out at its normal time (open reports still hold theirs)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { status, accounts, holds }" }
 *       409: { description: NOT_PAUSED }
 */
router.get('/payout-accounts/:id', getPayoutAccountAdmin);
router.post('/payout-accounts/:id/ask-fix', askHostToFix);
router.post('/payout-accounts/:id/recheck', recheckPayoutAccount);
router.post('/payout-accounts/:id/pause', pausePayouts);
router.post('/payout-accounts/:id/resume', resumePayouts);

/**
 * @openapi
 * /admin/hotspot-reports:
 *   get:
 *     tags: [Hotspot reports]
 *     summary: Reported hotspots, most-reported first
 *     description: >
 *       One row per hotspot with its reports underneath, filtered by report
 *       `status` (default `open`). `reasons` carries keys and the labels the
 *       Report screen shows.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, reviewed, dismissed, actioned], default: open } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200:
 *         description: Reported hotspots
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 - hotspotId: 6ae47ba526c947520b5c101f
 *                   hotspot: { name: Football match, startsAt: "2026-11-02T04:30:00.000Z", status: published }
 *                   hostUserId: 6ae47a86f069d9080e7d5e13
 *                   count: 2
 *                   reasons: [{ key: misleading_details, label: Misleading or wrong details }]
 *                   reports: [{ id: 6ae4..., reporterUserId: 6ae4..., reason: misleading_details, reasonLabel: Misleading or wrong details, note: null, status: open }]
 */
router.get('/hotspot-reports', listHotspotReportsAdmin);

/**
 * @openapi
 * /admin/hotspot-reports/{id}:
 *   patch:
 *     tags: [Hotspot reports]
 *     summary: Record the decision on one report
 *     description: Sets `status` and an optional `adminNote`, and stamps who reviewed it and when. Acting on the hotspot itself (cancel, contact the host) is a separate step.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [open, reviewed, dismissed, actioned] }
 *               adminNote: { type: string, maxLength: 500, nullable: true }
 *     responses:
 *       200: { description: Updated report }
 *       400: { description: Validation failed }
 *       404: { description: No such report }
 */
router.patch('/hotspot-reports/:id', validate(reviewHotspotReportSchema), reviewHotspotReportAdmin);


// --- Hotspots (AD-4) ----------------------------------------------------------

/**
 * @openapi
 * /admin/hotspots/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Hotspots KPIs - live now, upcoming (next 30 days), completed this month + collected, reported + money held on them
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: "data: { live, upcoming, upcomingWindowDays, completedThisMonth, collectedThisMonthMinor, reported, heldOnReportedMinor, currency }" }
 * /admin/hotspots/filters:
 *   get:
 *     tags: [Admin]
 *     summary: City and Category dropdown values
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: "data: { cities: [string], categories: [{ id, label, slug, count }] }" }
 * /admin/hotspots:
 *   get:
 *     tags: [Admin]
 *     summary: Hotspots list (drafts never shown)
 *     description: >
 *       status = live | upcoming | completed | cancelled | removed (cancelled by
 *       an admin decision) | reported (open report). listing = visible |
 *       unlisted | removed. payment = none | held | on_hold | released | refunded (on_hold = a report keeps the payout back until every report on the hotspot is closed).
 *       Money in paise (fields ending Minor); price in rupees, 0 = free.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [all, live, upcoming, completed, cancelled, reported] } }
 *       - { in: query, name: q, schema: { type: string }, description: Name, venue, city, activity or hotspot id }
 *       - { in: query, name: city, schema: { type: string } }
 *       - { in: query, name: category, schema: { type: string }, description: Category id, slug or label }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, name, coverUrl, startsAt, endsAt, venue, city, category, activity, host: { userId, name, username, avatarUrl }, joined, capacity, price, collectedMinor, grossCollectedMinor, status, listing, payment, openReports }], meta: { page, limit, total, pages, tab, counts: { all, live, upcoming, completed, cancelled, reported } }" }
 */
router.get('/hotspots/stats', hotspotsStats);
router.get('/hotspots/filters', hotspotsFilters);
router.get('/hotspots', listHotspotsAdmin);

/**
 * @openapi
 * /admin/hotspots/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: Hotspot Detail - facts, attendees (paid, checked in, refund), reports, status / payments / listing, money, host panel, allowed actions
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { id, name, coverUrl, description, startsAt, endsAt, venue, address, city, category, activity, visibility, price, capacity, joined, status, listing, unlisted, payment, money: { collectedMinor, refundedMinor, heldMinor, heldForReportMinor, payments, payoutStatus, payoutReleaseAt (null while on_hold) }, attendees: [{ userId, name, username, avatarUrl, status, joinedAt, paid, paymentStatus, checkedIn (null before start), refund: held|released|refunded|null }], reports, cancellation, host: { userId, name, hosted, rating, payout, hostingSuspension, detailPath }, actions: { cancel, unlist, relist, messageHost } }" }
 *       404: { description: HOTSPOT_NOT_FOUND }
 */
router.get('/hotspots/:id', getHotspotAdmin);

/**
 * @openapi
 * /admin/hotspots/{id}/unlist:
 *   post:
 *     tags: [Admin]
 *     summary: Unlist (reports) - out of feed, recommended, areas and trending; link, attendees and host lists unchanged
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reason: { type: string, maxLength: 500 } } }
 *     responses:
 *       200: { description: "data: { listing: unlisted }" }
 *       409: { description: "ALREADY_UNLISTED, HOTSPOT_CANCELLED" }
 * /admin/hotspots/{id}/relist:
 *   post:
 *     tags: [Admin]
 *     summary: Relist (reports)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { listing: visible }" }
 *       409: { description: NOT_UNLISTED }
 * /admin/hotspots/{id}/cancel:
 *   post:
 *     tags: [Admin]
 *     summary: Cancel and refund everyone (reports)
 *     description: >
 *       The host cancel flow with an admin actor - full refunds, holds and
 *       requests closed, attendees told, group chat read-only. Never counts
 *       toward the host cancel limit. decision admin = strike for the host
 *       (told via account_warning); host_asked = no strike. message replaces
 *       the default note to attendees (written as chum).
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [decision], properties: { decision: { type: string, enum: [admin, host_asked] }, message: { type: string, maxLength: 1000 }, note: { type: string, maxLength: 500 }, notify: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { status, refunded, refundedAmount, refundsFailed, recipients, decision, hostStrikes, strikeSaved }" }
 *       409: { description: "ALREADY_CANCELLED, HOTSPOT_ENDED" }
 * /admin/hotspots/{id}/message-host:
 *   post:
 *     tags: [Admin]
 *     summary: Message host (reports) - lands in the host Help and support chat as Chum Support
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 2000 } } }
 *     responses:
 *       201: { description: "data: { conversationId, messageId }" }
 *       503: { description: DEPENDENCY_UNAVAILABLE }
 */
router.post('/hotspots/:id/unlist', unlistHotspot);
router.post('/hotspots/:id/relist', relistHotspot);
router.post('/hotspots/:id/cancel', cancelHotspotAdmin);
router.post('/hotspots/:id/message-host', messageHost);


// --- Reports as cases (AD-5) ---------------------------------------------------

/**
 * @openapi
 * /admin/hotspot-reports/cases/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Reports header numbers - active cases, high severity, unassigned, mine, with money held
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: "data: { activeCases, highSeverity, unassigned, assignedToMe, withMoneyHeld, reportedHotspots }" }
 * /admin/hotspot-reports/cases:
 *   get:
 *     tags: [Admin]
 *     summary: Reports list - one row per report (case)
 *     description: >
 *       status open | in_review | resolved | dismissed (tab). caseRef R-4401
 *       is the case number. payment = none | held | on_hold | released |
 *       refunded (on_hold = held because a report is open). linkedActive = other
 *       active reports on the same hotspot.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, in_review, resolved, dismissed] } }
 *       - { in: query, name: severity, schema: { type: string, enum: [all, high, medium, low] } }
 *       - { in: query, name: range, schema: { type: string, enum: ['7', '30', '90', all] }, description: Days back; default 30 }
 *       - { in: query, name: hotspotId, schema: { type: string } }
 *       - { in: query, name: assignee, schema: { type: string, enum: [me, unassigned] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, caseRef, hotspot: { id, name, coverUrl }, host: { userId, name }, reason: { key, label }, reporter: { userId, name }, severity, status, outcome, createdAt, ageHours, payment, assignee: { id, name, isMe }, linkedActive }], meta: { page, limit, total, pages, status, counts: { open, in_review, resolved, dismissed } }" }
 */
router.get('/hotspot-reports/cases/stats', caseStats);
router.get('/hotspot-reports/cases', listCases);

/**
 * @openapi
 * /admin/hotspot-reports/cases/assign:
 *   post:
 *     tags: [Admin]
 *     summary: Assign cases to me (reports) - open cases move to in review
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [ids], properties: { ids: { type: array, maxItems: 50, items: { type: string }, description: Case refs or report ids } } }
 *     responses:
 *       200: { description: "data: { assigned: [caseRef], skipped: [{ id, why: closed|not_found|already_yours }] }" }
 */
router.post('/hotspot-reports/cases/assign', assignCases);

/**
 * @openapi
 * /admin/hotspot-reports/cases/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: Report Detail - what the reporter said, reporter, hotspot, host strikes, money, linked reports, case activity, allowed decisions
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string }, description: Case ref (R-4401) or report id }
 *     responses:
 *       200: { description: "data: { id, caseRef, reason, description, severity, status, outcome, createdAt, assignee, reporter: { userId, name, onThisHotspot, attended, paid, hotspotsJoined }, hotspot: { id, name, startsAt, venue, price, joined, capacity, status, ended, unlisted }, host: { userId, name, strikes, hostingSuspended }, money: { collectedMinor, refundedMinor, payment }, evidence: [], evidenceRequest, decision, linked, activity: [{ kind: filed|refiled|assigned|decision|note|notified|severity|reopened|linked, title, meta, byName, at }], actions: { assign, refundRemove, warnKeep, requestEvidence, dismiss, reopen, addNote } }" }
 *       404: { description: REPORT_NOT_FOUND }
 *   patch:
 *     tags: [Admin]
 *     summary: Change severity (reports)
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [severity], properties: { severity: { type: string, enum: [high, medium, low] } } }
 *     responses:
 *       200: { description: "data: { severity }" }
 */
router.get('/hotspot-reports/cases/:id', getCase);
router.patch('/hotspot-reports/cases/:id', updateCase);

/**
 * @openapi
 * /admin/hotspot-reports/cases/{id}/notes:
 *   post:
 *     tags: [Admin]
 *     summary: Internal note on the case (reports) - moderators only, not sent to anyone
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 1000 } } }
 *     responses:
 *       201: { description: "data: { activity }" }
 * /admin/hotspot-reports/cases/{id}/decision:
 *   post:
 *     tags: [Admin]
 *     summary: Decide the case (reports)
 *     description: >
 *       refund_remove { reason (host sees it), strike = true, message? } -
 *       the admin cancel (full refunds, attendees told, chat read-only), and
 *       every other active report on that hotspot is resolved too. After the
 *       hotspot ends (AD-6): every payment still held is refunded (one whose
 *       host share was already released cannot be; payoutAlreadyReleased counts
 *       them) and the hotspot is unlisted; status refunded_unlisted.
 *       warn_keep { reason, title? } - strike + account_warning, listing stays.
 *       request_evidence { message, replyWithin 12h|24h|48h|3d } - message in
 *       the host's Help and support chat, case stays in review.
 *       dismiss { reason, reporterNote? } - reporterNote goes to the reporter's
 *       Help and support chat.
 *       reopen {} - a closed case back to open.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision]
 *             properties:
 *               decision: { type: string, enum: [refund_remove, warn_keep, request_evidence, dismiss, reopen] }
 *               reason: { type: string, maxLength: 500 }
 *               strike: { type: boolean }
 *               message: { type: string, maxLength: 1000 }
 *               title: { type: string, maxLength: 80 }
 *               replyWithin: { type: string, enum: [12h, 24h, 48h, 3d] }
 *               reporterNote: { type: string, maxLength: 1000 }
 *     responses:
 *       200: { description: "data: { status, outcome, ... }" }
 *       409: { description: "CASE_CLOSED, CASE_NOT_CLOSED, HOTSPOT_ENDED, ALREADY_CANCELLED" }
 *       503: { description: DEPENDENCY_UNAVAILABLE }
 */
router.post('/hotspot-reports/cases/:id/notes', addCaseNote);
router.post('/hotspot-reports/cases/:id/decision', decideCase);

// --- Payments & refunds (AD-6) -------------------------------------------------

/**
 * @openapi
 * /admin/payments/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Payments header numbers (paise)
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: "data: { heldInEscrow: { amountMinor, hotspots }, disputed: { amountMinor, hotspots }, refundsToIssue: { amountMinor, attendees }, payoutsQueued: { amountMinor, hosts }, settledThisWeek: { amountMinor, changePercent }, readyToRelease: { amountMinor, hotspots } }" }
 * /admin/payments:
 *   get:
 *     tags: [Admin]
 *     summary: Held and disputed payments - one row (transaction T-8801) per paid hotspot
 *     description: >
 *       status held (report open, hotspot not over, or hold after the hotspot) |
 *       ready (platform-held money, cleared, pay the host) | refunding |
 *       refunded | released. Rows with an open report come first.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [all, held, ready, refunding, refunded, released] } }
 *       - { in: query, name: q, schema: { type: string }, description: Hotspot name, T-number or report R-number }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ txn, hotspot: { id, name, coverUrl, status, endsAt }, host: { userId, name }, amountMinor, attendees, reason: { kind: report|refund_failed|not_ended|hold_window|cleared|admin_refund|hotspot_cancelled|released, label, caseRef, until? }, status, activeReports, actions: { release, refund, partialRefund, blockedBecause, releaseNeedsConfirm } }], meta: { page, limit, total, pages, status, counts, pageTotalMinor }" }
 */
router.get('/payments/stats', paymentsStats);
router.get('/payments', listPayments);

/**
 * @openapi
 * /admin/payments/release:
 *   post:
 *     tags: [Admin]
 *     summary: Release to host (payments) - one or many ("Release all cleared")
 *     description: >
 *       Only after the hotspot ends. Linked-account money - Razorpay hold lifted
 *       now. Platform money - marked as paid to the host (pay by hand). With an
 *       open report the txn is skipped (single txn - 409 REPORT_OPEN) unless
 *       confirmOpenReport is true.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [txns], properties: { txns: { type: array, maxItems: 50, items: { type: string } }, note: { type: string, maxLength: 500 }, confirmOpenReport: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { released: [{ txn, amountMinor, payments, manualPayoutMinor, failed }], skipped: [{ txn, why: not_found|nothing_held|hotspot_not_over|report_open|provider_error }] }" }
 *       409: { description: "single txn: NOTHING_HELD, HOTSPOT_NOT_ENDED, REPORT_OPEN" }
 * /admin/payments/{txn}:
 *   get:
 *     tags: [Admin]
 *     summary: Transaction detail - breakdown, timeline, each attendee payment, linked report and host account
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: txn, required: true, schema: { type: string }, description: T-8801 or hotspot id }
 *     responses:
 *       200: { description: "data: { txn, status, reason, amountMinor, heldSince, hotspot, host, breakdown: { collectedMinor, attendees, eachMinor, processingFeeMinor, chumFeeMinor, chumFeePercent, refundedMinor, dueToHostMinor }, timeline: [{ kind, tone, title, meta, at }], payments: [{ id, providerPaymentId, person, amountMinor, method, status, refundReference, refundFailed }], linked: { reports, hostAccount, hostAccountStatus, paidThrough }, actions }" }
 *       404: { description: PAYMENT_NOT_FOUND }
 * /admin/payments/{txn}/refund:
 *   post:
 *     tags: [Admin]
 *     summary: Refund everyone, or picked people (payments)
 *     description: >
 *       Only after the hotspot ends (before it - cancel the hotspot). Each
 *       person gets the host's price back (the processing fee is not
 *       returned, same as a cancellation) and the hotspot_refunded
 *       notification. paymentIds = the payments[].id from the detail; leave
 *       it out for everyone. Not possible once the host's share was released.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: txn, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, maxLength: 500 }, paymentIds: { type: array, items: { type: string } } } }
 *     responses:
 *       200: { description: "data: { txn, full, refunded, refundedMinor, failed, skipped }" }
 *       409: { description: "HOTSPOT_NOT_ENDED, NOTHING_HELD, NOT_REFUNDABLE, PAYOUT_RELEASED" }
 */
router.post('/payments/release', releasePayments);
router.get('/payments/:txn', getPayment);
router.post('/payments/:txn/refund', refundPayments);

export default router;


