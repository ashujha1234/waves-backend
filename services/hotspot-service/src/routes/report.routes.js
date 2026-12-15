import { Router } from 'express';

import { addReportEvidence, listReportReasons, reportHotspot, serveReportEvidence } from '../controllers/report.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { strictRateLimit } from '../middlewares/rateLimit.js';
import { handleUploadErrors, requireFile, uploadEvidence } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import { reportHotspotSchema } from '../validators/report.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /hotspots/report-reasons:
 *   get:
 *     tags: [Hotspots]
 *     summary: The reasons on the Report screen
 *     description: The six rows, in design order. Send `key` as `reason`.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Reasons
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 reasons:
 *                   - { key: misleading_details, label: Misleading or wrong details }
 *                   - { key: payment_problem, label: Payment or refund problem }
 *                   - { key: unsafe_behaviour, label: Unsafe or threatening behaviour }
 *                   - { key: inappropriate_content, label: Inappropriate content }
 *                   - { key: never_happened, label: It never happened }
 *                   - { key: other, label: Something else }
 */
router.get('/report-reasons', listReportReasons);

/**
 * @openapi
 * /hotspots/{id}/report:
 *   post:
 *     tags: [Hotspots]
 *     summary: Report a hotspot
 *     description: >
 *       The Report screen's **Submit report**. One report per person per
 *       hotspot: the first is a **201**, a repeat is a **200** that updates the
 *       reason and note (and reopens it if an admin had closed it) —
 *       `data.alreadyReported` says which. The host is never told who reported.
 *
 *
 *       **Also block the host** is not done here: the app calls user-service
 *       `POST /users/{hostUserId}/block` (the same call the profile ⋮ menu uses)
 *       after, or instead of, this one.
 *
 *
 *       **"Your payment is held until we're done"** on the design is a product
 *       decision that is not built yet — a report does not pause the host's
 *       payout today. Reports land in the admin queue
 *       (`GET /admin/hotspot-reports`).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 enum: [misleading_details, payment_problem, unsafe_behaviour, inappropriate_content, never_happened, other]
 *               note: { type: string, maxLength: 500, description: '"Tell us more" — optional; "" is treated as no note' }
 *           example: { reason: misleading_details, note: 'Venue was different from the listing' }
 *     responses:
 *       201:
 *         description: Reported
 *         content:
 *           application/json:
 *             example: { success: true, message: Reported for review, data: { reportId: 6ae4..., reason: misleading_details, status: open, alreadyReported: false } }
 *       200:
 *         description: Already reported by you — reason / note updated, `alreadyReported` true
 *       400:
 *         description: "`VALIDATION_FAILED` (unknown reason, note over 500) or `CANNOT_REPORT_OWN` (your own hotspot)"
 *       404:
 *         description: No such hotspot (drafts count as not found)
 */
router.post('/:id/report', strictRateLimit, validate(reportHotspotSchema), reportHotspot);

/**
 * @openapi
 * /hotspots/{id}/report/evidence:
 *   post:
 *     tags: [Hotspots]
 *     summary: Add a screenshot to your report
 *     description: >
 *       Send the report first (POST /hotspots/{id}/report), then upload each
 *       photo here, one per call. JPG, PNG or WEBP, max 10 MB, up to 5 per
 *       report. Screenshots are private: only the Chum team sees them.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string }, description: Hotspot id }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema: { type: object, required: [file], properties: { file: { type: string, format: binary } } }
 *     responses:
 *       201:
 *         description: Added
 *         content:
 *           application/json:
 *             example: { success: true, message: Screenshot added, data: { reportId: 6ae4..., evidence: [{ id: 6ae5..., uploadedAt: '2026-12-05T10:00:00Z' }], count: 1, max: 5 } }
 *       400: { description: "No file, file too large, or UNSUPPORTED_FILE (not a JPG/PNG/WEBP image)" }
 *       404: { description: "REPORT_NOT_FOUND - report the hotspot first" }
 *       409: { description: "REPORT_CLOSED or EVIDENCE_LIMIT (5)" }
 */
router.post('/:id/report/evidence', strictRateLimit, uploadEvidence, handleUploadErrors, requireFile, addReportEvidence);

/**
 * Signed screenshot links for the console. No bearer token: the link carries
 * exp + sig and works for an hour (GET /admin/hotspot-reports/cases/{id} hands
 * them out).
 */
export const reportEvidenceLinkRoutes = Router();
reportEvidenceLinkRoutes.get('/:reportId/:evidenceId', serveReportEvidence);

export default router;
