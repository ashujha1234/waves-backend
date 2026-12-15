import crypto from 'node:crypto';
import path from 'node:path';

import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { SHARE_FILE_TYPES } from '../middlewares/upload.js';
import { Profile } from '../models/profile.model.js';
import {
  ACTIVE_FILE_LIMIT,
  FILE_EXPIRY,
  PURGE_AFTER_MS,
  SharedFile,
  fileStatus,
} from '../models/sharedFile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { isBlockedPair } from '../utils/blocks.js';
import { logger } from '../utils/logger.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';
import { buildPublicUrl, deleteObject, putObject, readObject } from '../utils/storage.js';

/**
 * QR file share (QR module, 8 Dec 2026).
 *
 * Owner:   POST /files, GET /files/me, GET /files/:id,
 *          POST /files/:id/regenerate, DELETE /files/:id
 * Scanner: GET /files/code/:code, GET /files/code/:code/download
 * Web:     /internal/files/preview/:code and /internal/files/content/:code,
 *          read by the gateway's /f/:code page.
 */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const FILE_CODE = /^[A-Za-z0-9]{8,16}$/;

const newCode = () => {
  const bytes = crypto.randomBytes(10);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
};

const expiryFrom = (expiresIn, now = Date.now()) =>
  FILE_EXPIRY[expiresIn] === null ? null : new Date(now + FILE_EXPIRY[expiresIn]);

const readExpiresIn = (value, fallback = '24h') => {
  const picked = value === undefined || value === null || value === '' ? fallback : String(value);
  if (!Object.hasOwn(FILE_EXPIRY, picked)) {
    throw new ApiError(400, 'Validation failed', { expiresIn: `One of ${Object.keys(FILE_EXPIRY).join(', ')}` }, 'VALIDATION_FAILED');
  }
  return picked;
};

const shareUrlOf = (code) => `${env.storage.publicBaseUrl}/f/${code}`;
const downloadUrlOf = (code) => `${env.storage.publicBaseUrl}${env.apiPrefix}/files/code/${code}/download`;

/** Owner view. */
const toOwnerJson = (row) => {
  const status = fileStatus(row);
  return {
    id: String(row._id),
    code: row.code,
    type: row.type,
    name: row.name,
    size: row.size,
    mime: row.mime,
    link: row.type === 'link' ? row.url : null,
    url: shareUrlOf(row.code),
    expiresIn: row.expiresIn,
    expiresAt: row.expiresAt,
    status,
    // Expired, bytes still here: "Generate a new QR" works.
    canRegenerate: status !== 'stopped' && !row.purgedAt,
    opens: row.opens,
    lastOpenedAt: row.lastOpenedAt,
    createdAt: row.createdAt,
  };
};

const ownerOf = async (userId) => {
  const p = await Profile.findOne({ userId }).select('userId displayName fullName username avatarKey status').lean();
  if (!p || (p.status ?? 'active') === 'deleted') return null;
  return {
    userId: p.userId,
    displayName: p.displayName || p.fullName || null,
    username: p.username ?? null,
    avatarUrl: buildPublicUrl(p.avatarKey),
  };
};

/** Scanner / web view of a live share. */
const toPublicJson = (row, owner) => ({
  code: row.code,
  type: row.type,
  name: row.name,
  size: row.size,
  mime: row.mime,
  expiresAt: row.expiresAt,
  status: 'active',
  owner,
  link: row.type === 'link' ? row.url : null,
  url: shareUrlOf(row.code),
  downloadUrl: row.type === 'link' ? null : downloadUrlOf(row.code),
});

/** 410 for a share that was real but is over — the app shows "QR expired" / "Sharing stopped". */
const goneError = (row) => {
  const status = fileStatus(row);
  return new ApiError(
    410,
    status === 'stopped' ? 'The owner stopped sharing this' : 'This QR has expired',
    { status, name: row.name, type: row.type, expiresAt: row.expiresAt },
    status === 'stopped' ? 'FILE_STOPPED' : 'FILE_EXPIRED'
  );
};

const findOwned = async (req) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Share not found');
  const row = await SharedFile.findOne({ _id: id, ownerId: req.user.id });
  if (!row) throw new ApiError(404, 'Share not found');
  return row;
};

/** Multer hands the name over as latin1; keep only the base name, no control chars. */
const cleanName = (raw, fallback) => {
  const utf8 = Buffer.from(String(raw ?? ''), 'latin1').toString('utf8');
  const base = path.basename(utf8.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || fallback).slice(0, 200);
};

const readLink = (value) => {
  const text = String(value ?? '').trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || text.length > 2048) {
    throw new ApiError(400, 'Validation failed', { url: 'An http(s) link, at most 2048 characters' }, 'VALIDATION_FAILED');
  }
  return parsed.toString();
};

const activeCount = (ownerId) =>
  SharedFile.countDocuments({
    ownerId,
    stoppedAt: null,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  });

// --- Owner ----------------------------------------------------------------------

/**
 * POST /files
 *   multipart: file, expiresIn?           — document or photo (type from the mime)
 *   JSON: { type: "link", url, expiresIn? } — a link with an expiry
 */
export const createSharedFile = asyncHandler(async (req, res) => {
  const ownerId = req.user.id;
  const expiresIn = readExpiresIn(req.body?.expiresIn);

  let fields;
  if (req.file) {
    const mime = req.file.mimetype;
    const ext = SHARE_FILE_TYPES[mime];
    const type = mime.startsWith('image/') ? 'photo' : 'document';
    if (req.body?.type && req.body.type !== type) {
      throw new ApiError(400, 'Validation failed', { type: `This file is a ${type}` }, 'VALIDATION_FAILED');
    }
    fields = {
      type,
      name: cleanName(req.file.originalname, `${type}.${ext}`),
      size: req.file.size,
      mime,
      bytes: req.file.buffer,
      ext,
    };
  } else if (req.body?.type === 'link') {
    const url = readLink(req.body.url);
    fields = { type: 'link', name: url.slice(0, 200), size: 0, mime: null, url };
  } else {
    throw new ApiError(
      400,
      'Send a file (multipart "file") or { "type": "link", "url" }',
      { file: 'Required unless type is link' },
      'VALIDATION_FAILED'
    );
  }

  const active = await activeCount(ownerId);
  if (active >= ACTIVE_FILE_LIMIT) {
    throw new ApiError(409, `At most ${ACTIVE_FILE_LIMIT} live shares. Stop one first.`, { limit: ACTIVE_FILE_LIMIT, active }, 'FILE_LIMIT');
  }

  let storageKey = null;
  if (fields.bytes) {
    const fileName = `share-${ownerId.slice(-8)}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${fields.ext}`;
    storageKey = await putObject({ visibility: 'private', folder: 'files', fileName, buffer: fields.bytes });
  }

  let row;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      row = await SharedFile.create({
        ownerId,
        code: newCode(),
        type: fields.type,
        name: fields.name,
        size: fields.size,
        mime: fields.mime,
        url: fields.url ?? null,
        storageKey,
        expiresIn,
        expiresAt: expiryFrom(expiresIn),
      });
      break;
    } catch (error) {
      if (error?.code !== 11000 || attempt === 2) {
        if (storageKey) await deleteObject({ visibility: 'private', key: storageKey }).catch(() => {});
        throw error;
      }
    }
  }

  res.status(201).json({ success: true, data: toOwnerJson(row) });
});

/** GET /files/me?status=active|expired|stopped&page&limit — Recent shares. */
export const listMySharedFiles = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const now = new Date();
  const filter = { ownerId: req.user.id };
  const { status } = req.query;
  if (status === 'active') Object.assign(filter, { stoppedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] });
  else if (status === 'expired') Object.assign(filter, { stoppedAt: null, expiresAt: { $ne: null, $lte: now } });
  else if (status === 'stopped') Object.assign(filter, { stoppedAt: { $ne: null } });
  else if (status !== undefined && status !== 'all') {
    throw new ApiError(400, 'Validation failed', { status: 'active, expired, stopped or all' }, 'VALIDATION_FAILED');
  }

  const [rows, total, active] = await Promise.all([
    SharedFile.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    SharedFile.countDocuments(filter),
    activeCount(req.user.id),
  ]);
  res.status(200).json({
    success: true,
    data: rows.map(toOwnerJson),
    meta: { ...pageMeta(q, total), active, activeLimit: ACTIVE_FILE_LIMIT },
  });
});

/** GET /files/:id — one of my shares (QR ready / QR expired screens). */
export const getMySharedFile = asyncHandler(async (req, res) => {
  const row = await findOwned(req);
  res.status(200).json({ success: true, data: toOwnerJson(row) });
});

/**
 * POST /files/:id/regenerate { expiresIn? } — "Generate a new QR".
 * New code (the old QR answers 404 at once), new expiry (default: the same
 * choice as before). Not after Stop sharing or once the bytes are purged: 410.
 */
export const regenerateSharedFile = asyncHandler(async (req, res) => {
  const row = await findOwned(req);
  if (row.stoppedAt || row.purgedAt) {
    throw new ApiError(410, 'This file is no longer stored. Share it again.', { status: fileStatus(row) }, 'FILE_GONE');
  }
  const expiresIn = readExpiresIn(req.body?.expiresIn, row.expiresIn);
  const wasActive = fileStatus(row) === 'active';
  if (!wasActive && (await activeCount(req.user.id)) >= ACTIVE_FILE_LIMIT) {
    throw new ApiError(409, `At most ${ACTIVE_FILE_LIMIT} live shares. Stop one first.`, { limit: ACTIVE_FILE_LIMIT }, 'FILE_LIMIT');
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    row.code = newCode();
    row.expiresIn = expiresIn;
    row.expiresAt = expiryFrom(expiresIn);
    row.opens = 0;
    row.lastOpenedAt = null;
    try {
      await row.save();
      break;
    } catch (error) {
      if (error?.code !== 11000 || attempt === 2) throw error;
    }
  }
  res.status(200).json({ success: true, data: toOwnerJson(row) });
});

/**
 * DELETE /files/:id — "Stop sharing". The QR answers 410 FILE_STOPPED from
 * now on and the bytes are deleted. Calling it again is a 200 no-op.
 */
export const stopSharedFile = asyncHandler(async (req, res) => {
  const row = await findOwned(req);
  if (!row.stoppedAt) {
    row.stoppedAt = new Date();
    if (row.storageKey) {
      await deleteObject({ visibility: 'private', key: row.storageKey });
      row.storageKey = null;
      row.purgedAt = new Date();
    }
    await row.save();
  }
  res.status(200).json({ success: true, data: toOwnerJson(row) });
});

// --- Scanner (signed in) ------------------------------------------------------

/**
 * A live share by code, for `readerId` (null = a browser). null when unknown
 * or hidden by a block; throws 410 when it expired / was stopped.
 */
const readLive = async (code, readerId, { count = true } = {}) => {
  if (!FILE_CODE.test(code)) return null;
  const row = await SharedFile.findOne({ code });
  if (!row) return null;
  if (readerId && readerId !== row.ownerId && (await isBlockedPair(readerId, row.ownerId))) return null;
  const owner = await ownerOf(row.ownerId);
  if (!owner) return null;
  if (fileStatus(row) !== 'active') throw goneError(row);
  if (count && readerId !== row.ownerId) {
    await SharedFile.updateOne({ _id: row._id }, { $inc: { opens: 1 }, $set: { lastOpenedAt: new Date() } });
  }
  return { row, owner };
};

/** GET /files/code/:code — what the scanner sees ("File received"). */
export const getSharedFileByCode = asyncHandler(async (req, res) => {
  const found = await readLive(String(req.params.code ?? ''), req.user.id);
  if (!found) throw new ApiError(404, 'That QR is not recognised', undefined, 'FILE_NOT_FOUND');
  res.status(200).json({
    success: true,
    data: { ...toPublicJson(found.row, found.owner), isOwner: found.row.ownerId === req.user.id },
  });
});

const sendBytes = async (res, row) => {
  if (row.type === 'link' || !row.storageKey) throw new ApiError(404, 'Nothing to download', undefined, 'FILE_NOT_FOUND');
  let buffer;
  try {
    buffer = await readObject({ visibility: 'private', key: row.storageKey });
  } catch {
    throw goneError({ ...row.toObject(), stoppedAt: row.stoppedAt ?? new Date() });
  }
  const inline = row.type === 'photo' || row.mime === 'application/pdf';
  const ascii = row.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.set({
    'Content-Type': row.mime || 'application/octet-stream',
    'Content-Length': String(buffer.length),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.status(200).end(buffer);
};

/** GET /files/code/:code/download — the bytes, for "Open file" in the app. */
export const downloadSharedFile = asyncHandler(async (req, res) => {
  const found = await readLive(String(req.params.code ?? ''), req.user.id, { count: false });
  if (!found) throw new ApiError(404, 'That QR is not recognised', undefined, 'FILE_NOT_FOUND');
  await sendBytes(res, found.row);
});

// --- Internal (gateway /f/:code page) ----------------------------------------

/** GET /internal/files/preview/:code — 200 live, 410 over (with name), 404 unknown. */
export const internalFilePreview = asyncHandler(async (req, res) => {
  const found = await readLive(String(req.params.code ?? ''), null);
  if (!found) throw new ApiError(404, 'That QR is not recognised', undefined, 'FILE_NOT_FOUND');
  const { owner, row } = found;
  res.status(200).json({
    success: true,
    data: { ...toPublicJson(row, { displayName: owner.displayName, username: owner.username, avatarUrl: owner.avatarUrl }) },
  });
});

/** GET /internal/files/content/:code — the bytes, streamed by the gateway's /f/:code/download. */
export const internalFileContent = asyncHandler(async (req, res) => {
  const found = await readLive(String(req.params.code ?? ''), null, { count: false });
  if (!found) throw new ApiError(404, 'That QR is not recognised', undefined, 'FILE_NOT_FOUND');
  await sendBytes(res, found.row);
});

// --- Sweep --------------------------------------------------------------------

/**
 * Deletes the bytes of shares that expired more than PURGE_AFTER_MS ago. The
 * row stays (Recent shares still lists it as expired). Run hourly from server.js.
 */
export const purgeExpiredFiles = async () => {
  const cutoff = new Date(Date.now() - PURGE_AFTER_MS);
  const rows = await SharedFile.find({ purgedAt: null, storageKey: { $ne: null }, expiresAt: { $ne: null, $lte: cutoff } }).limit(500);
  for (const row of rows) {
    try {
      await deleteObject({ visibility: 'private', key: row.storageKey });
      await SharedFile.updateOne({ _id: row._id }, { $set: { storageKey: null, purgedAt: new Date() } });
    } catch (error) {
      logger.error('File purge failed:', row.code, error.message);
    }
  }
  return rows.length;
};
