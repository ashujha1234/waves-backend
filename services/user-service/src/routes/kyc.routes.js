import { Router } from 'express';

import {
  deleteKycDocument,
  getMyKyc,
  submitKycDocuments,
} from '../controllers/kyc.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { requireDocumentSides, handleUploadErrors, uploadDocumentSides } from '../middlewares/upload.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /users/me/kyc/document:
 *   post:
 *     tags: [Identity]
 *     summary: Step 4 — submit an identity document
 *     description: >
 *       Upload and submit in one call. multipart/form-data with `countryCode`,
 *       `documentType`, a `front` file and — when the document type requires it
 *       — a `back` file. `file` is accepted as an alias for `front`. JPG, PNG or
 *       PDF, max 10MB each, matching the upload box on the screen.
 *
 *
 *       There is no separate submit step. Both sides arrive together, so the
 *       back-side rule is enforced before anything is stored and the row lands
 *       in the admin review queue as `pending` immediately.
 *
 *
 *       Calling it again replaces the previous submission in full, which is how
 *       a rejected document is corrected — and how switching document type
 *       avoids leaving an orphaned scan behind.
 *
 *
 *       Files are written to uploads/private/kyc, which is never served
 *       statically. No response on this route contains the storage key or a URL;
 *       government ID scans are only reachable through an authenticated admin
 *       route with a short-lived signed link.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [front, countryCode, documentType]
 *             properties:
 *               front: { type: string, format: binary, description: 'Front side. Send as "file" if your client uses a single field.' }
 *               back: { type: string, format: binary, description: 'Required when the document type has requiresBackSide' }
 *               countryCode: { type: string, example: 'IN' }
 *               documentType: { type: string, example: 'aadhaar' }
 *     responses:
 *       201:
 *         description: |
 *           Stored and submitted for review. `data` carries `status`, `submittedAt`,
 *           `documents` and `onboarding` — the same onboarding block the other
 *           step endpoints return, with step 4 now in `completedSteps`. Route on
 *           it directly; do not call `/onboarding/skip` after a successful submit.
 *       400:
 *         description: Missing fields, unsupported country or document type, missing back side, bad file
 *       409:
 *         description: Verification already in review or verified
 */
router.post('/document', uploadDocumentSides, handleUploadErrors, requireDocumentSides, submitKycDocuments);

/**
 * @openapi
 * /users/me/kyc/document:
 *   delete:
 *     tags: [Identity]
 *     summary: Withdraw the submission
 *     description: >
 *       Removes every side of the current submission and its files. Whole
 *       submission, not one side — a front side sitting in the queue without its
 *       back is not reviewable. Re-submitting with POST replaces everything
 *       anyway, so this is only for withdrawing outright.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       204:
 *         description: Removed
 *       404:
 *         description: Nothing submitted
 *       409:
 *         description: Already in review or verified
 */
router.delete('/document', deleteKycDocument);

/**
 * @openapi
 * /users/me/kyc:
 *   get:
 *     tags: [Identity]
 *     summary: Verification status
 *     description: >
 *       Status only — `not_started`, `draft`, `pending`, `in_review`,
 *       `verified` or `rejected`, plus the rejection reason when there is one.
 *       The document itself is never returned here.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current status
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/KycStatus'
 */
router.get('/', getMyKyc);

export default router;
