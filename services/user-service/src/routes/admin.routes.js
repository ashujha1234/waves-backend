import { Router } from 'express';

import {
  adminCountries,
  adminDocumentTypes,
  adminIndustries,
  adminInterestCategories,
  adminInterests,
  approveKyc,
  getKycDetail,
  listKycQueue,
  rejectKyc,
  streamKycFile,
  uploadCountryFlag,
  uploadDocumentTypeIcon,
  uploadInterestCategoryImage,
  uploadInterestImage,
} from '../controllers/admin.controller.js';
import {
  adminCreateArticle,
  adminDeleteArticle,
  adminGetTicket,
  adminListArticles,
  adminListTickets,
  adminUpdateArticle,
  adminUpdateTicket,
} from '../controllers/support.controller.js';
import {
  adminApproveSuggestion,
  adminListSuggestions,
  adminRejectSuggestion,
} from '../controllers/interestSuggestion.controller.js';
import {
  adminGetCardReports,
  adminListCardReports,
  adminRemoveCard,
  adminRestoreCard,
  adminReviewCardReport,
} from '../controllers/cardReport.controller.js';
import {
  adminApproveBusinessCheck,
  adminGetBusinessCheck,
  adminListBusinessChecks,
  adminRejectBusinessCheck,
} from '../controllers/businessVerification.controller.js';
import { permissionByPath, requireConsole } from '../middlewares/adminAccess.js';
import { allowCards, cardStats, getCardAdmin, hideCard, listCards, removeCardClaim, suspendCards, unhideCard } from '../controllers/adminCards.controller.js';
import { blockOrganisation, getOrganisation, listOrganisations, mergeOrganisation, organisationStats, renameOrganisation, unblockOrganisation } from '../controllers/adminOrganisations.controller.js';
import { activityStats, approveActivity, listActivities, mergeActivity, rejectActivity, undoActivity } from '../controllers/adminActivities.controller.js';
import { exportData, getBadges, getOverview, globalSearch, listAdminNotifications, markAdminNotificationsRead, markAllAdminNotificationsRead } from '../controllers/adminOverview.controller.js';
import { addNote, assignTicket, escalateTicket, getTicketAdmin, listTickets, replyTicket, setPriority, setTicketStatusAdmin, ticketStats } from '../controllers/adminSupport.controller.js';
import { assignContent, contentStats, decideContent, getContent, listContent } from '../controllers/adminContent.controller.js';
import {
  approveVerification,
  getVerification,
  listVerifications,
  rejectVerification,
  requestClearerPhoto,
  undoVerification,
  verificationStats,
} from '../controllers/adminVerifications.controller.js';
import {
  approveBusiness,
  businessStats,
  getBusiness,
  listBusinesses,
  rejectBusiness,
  removeBusinessBadge,
  requestNewPage,
  undoBusiness,
} from '../controllers/adminBusinesses.controller.js';
import { auditRoutes, catalogRules } from '../middlewares/adminAudit.js';
import {
  banUser,
  getUser,
  listUsers,
  restoreUser,
  suspendHosting,
  usersStats,
  warnUser,
} from '../controllers/adminUsers.controller.js';
import { authenticate, requireRole } from '../middlewares/authenticate.js';
import { handleUploadErrors, requireFile, uploadImage } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  countryCreateSchema,
  countryUpdateSchema,
  documentTypeCreateSchema,
  documentTypeUpdateSchema,
  industryCreateSchema,
  industryUpdateSchema,
  interestCategoryCreateSchema,
  interestCategoryUpdateSchema,
  interestCreateSchema,
  interestUpdateSchema,
  kycRejectSchema,
  suggestionApproveSchema,
  suggestionRejectSchema,
  reorderSchema,
} from '../validators/catalog.validator.js';
import {
  adminTicketUpdateSchema,
  articleCreateSchema,
  articleUpdateSchema,
} from '../validators/support.validator.js';
import {
  businessRejectSchema,
  cardRemoveSchema,
  cardReportReviewSchema,
} from '../validators/card.validator.js';

const router = Router();

// Every route below requires an admin account. Create one with
// POST /auth/admin on auth-service.
// AD-1: console session + role permission (middlewares/adminAccess.js).
// reads: true = GET needs the permission too (ID scans, ticket text).
router.use(
  authenticate,
  requireRole('admin'),
  requireConsole,
  permissionByPath([
    { prefix: '/industries', permission: 'catalog' },
    { prefix: '/countries', permission: 'catalog' },
    { prefix: '/document-types', permission: 'catalog' },
    { prefix: '/interest-categories', permission: 'catalog' },
    { prefix: '/interests', permission: 'catalog' },
    { prefix: '/interest-suggestions', permission: 'catalog' },
    { prefix: '/kyc', permission: 'verification', reads: true },
    { prefix: '/business-verifications', permission: 'verification' },
    { prefix: '/card-reports', permission: 'reports' },
    // AD-11: Cards — every field incl. phone numbers, so reads need it too.
    { prefix: '/cards', permission: 'reports', reads: true },
    { prefix: '/support', permission: 'support', reads: true },
    // AD-3: Users — any console role reads; warn / suspend / ban / restore = enforcement.
    { prefix: '/users', permission: 'enforcement' },
    // AD-8: Content queue — chat messages and reporters are shown, so reads need it too.
    { prefix: '/content', permission: 'reports', reads: true },
    // AD-9: ID verification — scans and birth dates, so reads need it too.
    { prefix: '/verifications', permission: 'verification', reads: true },
    // AD-10: Businesses — owner phone numbers, so reads need it too.
    { prefix: '/businesses', permission: 'verification', reads: true },
    // AD-12: Organisations — any console role reads (no addresses shown); changes = verification.
    { prefix: '/organisations', permission: 'verification' },
    // AD-13: Activities — any console role reads; decisions = catalog.
    { prefix: '/activities', permission: 'catalog' },
    // AD-14: Support tickets — messages and emails, so reads need it too.
    { prefix: '/tickets', permission: 'support', reads: true },
    // AD-15: every console role; each block / export area checks its own permission.
    { prefix: '/overview', permission: 'any' },
    { prefix: '/badges', permission: 'any' },
    { prefix: '/notifications', permission: 'any' },
    { prefix: '/search', permission: 'any' },
    { prefix: '/export', permission: 'any' },
  ]),
  // AD-2: every successful change goes to the audit log.
  auditRoutes('user-service', [
    ...catalogRules('/industries', 'industry'),
    ...catalogRules('/countries', 'country'),
    ...catalogRules('/document-types', 'document type'),
    ...catalogRules('/interest-categories', 'interest category'),
    ...catalogRules('/interests', 'interest'),
    { method: 'POST', path: '/kyc/:id/approve', action: 'kyc.approved', summary: 'Approved ID verification', tone: 'success', category: 'verification', reversible: true, targetType: 'kyc' },
    { method: 'POST', path: '/kyc/:id/reject', action: 'kyc.rejected', summary: 'Rejected ID verification', tone: 'danger', category: 'verification', reversible: true, targetType: 'kyc', reasonField: 'reason' },
    { method: 'POST', path: '/business-verifications/:id/approve', action: 'business.approved', summary: 'Approved business', tone: 'success', category: 'verification', reversible: true, targetType: 'business' },
    { method: 'POST', path: '/business-verifications/:id/reject', action: 'business.rejected', summary: 'Rejected business (asked for changes)', tone: 'danger', category: 'verification', reversible: true, targetType: 'business', reasonField: 'note' },
    { method: 'POST', path: '/interest-suggestions/:id/approve', action: 'activity.approved', summary: (req) => (req.body?.interestId ? 'Merged activity request into an existing activity' : 'Approved activity request'), tone: 'success', category: 'catalog', targetType: 'activity' },
    { method: 'POST', path: '/interest-suggestions/:id/reject', action: 'activity.rejected', summary: 'Rejected activity request', tone: 'danger', category: 'catalog', targetType: 'activity', reasonField: 'note' },
    { method: 'PATCH', path: '/card-reports/:id', action: 'card_report.decided', summary: (req) => (req.body?.status === 'dismissed' ? 'Dismissed card report' : 'Actioned card report'), category: 'moderation', reversible: true, targetType: 'card_report', reasonField: 'reviewNote' },
    { method: 'POST', path: '/cards/:slug/remove', action: 'card.removed', summary: 'Removed card', tone: 'danger', category: 'moderation', reversible: true, targetType: 'card', reasonField: 'reason' },
    { method: 'POST', path: '/cards/:slug/restore', action: 'card.restored', summary: 'Restored card', tone: 'success', category: 'moderation', reversible: true, targetType: 'card' },
    { method: 'POST', path: '/support/articles', action: 'help_article.added', summary: (req) => `Added help article "${req.body?.title ?? ''}"`, category: 'support', reversible: true, targetType: 'help_article' },
    { method: 'PATCH', path: '/support/articles/:id', action: 'help_article.edited', summary: 'Edited help article', category: 'support', reversible: true, targetType: 'help_article' },
    { method: 'DELETE', path: '/support/articles/:id', action: 'help_article.deleted', summary: 'Deleted help article', tone: 'danger', category: 'support', targetType: 'help_article' },
    { method: 'PATCH', path: '/support/tickets/:id', action: 'ticket.updated', summary: (req) => (req.body?.status ? `Ticket status → ${String(req.body.status).replace(/_/g, ' ')}` : 'Updated ticket note'), category: 'support', reversible: true, targetType: 'ticket' },
  ])
);

/**
 * @openapi
 * /admin/industries:
 *   get:
 *     tags: [Admin Catalog]
 *     summary: List industries, including deactivated ones
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: isActive
 *         schema: { type: boolean }
 *     responses:
 *       200: { description: Industries }
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Create an industry
 *     description: Slug is derived from the label when omitted.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label]
 *             properties:
 *               label: { type: string, example: 'Technology' }
 *               slug: { type: string, example: 'technology' }
 *               sortOrder: { type: integer }
 *               isActive: { type: boolean }
 *     responses:
 *       201: { description: Created }
 *       409: { description: Slug already exists }
 */
router.get('/industries', adminIndustries.list);
router.post('/industries', validate(industryCreateSchema), adminIndustries.create);

/**
 * @openapi
 * /admin/industries/reorder:
 *   put:
 *     tags: [Admin Catalog]
 *     summary: Set display order
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ReorderRequest'
 *     responses:
 *       200: { description: Order updated }
 */
router.put('/industries/reorder', validate(reorderSchema), adminIndustries.reorder);

/**
 * @openapi
 * /admin/industries/{id}:
 *   patch:
 *     tags: [Admin Catalog]
 *     summary: Edit an industry
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Updated }
 *       404: { description: Not found }
 *   delete:
 *     tags: [Admin Catalog]
 *     summary: Deactivate an industry
 *     description: >
 *       Soft delete by default — hard-deleting a catalog row would leave
 *       dangling references on every profile that selected it. Pass
 *       `?hard=true` to remove the row outright.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: hard
 *         schema: { type: boolean, default: false }
 *     responses:
 *       200: { description: Deactivated }
 *       204: { description: Hard deleted }
 *       404: { description: Not found }
 */
router.patch('/industries/:id', validate(industryUpdateSchema), adminIndustries.update);
router.delete('/industries/:id', adminIndustries.remove);

/**
 * @openapi
 * /admin/countries:
 *   get:
 *     tags: [Admin Catalog]
 *     summary: List countries
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: Countries }
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Create a country
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code, name]
 *             properties:
 *               code: { type: string, example: 'IN', description: 'ISO 3166-1 alpha-2' }
 *               name: { type: string, example: 'India' }
 *               flagEmoji: { type: string, example: '🇮🇳' }
 *               dialCode: { type: string, example: '+91' }
 *               sortOrder: { type: integer }
 *     responses:
 *       201: { description: Created }
 */
router.get('/countries', adminCountries.list);
router.post('/countries', validate(countryCreateSchema), adminCountries.create);
router.put('/countries/reorder', validate(reorderSchema), adminCountries.reorder);

/**
 * @openapi
 * /admin/countries/{id}/flag:
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Upload a flag image
 *     description: >
 *       Optional — `flagEmoji` alone renders fine. Use this when the design
 *       calls for real artwork. Stored as `flag-in-india-20260816-104512.png`.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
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
 *       201: { description: Flag stored }
 */
router.post('/countries/:id/flag', uploadImage, handleUploadErrors, requireFile, uploadCountryFlag);
router.patch('/countries/:id', validate(countryUpdateSchema), adminCountries.update);
router.delete('/countries/:id', adminCountries.remove);

/**
 * @openapi
 * /admin/document-types:
 *   get:
 *     tags: [Admin Catalog]
 *     summary: List accepted identity documents
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: country
 *         schema: { type: string, example: 'IN' }
 *     responses:
 *       200: { description: Document types }
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Add a document type to a country
 *     description: >
 *       Slugs are unique per country, not globally — "national-id" exists in
 *       many countries. Set `requiresBackSide` for cards that need both faces.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [countryCode, label]
 *             properties:
 *               countryCode: { type: string, example: 'IN' }
 *               label: { type: string, example: 'Aadhaar Card' }
 *               slug: { type: string, example: 'aadhaar' }
 *               isMandatory: { type: boolean }
 *               requiresBackSide: { type: boolean }
 *               sortOrder: { type: integer }
 *     responses:
 *       201: { description: Created }
 */
router.get('/document-types', adminDocumentTypes.list);
router.post('/document-types', validate(documentTypeCreateSchema), adminDocumentTypes.create);
router.put('/document-types/reorder', validate(reorderSchema), adminDocumentTypes.reorder);

/**
 * @openapi
 * /admin/document-types/{id}/icon:
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Upload the tile icon for a document type
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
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
 *       201: { description: Icon stored }
 */
router.post(
  '/document-types/:id/icon',
  uploadImage,
  handleUploadErrors,
  requireFile,
  uploadDocumentTypeIcon
);
router.patch('/document-types/:id', validate(documentTypeUpdateSchema), adminDocumentTypes.update);
router.delete('/document-types/:id', adminDocumentTypes.remove);

/**
 * @openapi
 * /admin/interest-categories:
 *   get:
 *     tags: [Admin Catalog]
 *     summary: List interest categories
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: Categories }
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Create an interest category
 *     description: >
 *       Categories are their own collection rather than a string field on
 *       Interest, because the sections need a stable display order.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label]
 *             properties:
 *               label: { type: string, example: 'Music' }
 *               sortOrder: { type: integer, example: 1 }
 *     responses:
 *       201: { description: Created }
 */
router.get('/interest-categories', adminInterestCategories.list);
router.post(
  '/interest-categories',
  validate(interestCategoryCreateSchema),
  adminInterestCategories.create
);
router.put('/interest-categories/reorder', validate(reorderSchema), adminInterestCategories.reorder);
router.patch(
  '/interest-categories/:id',
  validate(interestCategoryUpdateSchema),
  adminInterestCategories.update
);
router.delete('/interest-categories/:id', adminInterestCategories.remove);

/**
 * @openapi
 * /admin/interest-categories/{id}/image:
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Upload the category tile artwork
 *     description: >
 *       Step 5 selects categories, so this is the picture the user actually
 *       taps. Stored as `interest-category-music-20260816-104512.jpg` under
 *       uploads/public/interests. JPG, PNG or WebP, max 2MB.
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
 *       201: { description: Image stored }
 *       404: { description: Category not found }
 */
router.post(
  '/interest-categories/:id/image',
  uploadImage,
  handleUploadErrors,
  requireFile,
  uploadInterestCategoryImage
);

/**
 * @openapi
 * /admin/interests:
 *   get:
 *     tags: [Admin Catalog]
 *     summary: List interests
 *     security: [{ adminAuth: [] }]
 *     responses:
 *       200: { description: Interests }
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Create an interest
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label, category]
 *             properties:
 *               label: { type: string, example: 'Hip-Hop' }
 *               category: { type: string, description: 'InterestCategory id' }
 *               sortOrder: { type: integer }
 *     responses:
 *       201: { description: Created }
 */
router.get('/interests', adminInterests.list);
router.post('/interests', validate(interestCreateSchema), adminInterests.create);
router.put('/interests/reorder', validate(reorderSchema), adminInterests.reorder);

/**
 * @openapi
 * /admin/interests/{id}/image:
 *   post:
 *     tags: [Admin Catalog]
 *     summary: Upload the background image for an interest tile
 *     description: Stored as `interest-hip-hop-20260816-104512.png` under uploads/public/interests.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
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
 *       201: { description: Image stored }
 *       404: { description: Interest not found }
 */
router.post('/interests/:id/image', uploadImage, handleUploadErrors, requireFile, uploadInterestImage);
router.patch('/interests/:id', validate(interestUpdateSchema), adminInterests.update);
router.delete('/interests/:id', adminInterests.remove);

/**
 * @openapi
 * /admin/kyc:
 *   get:
 *     tags: [Admin KYC]
 *     summary: Review queue
 *     description: Oldest submission first, with the submitting user's name attached.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [draft, pending, in_review, verified, rejected, all], default: pending }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200: { description: Queue page }
 *       403: { description: Caller is not an admin }
 */
router.get('/kyc', listKycQueue);

/**
 * @openapi
 * /admin/kyc/{id}:
 *   get:
 *     tags: [Admin KYC]
 *     summary: Open a document for review
 *     description: >
 *       Returns a `fileUrl` that is signed and expires within minutes, so a link
 *       copied out of an admin console does not become a permanent leak of
 *       someone's identity document. Opening a pending document marks it
 *       in_review so two admins do not work the same one.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Document metadata plus a signed link }
 *       404: { description: Not found }
 */
router.get('/kyc/:id', getKycDetail);

/**
 * @openapi
 * /admin/kyc/{id}/file:
 *   get:
 *     tags: [Admin KYC]
 *     summary: Stream the scan
 *     description: >
 *       Requires an admin bearer token **and** a valid unexpired signature. The
 *       token alone is not enough and the signature alone is not enough, so
 *       neither a leaked link nor a stolen session exposes the file on its own.
 *       Responses are sent with `Cache-Control: no-store`.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: expires
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: signature
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: File bytes }
 *       403: { description: Link invalid or expired }
 */
router.get('/kyc/:id/file', streamKycFile);

/**
 * @openapi
 * /admin/kyc/{id}/approve:
 *   post:
 *     tags: [Admin KYC]
 *     summary: Approve a document
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Marked verified }
 */
router.post('/kyc/:id/approve', approveKyc);

/**
 * @openapi
 * /admin/kyc/{id}/reject:
 *   post:
 *     tags: [Admin KYC]
 *     summary: Reject a document
 *     description: The reason is surfaced to the user on GET /users/me/kyc, so make it actionable.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, example: 'Photo is blurred, upload a clearer scan' }
 *     responses:
 *       200: { description: Marked rejected }
 */
router.post('/kyc/:id/reject', validate(kycRejectSchema), rejectKyc);

// --- business verification (BE-6) ------------------------------------------
/**
 * @openapi
 * /admin/business-verifications:
 *   get:
 *     tags: [Admin]
 *     summary: Business-card check queue, oldest first (BE-6)
 *     description: >
 *       Open the link, check the business name and phone are on it, then approve
 *       or send back with a note. status = pending (default) | approved |
 *       needs_changes | superseded | closed | all.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, default: pending } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: "data: [{ id, businessName, phone, link, reason, status, note, createdAt, card: { id, title, company, photoUrl, verified, expiresAt }, user: { userId, fullName, username } }], meta" }
 * /admin/business-verifications/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: One request (BE-6)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The request }
 *       404: { description: Not found }
 * /admin/business-verifications/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Approve — Verified business for one year (BE-6)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Approved; owner gets card_business_verified }
 *       409: { description: NOT_PENDING or CARD_GONE }
 * /admin/business-verifications/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Send back with a note — "We couldn't verify …" (BE-6)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [note]
 *             properties:
 *               note: { type: string, example: "The phone number on your page doesn't match +91 98200 12345." }
 *     responses:
 *       200: { description: needs_changes; owner gets card_business_needs_changes }
 *       409: { description: NOT_PENDING or CARD_GONE }
 */
router.get('/business-verifications', adminListBusinessChecks);
router.get('/business-verifications/:id', adminGetBusinessCheck);
router.post('/business-verifications/:id/approve', adminApproveBusinessCheck);
router.post('/business-verifications/:id/reject', validate(businessRejectSchema), adminRejectBusinessCheck);

// --- activity suggestions (BE-12) ------------------------------------------

/**
 * @openapi
 * /admin/interest-suggestions:
 *   get:
 *     tags: [Admin]
 *     summary: Activities people typed, most asked first (BE-12)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, merged, rejected, all], default: pending } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: "data: [{ id, label, category, requests, status, sameAs (catalog near match) }]" }
 * /admin/interest-suggestions/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Add to the catalog, or merge into an existing activity (BE-12)
 *     description: >
 *       label / slug / sortOrder to add (label defaults to the suggestion), or
 *       interestId to merge. Waiting General cards point at the activity at
 *       once; everyone who asked gets card_activity_approved.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               label: { type: string }
 *               slug: { type: string }
 *               sortOrder: { type: integer }
 *               interestId: { type: string }
 *     responses:
 *       200: { description: "The suggestion, interest, cardsUpdated" }
 *       409: { description: NOT_PENDING or SLUG_TAKEN }
 * /admin/interest-suggestions/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Not added (BE-12) - askers get card_activity_rejected with the note
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [note], properties: { note: { type: string } } }
 *     responses:
 *       200: { description: The suggestion }
 *       409: { description: NOT_PENDING }
 */
router.get('/interest-suggestions', adminListSuggestions);
router.post('/interest-suggestions/:id/approve', validate(suggestionApproveSchema), adminApproveSuggestion);
router.post('/interest-suggestions/:id/reject', validate(suggestionRejectSchema), adminRejectSuggestion);

// --- card reports (BE-9) ----------------------------------------------------

/**
 * @openapi
 * /admin/card-reports:
 *   get:
 *     tags: [Admin]
 *     summary: Reported cards, grouped by card, busiest first (BE-9)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, actioned, dismissed, all], default: open } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: "data: [{ slug, reports, reasons, firstReportedAt, lastReportedAt, owner, card }]" }
 * /admin/card-reports/cards/{slug}:
 *   get:
 *     tags: [Admin]
 *     summary: One card now, with every report and what each reporter saw (BE-9)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { slug, owner, card, reports: [{ id, reason, note, snapshot, status, reporterId, createdAt }] }" }
 *       404: { description: No reports for that card }
 * /admin/card-reports/{id}:
 *   patch:
 *     tags: [Admin]
 *     summary: Action or dismiss one report (BE-9)
 *     security:
 *       - bearerAuth: []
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
 *               status: { type: string, enum: [actioned, dismissed] }
 *               reviewNote: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: The report }
 *       404: { description: Report not found }
 * /admin/cards/{slug}/remove:
 *   post:
 *     tags: [Admin]
 *     summary: Take a card down (BE-9)
 *     description: >
 *       Own card - switched off and locked (owner sees it with moderation, gets
 *       card_removed with the reason, cannot switch it on). Team card - ends for
 *       that member. Open reports on it become actioned.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 300 } } }
 *     responses:
 *       200: { description: Removed }
 *       404: { description: Card not found }
 *       409: { description: ALREADY_REMOVED }
 * /admin/cards/{slug}/restore:
 *   post:
 *     tags: [Admin]
 *     summary: Undo a removal - the card comes back archived (BE-9)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Unlocked; owner gets card_restored }
 *       409: { description: NOT_REMOVED or NOT_RESTORABLE (team card) }
 */
router.get('/card-reports', adminListCardReports);
router.get('/card-reports/cards/:slug', adminGetCardReports);
router.patch('/card-reports/:id', validate(cardReportReviewSchema), adminReviewCardReport);
router.post('/cards/:slug/remove', validate(cardRemoveSchema), adminRemoveCard);
router.post('/cards/:slug/restore', adminRestoreCard);

// --- support --------------------------------------------------------------
// The help articles behind Help & support, and the ticket queue that Email us
// and Report a problem feed. Same admin guard as everything above.

/**
 * @openapi
 * /admin/support/articles:
 *   get:
 *     tags: [Admin Support]
 *     summary: Every help article, drafts included
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: published, schema: { type: boolean } }
 *     responses:
 *       200:
 *         description: Articles, in display order
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminHelpArticleList'
 *       403:
 *         description: Caller is not an admin
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   post:
 *     tags: [Admin Support]
 *     summary: Create a help article
 *     description: The slug is derived from the title when omitted. `popular` puts it in POPULAR TOPICS, sorted by `order`.
 *     security: [{ adminAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/HelpArticleCreateRequest'
 *     responses:
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminHelpArticleResponse'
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
router.get('/support/articles', adminListArticles);
router.post('/support/articles', validate(articleCreateSchema), adminCreateArticle);

/**
 * @openapi
 * /admin/support/articles/{id}:
 *   patch:
 *     tags: [Admin Support]
 *     summary: Edit a help article
 *     description: "`published: false` takes it down reversibly."
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/HelpArticleUpdateRequest'
 *     responses:
 *       200:
 *         description: Saved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminHelpArticleResponse'
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Admin Support]
 *     summary: Delete a help article for good
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       204:
 *         description: Gone
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.patch('/support/articles/:id', validate(articleUpdateSchema), adminUpdateArticle);
router.delete('/support/articles/:id', adminDeleteArticle);

/**
 * @openapi
 * /admin/support/tickets:
 *   get:
 *     tags: [Admin Support]
 *     summary: The support queue
 *     description: >
 *       Oldest first, because the oldest unanswered ticket is the one breaking the
 *       "2-3 working days" promise. `status` defaults to `open`; `all` lists every
 *       ticket. Includes `internalNote`, `statusHistory` and the user's name.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [open, in_progress, waiting_on_user, resolved, closed, all], default: open }
 *       - { in: query, name: kind, schema: { type: string, enum: [email, report] } }
 *       - { in: query, name: userId, schema: { type: string } }
 *       - { in: query, name: ref, schema: { type: string }, example: SP-1001 }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: Queue page
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminSupportTicketPage'
 *       403:
 *         description: Caller is not an admin
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/support/tickets', adminListTickets);

/**
 * @openapi
 * /admin/support/tickets/{id}:
 *   get:
 *     tags: [Admin Support]
 *     summary: One ticket, with the internal note and status history
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The ticket
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminSupportTicketResponse'
 *       404:
 *         description: Not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   patch:
 *     tags: [Admin Support]
 *     summary: Change a ticket's status and/or internal note
 *     description: >
 *       Every status change is appended to `statusHistory` with who made it.
 *       `resolved` / `closed` stamp `resolvedAt`; moving back clears it. The
 *       internal note is never shown to the user.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AdminSupportTicketUpdateRequest'
 *     responses:
 *       200:
 *         description: Saved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminSupportTicketResponse'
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
 */
router.get('/support/tickets/:id', adminGetTicket);
router.patch('/support/tickets/:id', validate(adminTicketUpdateSchema), adminUpdateTicket);


// --- Users (AD-3) -------------------------------------------------------------

/**
 * @openapi
 * /admin/users/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Users KPIs - total, joined this week, ID verified, hosts (with payouts), flagged, suspended
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { total, joinedThisWeek, idVerified, idVerifiedPercent, hosts, hostsWithPayouts, flagged, suspended, suspendedThisWeek, partial }" }
 * /admin/users:
 *   get:
 *     tags: [Admin]
 *     summary: Users list
 *     description: >
 *       status = active | suspended (hosting) | banned. flagged = open reports
 *       against them (hotspots they host, their cards, their posts). hotspots
 *       null when hotspot-service did not answer (meta.partial true).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [all, hosts, verified, flagged, suspended] } }
 *       - { in: query, name: q, schema: { type: string }, description: Name or @username }
 *       - { in: query, name: joined, schema: { type: integer, enum: [7, 30, 90] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ userId, name, username, avatarUrl, city, cards, hotspots, idCheck: verified|in_review|rejected|not_started, status, strikes, flagged, openReports, businessOwner, joinedAt }], meta: { page, limit, total, pages, tab, partial }" }
 */
router.get('/users/stats', usersStats);
router.get('/users', listUsers);

/**
 * @openapi
 * /admin/users/{userId}:
 *   get:
 *     tags: [Admin]
 *     summary: User Detail - profile, stats, reports against, recent hotspots, trust signals, moderation history, allowed actions
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, name, username, avatarUrl, email, phone (masked), city, joinedAt, lastLoginAt, hostSince, status, strikes, idCheck, businessOwner, isAdmin, suspension, ban, stats, reports: [{ id, source: hotspot|card, about, aboutId, reason, outcome, createdAt }], recentHotspots, trust, history: [{ kind, title, reason, at }], actions: { warn, suspendHosting, ban, restore } }" }
 *       404: { description: USER_NOT_FOUND }
 */
router.get('/users/:userId', getUser);

/**
 * @openapi
 * /admin/users/{userId}/warn:
 *   post:
 *     tags: [Admin]
 *     summary: Send a warning (enforcement) - strike +1, the user is notified with the reason
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 500 } } }
 *     responses:
 *       200: { description: "data: { strikes }" }
 *       409: { description: "CANNOT_ACT_ON_SELF, TARGET_IS_ADMIN, ACCOUNT_BANNED" }
 * /admin/users/{userId}/suspend-hosting:
 *   post:
 *     tags: [Admin]
 *     summary: Suspend hosting (enforcement) - 7 / 30 days or until reviewed (days null)
 *     description: >
 *       New hotspots, publishing and duplicating a published one answer 403
 *       details.reason hosting_suspended; GET /hotspots/me/posting-status shows
 *       canPost false, blockReason hosting_suspended. Published hotspots stay.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { days: { type: integer, enum: [7, 30], nullable: true }, reason: { type: string } } }
 *     responses:
 *       200: { description: Suspended }
 * /admin/users/{userId}/ban:
 *   post:
 *     tags: [Admin]
 *     summary: Ban account (enforcement) - sign-in refused (ACCOUNT_DISABLED), sessions end
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string } } }
 *     responses:
 *       200: { description: Banned }
 *       409: { description: "ALREADY_BANNED, TARGET_IS_ADMIN" }
 * /admin/users/{userId}/restore:
 *   post:
 *     tags: [Admin]
 *     summary: Restore (enforcement) - lifts hosting suspension and ban
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { reason: { type: string } } }
 *     responses:
 *       200: { description: Restored }
 *       409: { description: NOTHING_TO_RESTORE }
 */
router.post('/users/:userId/warn', warnUser);
router.post('/users/:userId/suspend-hosting', suspendHosting);
router.post('/users/:userId/ban', banUser);
router.post('/users/:userId/restore', restoreUser);

// --- AD-8 Content: reported posts, comments, chats and cards in one queue ---------

/**
 * @openapi
 * /admin/content/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Content queue numbers (page header, sidebar badge)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { open, unassigned, inReview, highSeverityOpen, openByType: { post, comment, story, chat, card }, oldestOpenHours, removedLast7Days, decidedLast7Days, unavailable: [feed|chat|cards] }" }
 * /admin/content:
 *   get:
 *     tags: [Admin]
 *     summary: Content queue - every reported post, comment, chat and card
 *     description: >
 *       One row per reported thing (all its reports together). Ids: post-<id>,
 *       comment-<id>, chat-<conversationId>-<userId> (a person reported in a 1:1),
 *       group-<conversationId>, card-<slug>. Stories cannot be reported in the
 *       app yet, so story is always 0. Closed cases from the last closedDays
 *       (default 90). meta.counts follows every filter except type (the tabs).
 *       meta.unavailable names a source that did not answer; its rows are missing.
 *       Open/in-review first, then severity, then newest (sort=newest = newest only).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: type, schema: { type: string, enum: [all, post, comment, story, chat, card] } }
 *       - { in: query, name: status, schema: { type: string }, description: "all (default) | open | in_review | removed | resolved | dismissed | closed, or a comma list" }
 *       - { in: query, name: reason, schema: { type: string }, description: Reason code or label }
 *       - { in: query, name: severity, schema: { type: string, enum: [high, medium, low] } }
 *       - { in: query, name: assignee, schema: { type: string }, description: "me | unassigned | <admin user id>" }
 *       - { in: query, name: q, schema: { type: string }, description: Title, text, author, recipient, reason }
 *       - { in: query, name: sort, schema: { type: string, enum: [priority, newest] } }
 *       - { in: query, name: closedDays, schema: { type: integer, maximum: 365 } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, type: post|comment|chat|card, chatKind: person|group, title, subtitle, body, thumbnailUrl, author: { userId, name, username, avatarUrl }, recipient, reason, reasonLabel, reasons: [{ code, label }], reports, totalReports, status: open|in_review|removed|resolved|dismissed, severity: high|medium|low, assignee: { id, name }, firstReportedAt, lastReportedAt, ageHours, decision: removed|warned|dismissed, decidedAt, decidedBy, note, exists, removed, actions: { remove, warn, dismiss, assign, reopen } }], meta: { page, limit, total, totalPages, counts: { all, post, comment, story, chat, card }, reasons: [{ code, label }], unavailable }" }
 */
router.get('/content/stats', contentStats);
router.get('/content', listContent);

/**
 * @openapi
 * /admin/content/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: One reported item - the content, every report, the author's standing
 *     description: >
 *       preview by type. post: { body, media: [{ type, url, thumbnailUrl }], visibility, category, location, createdAt, status, removalReason }.
 *       comment: { body, createdAt, status, post: { id, body } }.
 *       chat: { chatKind, conversation, messagesShown, messages: [{ id, sender, kind, text, attachments, createdAt }] } -
 *       the reported person's latest 20 messages in that 1:1, or the group's latest 20.
 *       card: { seen (what the newest reporter saw), now (the card today) }.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { ...list row, preview, reportDetails: [{ id, reporter: { userId, name, username, avatarUrl }, reason, reasonLabel, said, status: open|closed, decision, createdAt }], authorStanding: { strikes, hostingSuspended, banned } }" }
 *       404: { description: CASE_NOT_FOUND }
 *       503: { description: SOURCE_UNAVAILABLE }
 * /admin/content/{id}/assign:
 *   post:
 *     tags: [Admin]
 *     summary: Take an open report (status becomes in_review)
 *     description: No body = assign to me. { assigneeId } = someone else. { assigneeId null } = unassign.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { assigneeId: { type: string, nullable: true } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: CASE_CLOSED }
 * /admin/content/{id}/decision:
 *   post:
 *     tags: [Admin]
 *     summary: Remove, warn the author, dismiss, or reopen
 *     description: >
 *       remove = take the post / comment / card down (a chat cannot be removed: 409 CANNOT_REMOVE).
 *       warn = keep it and add a strike to the author (account_warning notification; the 3-strike rule applies).
 *       dismiss = keep it. reopen = put the last decision's reports back to open and undo a removal
 *       (a removed team card stays gone; a strike stays). Every decision is in the audit log.
 *     security: [{ bearerAuth: [] }]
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
 *               decision: { type: string, enum: [remove, warn, dismiss, reopen] }
 *               note: { type: string, maxLength: 500, description: "Optional. On remove, a card owner is told this reason." }
 *     responses:
 *       200: { description: "data: { ...list row, strike: { strikes, autoSuspended }, restored }" }
 *       409: { description: "CASE_CLOSED | CASE_OPEN | CANNOT_REMOVE | ALREADY_REMOVED" }
 */
router.get('/content/:id', getContent);
router.post('/content/:id/assign', assignContent);
router.post('/content/:id/decision', decideContent);

// --- AD-9 Identity verification: whole submissions (front + back together) -------

/**
 * @openapi
 * /admin/verifications/stats:
 *   get:
 *     tags: [Admin]
 *     summary: ID verification numbers (header, sidebar badge)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { waiting, waitingForUser, overdue, approved, rejected, approvedLast7Days, rejectedLast7Days, averageWaitHours, overdueAfterHours }" }
 * /admin/verifications:
 *   get:
 *     tags: [Admin]
 *     summary: ID verification queue - one row per submission (front + back)
 *     description: >
 *       waiting = pending / in review, one side decided and the other not, or a
 *       clearer photo was asked for and the user has not uploaded again.
 *       The app takes no selfie: selfieMatch is always null. Waiting is oldest
 *       first; approved / rejected newest decision first. meta.counts = all tabs
 *       after q / document / flag.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [waiting, approved, rejected] } }
 *       - { in: query, name: q, schema: { type: string }, description: "Name, @username, IDV ref, document" }
 *       - { in: query, name: document, schema: { type: string }, description: "Document type slug: aadhaar, passport, ..." }
 *       - { in: query, name: flag, schema: { type: string, enum: [possible_duplicate, under_age, no_birth_date, missing_back, half_approved, clearer_photo_asked, over_24h] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, ref (IDV-xxxxxx), user: { userId, name, username, avatarUrl }, document: { countryCode, country, type, label, sides, requiresBackSide }, submittedAt, submittedHours, status: waiting|approved|rejected, retakeRequested, partlyApproved, selfieMatch: null, age, minimumAge, missingBack, lookalikes: [{ userId, username }], reviewedBy: { id, name }, reviewedAt, rejectionReason, retakeNote, flags: [{ key, label }], actions: { approve, reject, askClearerPhoto, undo } }], meta: { page, limit, total, totalPages, counts: { waiting, approved, rejected }, tab }" }
 */
router.get('/verifications/stats', verificationStats);
router.get('/verifications', listVerifications);

/**
 * @openapi
 * /admin/verifications/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: One ID submission - scans, checks, profile
 *     description: >
 *       files[].url is signed for a few minutes and also needs the console token
 *       (fetch it as a blob). Opening this does not lock the user's upload.
 *       checks: face (not available, no selfie), name (by eye), age (profile birth
 *       date vs the minimumAge setting), document, duplicates (verified accounts
 *       with the same name and birth date).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string }, description: The submission id (front side) }
 *     responses:
 *       200: { description: "data: { ...list row, files: [{ side, mimeType, sizeBytes, url }], checks: [{ key, label, value, tone: success|warning|danger|neutral }], profile: { fullName, displayName, dateOfBirth, city, joinedAt }, document, privacy }" }
 *       404: { description: VERIFICATION_NOT_FOUND }
 * /admin/verifications/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Approve (every side). The user gets kyc_verified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: ALREADY_DECIDED }
 * /admin/verifications/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Reject with a reason. The user gets kyc_rejected with the reason and can upload again.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 500 } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: ALREADY_DECIDED }
 * /admin/verifications/{id}/request-photo:
 *   post:
 *     tags: [Admin]
 *     summary: Ask for a clearer photo of the ID
 *     description: >
 *       The app has no selfie, so this is the design's "Ask for a clearer selfie"
 *       for the ID photo. Sent to the app as kyc_rejected with the reason
 *       "Please upload a clearer photo of your ID..." (+ note): the app's existing
 *       re-upload flow. The console keeps it in Waiting (retakeRequested) until the
 *       user uploads again.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { note: { type: string, maxLength: 500 } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: "ALREADY_DECIDED | ALREADY_REQUESTED" }
 * /admin/verifications/{id}/undo:
 *   post:
 *     tags: [Admin]
 *     summary: Undo a decision or a clearer-photo request (back to waiting, user not notified)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: data = the list row }
 *       404: { description: "VERIFICATION_NOT_FOUND (the user has uploaded a new submission since)" }
 *       409: { description: NOT_DECIDED }
 */
router.get('/verifications/:id', getVerification);
router.post('/verifications/:id/approve', approveVerification);
router.post('/verifications/:id/reject', rejectVerification);
router.post('/verifications/:id/request-photo', requestClearerPhoto);
router.post('/verifications/:id/undo', undoVerification);

// --- AD-10 Business verification: one row per Business card ------------------------

/**
 * @openapi
 * /admin/businesses/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Business verification numbers
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { waiting, waitingForOwner, overdue, verified, recheckDue, expired, rejected, closed, approvedLast7Days, rejectedLast7Days, recheckDueDays }" }
 * /admin/businesses:
 *   get:
 *     tags: [Admin]
 *     summary: Businesses - one row per Business card
 *     description: >
 *       waiting = a request is pending, or another page was asked for and the owner
 *       has not sent one. approved = verified, more than 30 days before the yearly
 *       re-check. rejected = sent back. recheck_due = the badge ends within 30 days
 *       (or ended) and the owner has not sent a re-check. Closed businesses are left
 *       out (meta.counts.closed). The owner's page is not fetched: name, phone and
 *       activity are checked by eye.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [waiting, approved, rejected, recheck_due] } }
 *       - { in: query, name: q, schema: { type: string }, description: Business, owner, ref, page, phone, area }
 *       - { in: query, name: site, schema: { type: string, enum: [instagram, google_maps, justdial, facebook, other] } }
 *       - { in: query, name: flag, schema: { type: string, enum: [verified_elsewhere, new_page_asked, rename, recheck, expired, card_off, over_24h] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id (card id), ref (BV-xxxxxx), name, category, area, photoUrl, owner: { userId, name, username, avatarUrl }, publicPage, site, siteLabel, phone, status, newPageRequested, reason: first|recheck|rename, submittedAt, waitingHours, badge: { verified, approvedName, checkedAt, expiresAt, recheckDueAt }, teamCount, unlocks, verifiedElsewhere: [{ cardId, userId, businessName, samePage, samePhone }], decidedAt, reviewedBy: { id, name }, rejectionReason, flags: [{ key, label }], actions: { approve, reject, removeBadge, askForNewPage, undo } }], meta: { page, limit, total, totalPages, counts: { waiting, approved, rejected, recheck_due, closed }, tab }" }
 */
router.get('/businesses/stats', businessStats);
router.get('/businesses', listBusinesses);

/**
 * @openapi
 * /admin/businesses/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: One business - row, page, checklist, request history
 *     description: "checklist ok is null for name / phone / active (check by eye on the page) and true/false for 'not verified under another owner'."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string }, description: The Business card id }
 *     responses:
 *       200: { description: "data: { ...list row, page: { url, site, siteLabel, audienceLabel, phoneLabel, checkedAutomatically: false }, checklist: [{ key, label, ok, hint }], card, history: [{ id, reason, status, businessName, phone, link, note, byTeam, newPageRequested, createdAt, reviewedAt }] }" }
 *       404: { description: BUSINESS_NOT_FOUND }
 * /admin/businesses/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Approve (waiting) or re-approve from the page on file (recheck_due). Badge for 12 months; the owner gets card_business_verified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: NOT_WAITING }
 * /admin/businesses/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Send a waiting request back with a reason (card_business_needs_changes). A badge still in date stays.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 500 } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: NOT_WAITING }
 * /admin/businesses/{id}/remove-badge:
 *   post:
 *     tags: [Admin]
 *     summary: Remove the Verified business badge now (approved or recheck_due), with a reason the owner sees
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 500 } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: NOT_VERIFIED }
 * /admin/businesses/{id}/request-page:
 *   post:
 *     tags: [Admin]
 *     summary: Ask the owner for another public page (stays in Waiting until they send one)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { note: { type: string, maxLength: 500 } } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: "NOT_WAITING | ALREADY_REQUESTED" }
 * /admin/businesses/{id}/undo:
 *   post:
 *     tags: [Admin]
 *     summary: Undo the last console decision (if the owner has sent nothing since). Owner not notified.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: data = the list row }
 *       409: { description: NOTHING_TO_UNDO }
 */
router.get('/businesses/:id', getBusiness);
router.post('/businesses/:id/approve', approveBusiness);
router.post('/businesses/:id/reject', rejectBusiness);
router.post('/businesses/:id/remove-badge', removeBusinessBadge);
router.post('/businesses/:id/request-page', requestNewPage);
router.post('/businesses/:id/undo', undoBusiness);

// --- AD-11 Cards: every card, its badge, reach and reports; hide / unhide / remove a claim ---

/**
 * @openapi
 * /admin/cards/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Cards page tiles and tab counts (AD-11)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { total, ownCards, thisWeek, workEmail, verifiedBusinesses, teamCards, reported, reportedHigh, hidden, byType: { general, professional, company, business }, cardsSuspendedUsers }" }
 * /admin/cards:
 *   get:
 *     tags: [Admin]
 *     summary: Cards and team cards, newest first (AD-11)
 *     description: |
 *       Row id = slug. type general|professional|company|business|business_team;
 *       badge work_email|verified_business|self_declared|none; status live|reported|hidden|off;
 *       reach { viewers, scans, saves }; report { contentId, reports, reasons, severity } when reports are open
 *       (keep / assign / reopen: /admin/content/{contentId}). hidden = taken down by the team (own cards only).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [all, general, professional, company, business, reported, hidden] } }
 *       - { in: query, name: q, schema: { type: string }, description: "card name, title, company, team, slug, or owner name / username" }
 *       - { in: query, name: badge, schema: { type: string, enum: [work_email, verified_business] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [row], meta { page, limit, total, totalPages, tab }" }
 * /admin/cards/{slug}:
 *   get:
 *     tags: [Admin]
 *     summary: One card as people see it, its owner's standing, reach and report case (AD-11)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: slug, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "data: row + { card, claim, ownerStanding { strikes, hostingSuspended, banned, cardsSuspended, cardsSince, cardsReason, liveCards }, case, actions { hide, unhide, removeClaim, suspendCards, allowCards } }" }
 *       404: { description: CARD_NOT_FOUND }
 * /admin/cards/{slug}/hide:
 *   post:
 *     tags: [Admin]
 *     summary: Hide a card; the owner gets card_removed with the reason, optional strike (AD-11)
 *     description: Open reports close as removed. A team card ends for that member (cannot be unhidden).
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: slug, required: true, schema: { type: string } }]
 *     requestBody:
 *       content: { application/json: { schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 3, maxLength: 300 }, strike: { type: boolean, default: true } } } } }
 *     responses:
 *       200: { description: "Hidden; data.strike { strikes, autoSuspended } or null" }
 *       409: { description: NOT_LIVE }
 * /admin/cards/{slug}/unhide:
 *   post:
 *     tags: [Admin]
 *     summary: Bring a hidden own card back, archived (AD-11)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: slug, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Back, archived; owner gets card_restored }
 *       409: { description: NOT_HIDDEN }
 * /admin/cards/{slug}/remove-claim:
 *   post:
 *     tags: [Admin]
 *     summary: Remove the club / team (General) or company (Professional) from a card and warn the owner (AD-11)
 *     description: Company and Business card names come from their checks and are not edited here. Open reports close as warned.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: slug, required: true, schema: { type: string } }]
 *     requestBody:
 *       content: { application/json: { schema: { type: object, required: [reason], properties: { reason: { type: string }, strike: { type: boolean, default: true } } } } }
 *     responses:
 *       200: { description: Removed; owner gets account_warning }
 *       409: { description: NO_CLAIM }
 * /admin/users/{userId}/suspend-cards:
 *   post:
 *     tags: [Admin]
 *     summary: Pause new cards for a user (AD-11)
 *     description: Publish, publish a draft and restore from archive answer 403 CARDS_SUSPENDED. Live cards stay. User gets account_warning.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: userId, required: true, schema: { type: string } }]
 *     requestBody:
 *       content: { application/json: { schema: { type: object, required: [reason], properties: { reason: { type: string } } } } }
 *     responses:
 *       200: { description: Paused }
 *       409: { description: ALREADY_SUSPENDED }
 * /admin/users/{userId}/allow-cards:
 *   post:
 *     tags: [Admin]
 *     summary: Allow new cards again (AD-11); user gets account_restored
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: userId, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: Allowed }
 *       409: { description: NOT_SUSPENDED }
 */
router.get('/cards/stats', cardStats);
router.get('/cards', listCards);
router.get('/cards/:slug', getCardAdmin);
router.post('/cards/:slug/hide', hideCard);
router.post('/cards/:slug/unhide', unhideCard);
router.post('/cards/:slug/remove-claim', removeCardClaim);
router.post('/users/:userId/suspend-cards', suspendCards);
router.post('/users/:userId/allow-cards', allowCards);

// --- AD-12 Organisations: company pages from work emails; rename / merge / block / unblock ---

/**
 * @openapi
 * /admin/organisations/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Organisations tiles (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { active, pending, blocked, flagged, freeMail, verifiedPeople, claimedByCompany: 0, threshold, rules { subdomainsCount, lookalikes, recheckMonths } }" }
 * /admin/organisations:
 *   get:
 *     tags: [Admin]
 *     summary: Company pages by status (AD-12)
 *     description: |
 *       Row id = the page's domain. status Active (listedPeople >= threshold, same rule as the app page) | Pending | Blocked;
 *       blockKind manual | lookalike | free-mail; flagged = looks like a free-mail or live page domain (lookalikes = flagged).
 *       verifiedPeople = accounts with an in-date work email there; listedPeople = shown on the app page.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [active, pending, blocked, flagged] } }
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [{ id, name, nameSetByTeam, domain, description, verifiedPeople, listedPeople, status, blockKind, lookalikeOf, flagged, mergedDomains, created, blocked }], meta" }
 * /admin/organisations/{domain}:
 *   get:
 *     tags: [Admin]
 *     summary: One page, its people (no addresses), rules and actions (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: domain, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "data: row + { domains, people [{ userId, name, username, avatarUrl, role, since, domain, cardSlug, listed }], rules, claimed: false, actions }" }
 *       404: { description: ORG_NOT_FOUND }
 * /admin/organisations/{domain}/rename:
 *   post:
 *     tags: [Admin]
 *     summary: Set the page name ('' = back to the name on the cards) (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: domain, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, properties: { name: { type: string, maxLength: 80 } } } } } }
 *     responses: { 200: { description: Saved }, 409: { description: NO_CHANGE / FREE_MAIL } }
 * /admin/organisations/{domain}/merge:
 *   post:
 *     tags: [Admin]
 *     summary: This domain counts toward another page from now on (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: domain, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [into], properties: { into: { type: string } } } } } }
 *     responses: { 200: { description: "data = the target page" }, 409: { description: SAME_PAGE / BLOCKED / TARGET_BLOCKED } }
 * /admin/organisations/{domain}/block:
 *   post:
 *     tags: [Admin]
 *     summary: Block a domain - no codes (422 DOMAIN_BLOCKED), no page (404 COMPANY_BLOCKED), badges off (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: domain, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [reason], properties: { reason: { type: string } } } } } }
 *     responses: { 200: { description: "data.badgesOff" }, 409: { description: ALREADY_BLOCKED } }
 * /admin/organisations/{domain}/unblock:
 *   post:
 *     tags: [Admin]
 *     summary: End a team block (badges back) or allow a lookalike (AD-12)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: domain, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "data.badgesBack" }, 409: { description: NOT_BLOCKED / FREE_MAIL } }
 */
router.get('/organisations/stats', organisationStats);
router.get('/organisations', listOrganisations);
router.get('/organisations/:domain', getOrganisation);
router.post('/organisations/:domain/rename', renameOrganisation);
router.post('/organisations/:domain/merge', mergeOrganisation);
router.post('/organisations/:domain/block', blockOrganisation);
router.post('/organisations/:domain/unblock', unblockOrganisation);

// --- AD-13 Activities: the activity list and "Add <name>" requests ---------------

/**
 * @openapi
 * /admin/activities/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Activities tiles (AD-13)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { requested, live, rejected, merged, approved, requestedThisWeek, cardsWaiting }" }
 * /admin/activities:
 *   get:
 *     tags: [Admin]
 *     summary: Requests, live activities, rejected requests (AD-13)
 *     description: |
 *       requested / rejected rows: id = request id; requestedBy [{ userId, name, username }], requests, cards (waiting on the name),
 *       similar [{ id, name, kind live|request }], rejectionReason. live rows: id = activity (interest) id; cards, hotspots,
 *       upcomingHotspots (null when hotspot-service did not answer).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [requested, live, rejected] } }
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: categoryId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [row], meta" }
 * /admin/activities/{id}/approve:
 *   post:
 *     tags: [Admin]
 *     summary: Add a request to the activity list; people who asked get card_activity_approved (AD-13)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, properties: { label: { type: string } } } } } }
 *     responses: { 200: { description: "data.interest, data.cardsUpdated" }, 409: { description: NOT_PENDING / ALREADY_LIVE } }
 * /admin/activities/{id}/merge:
 *   post:
 *     tags: [Admin]
 *     summary: Merge a request into a live activity (cards move, people told) or into another request (AD-13)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [into], properties: { into: { type: string } } } } } }
 *     responses: { 200: { description: "data.into { kind, id, name }" }, 409: { description: SAME_ACTIVITY / TARGET_DECIDED } }
 * /admin/activities/{id}/reject:
 *   post:
 *     tags: [Admin]
 *     summary: Reject a request; people who asked get card_activity_rejected with the reason (AD-13)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [reason], properties: { reason: { type: string } } } } } }
 *     responses: { 200: { description: Rejected } }
 * /admin/activities/{id}/undo:
 *   post:
 *     tags: [Admin]
 *     summary: Undo a decision / reopen a rejected request (AD-13)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: "Waiting again; data.cardsBack" }, 409: { description: NOT_DECIDED / IN_USE / TARGET_DECIDED / DUPLICATE_OPEN } }
 */
router.get('/activities/stats', activityStats);
router.get('/activities', listActivities);
router.post('/activities/:id/approve', approveActivity);
router.post('/activities/:id/merge', mergeActivity);
router.post('/activities/:id/reject', rejectActivity);
router.post('/activities/:id/undo', undoActivity);

// --- AD-14 Support: every ticket (chat, email, report) in one queue ----------------

/**
 * @openapi
 * /admin/tickets/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Support tiles (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { open, waiting, solved, overdue, unassigned, highPriority, escalated, solvedThisWeek, solvedLastWeek, solvedChangePercent, firstReplyMinutes, satisfaction, ratings, supportOnline, hours }" }
 * /admin/tickets:
 *   get:
 *     tags: [Admin]
 *     summary: Ticket queue (AD-14)
 *     description: |
 *       Row id = ticket ref (SP-1234). status Open | Waiting on user | Solved (statusRaw = the stored one);
 *       channel chat | email | report; priority high | medium | low (team's choice, else from topic / category / reported person);
 *       overdue = open over 4 h with no reply; reportedUser when filed from someone's profile.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: tab, schema: { type: string, enum: [open, waiting, solved, all] } }
 *       - { in: query, name: channel, schema: { type: string, enum: [chat, email, report] } }
 *       - { in: query, name: priority, schema: { type: string, enum: [high, medium, low] } }
 *       - { in: query, name: assignee, schema: { type: string }, description: "me, none or an admin id" }
 *       - { in: query, name: escalated, schema: { type: boolean } }
 *       - { in: query, name: reported, schema: { type: boolean }, description: "only reports about a person" }
 *       - { in: query, name: q, schema: { type: string }, description: "SP-1234, a name / username, or words in the message" }
 *       - { in: query, name: sort, schema: { type: string, enum: [updated, oldest] } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: "data: [row], meta" }
 * /admin/tickets/{ref}:
 *   get:
 *     tags: [Admin]
 *     summary: One ticket - thread (chat messages or the form + console replies and notes), user, reported person, payments (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     responses:
 *       200: { description: "data: row + { message, thread [{ from user|agent|system|note, author, text, at, attachments }], userContext, reportedUserContext, payments, escalation, actions }" }
 *       404: { description: TICKET_NOT_FOUND }
 * /admin/tickets/{ref}/reply:
 *   post:
 *     tags: [Admin]
 *     summary: Reply - lands in the user's Help & support chat as Chum Support (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 2000 }, status: { type: string, enum: [waiting_on_user, open], default: waiting_on_user } } } } } }
 *     responses: { 200: { description: Sent }, 409: { description: TICKET_CLOSED }, 502: { description: CHAT_UNAVAILABLE } }
 * /admin/tickets/{ref}/status:
 *   post:
 *     tags: [Admin]
 *     summary: Open / Waiting on user / Solved (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     requestBody: { content: { application/json: { schema: { type: object, required: [status], properties: { status: { type: string, enum: [open, waiting_on_user, solved] } } } } } }
 *     responses: { 200: { description: Moved }, 409: { description: NO_CHANGE } }
 * /admin/tickets/{ref}/assign:
 *   post:
 *     tags: [Admin]
 *     summary: Assign (no body = me, assigneeId null = nobody) (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Assigned }, 400: { description: NOT_SUPPORT_ADMIN } }
 * /admin/tickets/{ref}/priority:
 *   post:
 *     tags: [Admin]
 *     summary: Set priority (null = automatic) (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Saved } }
 * /admin/tickets/{ref}/note:
 *   post:
 *     tags: [Admin]
 *     summary: Internal note, only the team sees it (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     responses: { 201: { description: Added } }
 * /admin/tickets/{ref}/escalate:
 *   post:
 *     tags: [Admin]
 *     summary: Escalate to the payments team (AD-14)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: ref, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Escalated }, 409: { description: ALREADY_ESCALATED } }
 */
router.get('/tickets/stats', ticketStats);
router.get('/tickets', listTickets);
router.get('/tickets/:ref', getTicketAdmin);
router.post('/tickets/:ref/reply', replyTicket);
router.post('/tickets/:ref/status', setTicketStatusAdmin);
router.post('/tickets/:ref/assign', assignTicket);
router.post('/tickets/:ref/priority', setPriority);
router.post('/tickets/:ref/note', addNote);
router.post('/tickets/:ref/escalate', escalateTicket);

// --- AD-15: Overview, sidebar badges, bell, global search, export ---------------------
/**
 * @openapi
 * /admin/overview:
 *   get:
 *     tags: [Admin]
 *     summary: Overview page - stat cards, reports needing action, queue health, reports per day, top reasons (AD-15)
 *     description: A block the role cannot read is null (pendingVerifications needs verification).
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Overview } }
 * /admin/badges:
 *   get:
 *     tags: [Admin]
 *     summary: Sidebar counts (AD-15). null = this role cannot open that page.
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: "{ reports, content, support, businesses, activities, verification, payouts }" } }
 * /admin/notifications:
 *   get:
 *     tags: [Admin]
 *     summary: The bell - items worked out from the queues, with read marks per console user (AD-15)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: "{ items: [{ key, kind, tone, title, meta, to, at, read }], unread }" } }
 * /admin/notifications/read:
 *   post:
 *     tags: [Admin]
 *     summary: Mark items read (AD-15)
 *     security: [{ bearerAuth: [] }]
 *     requestBody: { required: true, content: { application/json: { schema: { type: object, properties: { keys: { type: array, items: { type: string } } } } } } }
 *     responses: { 200: { description: The bell again } }
 * /admin/notifications/read-all:
 *   post:
 *     tags: [Admin]
 *     summary: Mark everything in the bell read (AD-15)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: The bell, all read } }
 * /admin/search:
 *   get:
 *     tags: [Admin]
 *     summary: Global search - users, hotspots, cards and exact refs R-, T-, SP- (AD-15)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: query, name: q, required: true, schema: { type: string, minLength: 2 } }]
 *     responses: { 200: { description: "{ matches, users, hotspots, cards }" } }
 * /admin/export:
 *   post:
 *     tags: [Admin]
 *     summary: Export a report as CSV or JSON; written to the audit log (AD-15)
 *     description: reports needs reports, payments needs payments, users needs verification.
 *     security: [{ bearerAuth: [] }]
 *     requestBody: { required: true, content: { application/json: { schema: { type: object, properties: { area: { type: string, enum: [reports, payments, users] }, range: { type: string, enum: ['7', '30', last-month, all] }, format: { type: string, enum: [csv, json] } } } } } }
 *     responses: { 200: { description: The file (X-Export-Rows header) }, 403: { description: ADMIN_PERMISSION_DENIED } }
 */
router.get('/overview', getOverview);
router.get('/badges', getBadges);
router.get('/notifications', listAdminNotifications);
router.post('/notifications/read', markAdminNotificationsRead);
router.post('/notifications/read-all', markAllAdminNotificationsRead);
router.get('/search', globalSearch);
router.post('/export', exportData);

export default router;
