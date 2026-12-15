import multer from 'multer';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

// The cover box states "JPG, PNG or PDF · Max 10MB".
const COVER_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const ICON_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const build = (allowed, maxBytes) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1 },
    fileFilter: (req, file, cb) => {
      if (!allowed.includes(file.mimetype)) {
        return cb(
          new ApiError(400, `Unsupported file type ${file.mimetype}. Allowed: ${allowed.join(', ')}`)
        );
      }
      return cb(null, true);
    },
  });

export const uploadCover = build(COVER_TYPES, env.storage.maxCoverBytes).single('file');
export const uploadIcon = build(ICON_TYPES, env.storage.maxIconBytes).single('file');
// Report screenshots: images only (the bytes are checked again after upload).
export const uploadEvidence = build(ICON_TYPES, env.storage.maxEvidenceBytes).single('file');

export const handleUploadErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'File is too large'
        : err.code === 'LIMIT_UNEXPECTED_FILE'
          ? 'Send exactly one file in a field named "file"'
          : err.message;
    return next(new ApiError(400, message));
  }
  return next(err);
};

export const requireFile = (req, res, next) => {
  if (!req.file) {
    return next(new ApiError(400, 'No file uploaded. Use multipart/form-data with a "file" field.'));
  }
  return next();
};
