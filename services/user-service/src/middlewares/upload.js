import multer from 'multer';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
// The identity upload box states "JPG, PNG or PDF · Max 10MB".
const DOCUMENT_TYPES = ['image/jpeg', 'image/png', 'application/pdf'];

/**
 * Files are buffered in memory, not streamed to a temp path, so nothing lands on
 * disk until the storage layer decides where it belongs. With a 10MB ceiling
 * that is a safe trade.
 */
const build = (allowed, maxBytes, maxFiles = 1) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: maxFiles },
    fileFilter: (req, file, cb) => {
      if (!allowed.includes(file.mimetype)) {
        return cb(new ApiError(400, `Unsupported file type ${file.mimetype}. Allowed: ${allowed.join(', ')}`));
      }
      return cb(null, true);
    },
  });

export const uploadImage = build(IMAGE_TYPES, env.storage.maxImageBytes).single('file');

/**
 * The identity step sends the whole document at once — front and back together,
 * because a one-sided submission of a two-sided document is never valid.
 *
 * `file` is accepted as an alias for `front` so a single-file client keeps
 * working.
 */
export const uploadDocumentSides = build(DOCUMENT_TYPES, env.storage.maxDocumentBytes, 2).fields([
  { name: 'front', maxCount: 1 },
  { name: 'back', maxCount: 1 },
  { name: 'file', maxCount: 1 },
]);

/**
 * Email us / Report a problem: up to five images under `attachments` (Report
 * allows three — that tighter cap is checked in the controller, once `kind` is
 * known, because multer reads the files before the form tells it which screen
 * this is). Images only; same per-file ceiling as an avatar.
 */
export const SUPPORT_UPLOAD_MAX_FILES = 5;

const supportUpload = build(IMAGE_TYPES, env.storage.maxImageBytes, SUPPORT_UPLOAD_MAX_FILES).array(
  'attachments',
  SUPPORT_UPLOAD_MAX_FILES
);

/**
 * Runs multer only for multipart bodies, so the same route also takes plain
 * JSON from a client sending no attachments. Multer errors are mapped here
 * with messages that name *this* form's field, not the identity route's.
 */
export const uploadSupportAttachments = (req, res, next) => {
  if (!req.is('multipart/form-data')) return next();

  return supportUpload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `Each attachment must be ${Math.round(env.storage.maxImageBytes / (1024 * 1024))}MB or smaller`
          : err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT'
            ? `Send images in the "attachments" field, at most ${SUPPORT_UPLOAD_MAX_FILES}`
            : err.message;
      return next(new ApiError(400, message, { attachments: message }));
    }
    return next(err);
  });
};

/**
 * QR file share (POST /files): one file under `file`, a document or a photo.
 * Multipart only — a link share is plain JSON and skips multer. Too big is 413
 * FILE_TOO_LARGE and a type outside the list is 415 UNSUPPORTED_FILE_TYPE, so
 * the app can show the right line on the upload screen.
 */
export const SHARE_FILE_TYPES = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

const shareUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.storage.maxShareFileBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!SHARE_FILE_TYPES[file.mimetype]) {
      return cb(
        new ApiError(415, `Unsupported file type ${file.mimetype}`, { allowed: Object.keys(SHARE_FILE_TYPES) }, 'UNSUPPORTED_FILE_TYPE')
      );
    }
    return cb(null, true);
  },
}).single('file');

export const uploadShareFile = (req, res, next) => {
  if (!req.is('multipart/form-data')) return next();
  return shareUpload(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        const mb = Math.round(env.storage.maxShareFileBytes / (1024 * 1024));
        return next(new ApiError(413, `File must be ${mb}MB or smaller`, { maxBytes: env.storage.maxShareFileBytes }, 'FILE_TOO_LARGE'));
      }
      return next(new ApiError(400, 'Send one file in the "file" field', undefined, 'VALIDATION_FAILED'));
    }
    return next(err);
  });
};

/** Turns multer's own errors into the service's error shape. */
export const handleUploadErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'File is too large'
        : err.code === 'LIMIT_UNEXPECTED_FILE'
          ? 'Unexpected file field. Use "file", or "front" and "back" on the identity route.'
          : err.code === 'LIMIT_FILE_COUNT'
            ? 'At most two files, one per side'
            : err.message;
    return next(new ApiError(400, message));
  }
  return next(err);
};

export const requireFile = (req, res, next) => {
  if (!req.file) return next(new ApiError(400, 'No file uploaded. Use multipart/form-data with a "file" field.'));
  return next();
};

/**
 * Flattens multer's `fields` output into `req.documentSides = { front, back }`.
 *
 * The front side is mandatory: it carries the photo and the number, so a
 * back-only submission could never be reviewed.
 */
export const requireDocumentSides = (req, res, next) => {
  const picked = req.files ?? {};
  const front = picked.front?.[0] ?? picked.file?.[0];
  const back = picked.back?.[0];

  if (!front) {
    return next(
      new ApiError(
        400,
        'No front side uploaded. Use multipart/form-data with a "front" field (or "file").'
      )
    );
  }

  req.documentSides = back ? { front, back } : { front };
  return next();
};
