import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { kindOf } from '../middlewares/upload.js';
import { Attachment } from '../models/attachment.model.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { extractFrame, probe } from '../utils/media.js';
import { blobDelete, blobPut } from '../utils/blobStore.js';
import { PUBLIC_ROOT, publicUrl } from '../utils/storage.js';

/**
 * Slice 6b: files for messages. Step one of sending a photo, video, voice note
 * or document — POST /chat/uploads stores the files and answers with ids;
 * step two is the ordinary send with `attachmentIds`. See
 * models/attachment.model.js.
 */

const FOLDER = { image: 'images', video: 'videos', voice: 'voice', doc: 'docs' };
const EXTENSION = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-msvideo': 'avi', 'video/x-matroska': 'mkv',
  'video/3gpp': '3gp', 'video/x-m4v': 'm4v',
  'audio/aac': 'aac', 'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg',
  'audio/webm': 'weba', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
};

const extensionOf = (file) =>
  EXTENSION[file.mimetype] ?? (String(file.originalname ?? '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin');

const newKey = (kind, extension) => `${FOLDER[kind]}/${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${extension}`;

/** What the app reads for one file — the same shape on an upload and inside a message. */
export const toAttachmentView = (a) => ({
  id: String(a.attachmentId ?? a._id),
  kind: a.kind,
  url: publicUrl(a.key),
  thumbnailUrl: publicUrl(a.thumbnailKey),
  mimeType: a.mimeType,
  sizeBytes: a.sizeBytes,
  name: a.name ?? null,
  width: a.width ?? null,
  height: a.height ?? null,
  durationMs: a.durationMs ?? null,
  waveform: a.waveform ?? null,
  fromCamera: Boolean(a.fromCamera),
});

/** `waveform` arrives as a JSON string in a multipart form: up to 64 numbers 0–1. */
const parseWaveform = (raw) => {
  if (raw === undefined || raw === '') return undefined;
  let values;
  try {
    values = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    values = null;
  }
  if (!Array.isArray(values) || values.length > 64 || !values.every((v) => typeof v === 'number' && v >= 0 && v <= 1)) {
    throw new ApiError(400, 'Validation failed', { waveform: 'up to 64 numbers between 0 and 1' }, 'VALIDATION_FAILED');
  }
  return values;
};

const parseDuration = (raw) => {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 24 * 3600 * 1000) {
    throw new ApiError(400, 'Validation failed', { durationMs: 'whole milliseconds' }, 'VALIDATION_FAILED');
  }
  return n;
};

/**
 * Stores what multer read (already checked for type, size and "one kind"),
 * measures it, and records one Attachment per file. Form fields that go with
 * the files: `fromCamera` (true / false), and for a voice note `durationMs`
 * and `waveform` — used when the server cannot measure the file itself.
 */
export const saveUploads = async ({ ownerId, files, fields = {} }) => {
  if (!files?.length) throw new ApiError(400, 'Send at least one file in the field "files"', undefined, 'NO_FILES');
  const fromCamera = fields.fromCamera === 'true' || fields.fromCamera === true;
  const waveform = parseWaveform(fields.waveform);
  const phoneDuration = parseDuration(fields.durationMs);

  const saved = [];
  const written = [];
  const mirrored = [];
  try {
    for (const file of files) {
      const kind = kindOf(file.mimetype);
      const key = newKey(kind, extensionOf(file));
      const target = path.join(PUBLIC_ROOT, key);
      await fs.writeFile(target, file.buffer);
      written.push(target);

      let measured = { durationMs: null, width: null, height: null };
      await blobPut({ key, buffer: file.buffer });
      mirrored.push(key);
      if (kind !== 'doc') measured = await probe(target);

      let thumbnailKey = null;
      if (kind === 'video') {
        const frameKey = newKey('image', 'jpg');
        if (await extractFrame(target, path.join(PUBLIC_ROOT, frameKey), measured.durationMs)) {
          thumbnailKey = frameKey;
          written.push(path.join(PUBLIC_ROOT, frameKey));
          await blobPut({ key: frameKey, filePath: path.join(PUBLIC_ROOT, frameKey) });
          mirrored.push(frameKey);
        }
      }

      saved.push({
        ownerId: String(ownerId),
        kind,
        key,
        thumbnailKey,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        name: file.originalname ? String(file.originalname).slice(0, 200) : null,
        width: kind === 'image' || kind === 'video' ? measured.width : null,
        height: kind === 'image' || kind === 'video' ? measured.height : null,
        durationMs: kind === 'video' || kind === 'voice' ? measured.durationMs ?? phoneDuration : null,
        waveform: kind === 'voice' ? waveform : undefined,
        fromCamera: kind === 'image' || kind === 'video' ? fromCamera : false,
      });
    }
    const rows = await Attachment.insertMany(saved);
    return rows.map((row) => toAttachmentView(row.toObject()));
  } catch (error) {
    // Nothing half-saved: the files written so far go too.
    await Promise.all(written.map((file) => fs.unlink(file).catch(() => {})));
    await Promise.all(mirrored.map((key) => blobDelete({ key }).catch(() => {})));
    throw error;
  }
};

/**
 * The attachments a send names: the sender's own, not yet used, one kind
 * (several only for photos), in the order given. Not claimed here — see claim().
 */
export const loadForSend = async (ownerId, ids) => {
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw attachmentNotFound();
  const rows = await Attachment.find({ _id: { $in: ids }, ownerId: String(ownerId) }).lean();
  if (rows.length !== new Set(ids.map(String)).size) throw attachmentNotFound();
  if (rows.some((r) => r.messageId)) {
    throw new ApiError(409, 'An attachment was already sent; upload it again', undefined, 'ATTACHMENT_USED');
  }
  const kinds = new Set(rows.map((r) => r.kind));
  if (kinds.size > 1) throw new ApiError(400, 'Send one kind of attachment per message', undefined, 'MIXED_ATTACHMENTS');
  if (rows.length > 1 && !kinds.has('image')) {
    throw new ApiError(400, 'Only photos can be sent several at a time', undefined, 'TOO_MANY_FILES');
  }
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  return ids.map((id) => byId.get(String(id)));
};

const attachmentNotFound = () => new ApiError(404, 'Attachment not found', undefined, 'ATTACHMENT_NOT_FOUND');

/** The copy a message keeps. */
export const snapshotOf = (a) => ({
  attachmentId: a._id,
  kind: a.kind,
  key: a.key,
  thumbnailKey: a.thumbnailKey ?? null,
  mimeType: a.mimeType,
  sizeBytes: a.sizeBytes,
  name: a.name ?? null,
  width: a.width ?? null,
  height: a.height ?? null,
  durationMs: a.durationMs ?? null,
  waveform: a.waveform,
  fromCamera: Boolean(a.fromCamera),
});

/** Marks the uploads as this message's, so they are never swept or reused. */
export const claim = (ids, messageId) => Attachment.updateMany({ _id: { $in: ids }, messageId: null }, { $set: { messageId } });

/** Removes uploads nobody sent within CHAT_UNCLAIMED_UPLOAD_HOURS, files first. */
export const sweepUnclaimed = async () => {
  const before = new Date(Date.now() - env.chat.unclaimedUploadHours * 3600 * 1000);
  const stale = await Attachment.find({ messageId: null, createdAt: { $lt: before } }).limit(500).lean();
  for (const a of stale) {
    for (const key of [a.key, a.thumbnailKey].filter(Boolean)) {
      await fs.unlink(path.join(PUBLIC_ROOT, key)).catch(() => {});
      await blobDelete({ key }).catch(() => {});
    }
  }
  if (stale.length) {
    await Attachment.deleteMany({ _id: { $in: stale.map((a) => a._id) }, messageId: null });
    logger.info(`Removed ${stale.length} unsent chat uploads`);
  }
  return stale.length;
};

let timer = null;
export const startUploadSweeper = () => {
  if (timer) return;
  timer = setInterval(() => sweepUnclaimed().catch((e) => logger.warn('Upload sweep failed:', e.message)), 60 * 60 * 1000);
  timer.unref();
};
