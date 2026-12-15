import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';
import { blobPut, readLocalOrBlob } from './blobStore.js';

/**
 * Report screenshots (5 Dec 2026).
 *
 * Kept in a PRIVATE folder (uploads/private/report-evidence/...), which no
 * static route serves: a screenshot can show a chat, a phone number or a
 * payment. The console gets a signed link that works for an hour, so an
 * <img src> works without a token and a leaked link dies quickly.
 */
export const PRIVATE_ROOT = path.resolve(env.storage.root, 'private');
const FOLDER = 'report-evidence';
const LINK_TTL_SECONDS = 3600;

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const TYPE_BY_EXT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** What the bytes really are (never trust the client's mimetype). */
export const sniffImage = (buf) => {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
};

export const storeEvidence = async ({ reportId, buffer, mimeType }) => {
  const dir = path.join(PRIVATE_ROOT, FOLDER, String(reportId));
  await fs.mkdir(dir, { recursive: true });
  const name = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.${EXT[mimeType]}`;
  await fs.writeFile(path.join(dir, name), buffer);
  const key = `${FOLDER}/${reportId}/${name}`;
  await blobPut({ visibility: 'private', key, buffer });
  return key;
};

const safePath = (key) => {
  const full = path.resolve(PRIVATE_ROOT, key);
  if (!full.startsWith(path.join(PRIVATE_ROOT, FOLDER) + path.sep)) return null;
  return full;
};

export const readEvidence = async (key) => {
  const full = safePath(key);
  if (!full) return null;
  try {
    return { buffer: await readLocalOrBlob({ visibility: 'private', key, filePath: full }), mimeType: TYPE_BY_EXT[path.extname(full).slice(1)] ?? 'application/octet-stream' };
  } catch {
    return null;
  }
};

const secret = () => process.env.EVIDENCE_URL_SECRET || env.internalApiKey || 'dev-evidence-secret';
const sign = (reportId, evidenceId, exp) =>
  crypto.createHmac('sha256', secret()).update(`${reportId}.${evidenceId}.${exp}`).digest('hex');

export const verifyEvidenceLink = ({ reportId, evidenceId, exp, sig }) => {
  const e = Number(exp);
  if (!Number.isFinite(e) || e * 1000 < Date.now() || typeof sig !== 'string') return false;
  const want = Buffer.from(sign(reportId, evidenceId, e));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
};

/** Console view of a report's screenshots, each with a fresh 1-hour link. */
export const evidenceLinks = (report) => {
  const exp = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
  const reportId = String(report._id);
  return (report.evidence ?? []).map((e) => {
    const id = String(e._id);
    return {
      id,
      url: `${env.storage.publicBaseUrl}${env.apiPrefix}/hotspots/report-evidence/${reportId}/${id}?exp=${exp}&sig=${sign(reportId, id, exp)}`,
      mimeType: e.mimeType ?? null,
      size: e.size ?? 0,
      uploadedAt: e.uploadedAt ?? null,
      from: 'reporter',
      expiresAt: new Date(exp * 1000),
    };
  });
};
