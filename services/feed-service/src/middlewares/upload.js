import multer from 'multer';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];
const ALLOWED = [...IMAGE_TYPES, ...VIDEO_TYPES];

/**
 * One multipart call carries the whole post: text, options and every file.
 *
 * multer's `limits.fileSize` is a single number, so it is set to the larger of
 * the two ceilings — video — and the per-type limit is then applied in
 * `enforcePerTypeLimits` below. Doing it that way means an oversized image is
 * rejected with a message about images rather than silently allowed up to the
 * video limit.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.max(env.post.maxImageBytes, env.post.maxVideoBytes),
    files: env.post.maxMedia,
  },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.includes(file.mimetype)) {
      return cb(
        new ApiError(
          400,
          `Unsupported file type ${file.mimetype}. Allowed: ${ALLOWED.join(', ')}`
        )
      );
    }
    return cb(null, true);
  },
});

export const uploadPostMedia = upload.array('media', env.post.maxMedia);

/**
 * A story is exactly one file — the editor shows one picture with the Post
 * button under it, so there is nothing to batch.
 */
export const uploadStoryMedia = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.story.maxBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.includes(file.mimetype)) {
      return cb(new ApiError(400, `Unsupported file type ${file.mimetype}.`));
    }
    return cb(null, true);
  },
}).single('file');

export const handleUploadErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'File is too large'
        : err.code === 'LIMIT_FILE_COUNT'
          ? `At most ${env.post.maxMedia} files per post`
          : err.code === 'LIMIT_UNEXPECTED_FILE'
            ? 'Unexpected file field. Send files in a field named "media".'
            : err.message;
    return next(new ApiError(400, message));
  }
  return next(err);
};

const mb = (bytes) => Math.round(bytes / (1024 * 1024));

/**
 * Images and video have different ceilings, and multer only knows one. Duration
 * cannot be checked here — that needs the bytes on disk, so it happens after the
 * write, in the controller.
 */
export const enforcePerTypeLimits = (req, res, next) => {
  for (const file of req.files ?? []) {
    const isVideo = VIDEO_TYPES.includes(file.mimetype);
    const limit = isVideo ? env.post.maxVideoBytes : env.post.maxImageBytes;

    if (file.size > limit) {
      return next(
        new ApiError(
          400,
          `${file.originalname} is ${mb(file.size)}MB. ${isVideo ? 'Video' : 'Image'} files are limited to ${mb(limit)}MB.`
        )
      );
    }
  }
  return next();
};
