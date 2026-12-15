import multer from 'multer';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * The attachment kinds the composer's picker offers (Chat - Attachments.png),
 * by MIME type. Location and polls are not files and never reach this.
 */
// Slice 6b: + GIF (the app sends it as a photo) and the video types its
// gallery picker offers (attachment_picker_sheet.dart:74-82).
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif'];
export const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo', 'video/x-matroska', 'video/3gpp', 'video/x-m4v'];
export const VOICE_TYPES = ['audio/aac', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/wav', 'audio/x-wav'];
export const DOC_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'application/zip',
];

const KINDS = [
  { kind: 'image', types: IMAGE_TYPES, limit: () => env.chat.maxImageBytes },
  { kind: 'video', types: VIDEO_TYPES, limit: () => env.chat.maxVideoBytes },
  { kind: 'voice', types: VOICE_TYPES, limit: () => env.chat.maxVoiceBytes },
  { kind: 'doc', types: DOC_TYPES, limit: () => env.chat.maxDocBytes },
];

/**
 * Dart's MultipartFile.fromFile sends application/octet-stream unless told
 * otherwise, so an unknown or generic type is read from the file extension.
 */
const BY_EXTENSION = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', gif: 'image/gif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', avi: 'video/x-msvideo', mkv: 'video/x-matroska', '3gp': 'video/3gpp', m4v: 'video/x-m4v',
  m4a: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  pdf: 'application/pdf', doc: 'application/msword', txt: 'text/plain', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export const resolveMimeType = (file) => {
  if (KINDS.some((entry) => entry.types.includes(file.mimetype))) return file.mimetype;
  const extension = String(file.originalname ?? '').split('.').pop().toLowerCase();
  return BY_EXTENSION[extension] ?? file.mimetype;
};

export const kindOf = (mimeType) => KINDS.find((entry) => entry.types.includes(mimeType))?.kind ?? null;

const ALLOWED = KINDS.flatMap((entry) => entry.types);

/**
 * One multipart call per message, the same shape as a feed post.
 *
 * multer's `limits.fileSize` is one number, so it is set to the largest
 * ceiling and the per-kind limit is applied in `enforcePerKindLimits` — an
 * oversized photo is then refused with a message about photos rather than
 * allowed up to the video limit.
 */
export const uploadAttachments = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.max(...KINDS.map((entry) => entry.limit())),
    files: env.chat.maxPhotos,
  },
  fileFilter: (req, file, cb) => {
    file.mimetype = resolveMimeType(file);
    if (!ALLOWED.includes(file.mimetype)) {
      return cb(new ApiError(400, `Unsupported file type ${file.mimetype}`, undefined, 'UNSUPPORTED_FILE_TYPE'));
    }
    return cb(null, true);
  },
}).array('files', env.chat.maxPhotos);

/** A group photo: one image, field "photo". */
export const uploadGroupPhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.chat.maxImageBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    file.mimetype = resolveMimeType(file);
    if (!IMAGE_TYPES.includes(file.mimetype)) {
      return cb(new ApiError(400, `Unsupported file type ${file.mimetype}`, undefined, 'UNSUPPORTED_FILE_TYPE'));
    }
    return cb(null, true);
  },
}).single('photo');

export const handleUploadErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return next(new ApiError(400, 'File is too large', undefined, 'FILE_TOO_LARGE'));
    if (err.code === 'LIMIT_FILE_COUNT') {
      return next(new ApiError(400, `At most ${env.chat.maxPhotos} files per message`, undefined, 'TOO_MANY_FILES'));
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      return next(new ApiError(400, 'Unexpected file field. Send files in a field named "files".'));
    }
    return next(new ApiError(400, err.message));
  }
  return next(err);
};

const mb = (bytes) => Math.round(bytes / (1024 * 1024));

/**
 * Per-kind ceilings, and one kind per message: the thread draws a photo grid,
 * a video, a document card or a voice bar — never a mix in one bubble.
 */
export const enforcePerKindLimits = (req, res, next) => {
  const files = req.files ?? [];
  const kinds = new Set(files.map((file) => kindOf(file.mimetype)));

  if (kinds.size > 1) {
    return next(new ApiError(400, 'Send one kind of attachment per message', undefined, 'MIXED_ATTACHMENTS'));
  }
  if (files.length > 1 && !kinds.has('image')) {
    return next(new ApiError(400, 'Only photos can be sent several at a time', undefined, 'TOO_MANY_FILES'));
  }

  for (const file of files) {
    const entry = KINDS.find((candidate) => candidate.types.includes(file.mimetype));
    if (file.size > entry.limit()) {
      return next(
        new ApiError(
          400,
          `${file.originalname} is ${mb(file.size)}MB. ${entry.kind} files are limited to ${mb(entry.limit())}MB.`,
          undefined,
          'FILE_TOO_LARGE'
        )
      );
    }
  }
  return next();
};
