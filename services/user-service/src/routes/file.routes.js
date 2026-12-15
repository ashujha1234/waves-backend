import { Router } from 'express';

import {
  createSharedFile,
  downloadSharedFile,
  getMySharedFile,
  getSharedFileByCode,
  listMySharedFiles,
  regenerateSharedFile,
  stopSharedFile,
} from '../controllers/sharedFile.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { uploadShareFile } from '../middlewares/upload.js';

/**
 * QR file share (QR module): Share a document / photo / link with an expiry.
 * Static paths (/me, /code/...) are registered before /:id.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /files:
 *   post:
 *     tags: [Files]
 *     summary: Share a document, photo or link as a QR
 *     description: >
 *       multipart/form-data with `file` (PDF, Word, Excel, PowerPoint, TXT, CSV,
 *       JPG, PNG, WEBP, HEIC; max 25MB) and `expiresIn` (1h | 24h | 7d | never,
 *       default 24h). A photo is detected from the mime type. For a link send JSON
 *       `{ "type": "link", "url": "https://…", "expiresIn": "1h" }`. `url` in the
 *       answer is what goes in the QR: `{PUBLIC_BASE_URL}/f/<code>`.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201: { description: The share (owner view) }
 *       400: { description: VALIDATION_FAILED (no file / bad expiresIn / bad url) }
 *       409: { description: FILE_LIMIT (50 live shares) }
 *       413: { description: FILE_TOO_LARGE }
 *       415: { description: UNSUPPORTED_FILE_TYPE }
 */
router.post('/', uploadShareFile, createSharedFile);

/**
 * @openapi
 * /files/me:
 *   get:
 *     tags: [Files]
 *     summary: Recent shares
 *     description: Newest first. `status` = active | expired | stopped | all (default all). meta.active = live shares now.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: My shares with status, expiresAt, opens }
 */
router.get('/me', listMySharedFiles);

/**
 * @openapi
 * /files/code/{code}:
 *   get:
 *     tags: [Files]
 *     summary: Open a scanned file QR
 *     description: >
 *       Name, size, mime, expiresAt, owner and `downloadUrl` (or `link` for a
 *       link share). Counts one open. 404 FILE_NOT_FOUND unknown code (or a
 *       block either way); 410 FILE_EXPIRED / FILE_STOPPED with details
 *       { status, name, type, expiresAt }.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: The file }
 *       404: { description: FILE_NOT_FOUND }
 *       410: { description: FILE_EXPIRED or FILE_STOPPED }
 */
router.get('/code/:code', getSharedFileByCode);

/**
 * @openapi
 * /files/code/{code}/download:
 *   get:
 *     tags: [Files]
 *     summary: The file's bytes ("Open file")
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: The file, with Content-Disposition }
 *       404: { description: FILE_NOT_FOUND }
 *       410: { description: FILE_EXPIRED or FILE_STOPPED }
 */
router.get('/code/:code/download', downloadSharedFile);

/**
 * @openapi
 * /files/{id}:
 *   get:
 *     tags: [Files]
 *     summary: One of my shares (QR ready / QR expired)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: The share (owner view) }
 *       404: { description: Not mine or unknown }
 *   delete:
 *     tags: [Files]
 *     summary: Stop sharing
 *     description: The QR answers 410 FILE_STOPPED from now on; the stored file is deleted. Repeat calls are a 200 no-op.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: The share, status stopped }
 *       404: { description: Not mine or unknown }
 */
router.get('/:id', getMySharedFile);
router.delete('/:id', stopSharedFile);

/**
 * @openapi
 * /files/{id}/regenerate:
 *   post:
 *     tags: [Files]
 *     summary: Generate a new QR
 *     description: >
 *       New code and expiry (`expiresIn`, default the previous choice). The old
 *       QR stops working at once. 410 FILE_GONE after Stop sharing, or once an
 *       expired file's bytes were deleted (7 days after expiry).
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: The share with its new url / expiresAt }
 *       404: { description: Not mine or unknown }
 *       409: { description: FILE_LIMIT }
 *       410: { description: FILE_GONE }
 */
router.post('/:id/regenerate', regenerateSharedFile);

export default router;
