import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';
import { blobDelete, blobPut, blobUrl, isAzure, readLocalOrBlob } from './blobStore.js';

/**
 * Local-disk storage behind an S3-shaped interface.
 *
 * Two roots, and the split is the security boundary:
 *   uploads/public/   avatars, interest tiles, flags, document-type icons
 *                     -> served by express.static, guessable URLs are fine
 *   uploads/private/  KYC scans
 *                     -> NEVER served statically; reachable only through an
 *                        authenticated route with a signed, expiring token
 *
 * STORAGE_DRIVER=azure mirrors every write to Azure Blob under the same key
 * (public -> AZURE_PUBLIC_CONTAINER, private -> AZURE_PRIVATE_CONTAINER) and
 * points public URLs at Blob; see blobStore.js. Nothing outside this file knows
 * where bytes actually live.
 */

export const PUBLIC_ROOT = path.resolve(env.storage.root, 'public');
export const PRIVATE_ROOT = path.resolve(env.storage.root, 'private');

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
};

/** Filesystem-safe, lowercase, no runs of separators. */
export const slugify = (value, fallback = 'file') => {
  const slug = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
};

/** 20260816-104512 — sorts chronologically in a directory listing. */
const timestamp = () => {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
};

/**
 * Builds a filename a human can read at a glance, because "which file is this"
 * should be answerable from `ls` alone:
 *
 *   avatar-aman_sharma-66b1f0c2-20260816-104512.jpg
 *   kyc-aman_sharma-in-aadhaar-front-66b1f0c2-20260816-104512.pdf
 *   interest-hip-hop-20260816-104512.png
 *   flag-in-india-20260816-104512.png
 */
export const buildFileName = ({ kind, parts = [], mimeType, originalName }) => {
  const ext =
    EXTENSIONS[mimeType] || path.extname(originalName || '').replace('.', '').toLowerCase() || 'bin';
  const middle = parts.filter(Boolean).map((part) => slugify(part)).join('-');
  return [slugify(kind), middle, timestamp()].filter(Boolean).join('-') + `.${ext}`;
};

const rootFor = (visibility) => (visibility === 'private' ? PRIVATE_ROOT : PUBLIC_ROOT);

export const ensureStorageDirs = async () => {
  for (const dir of ['avatars', 'interests', 'flags', 'documents']) {
    await fs.mkdir(path.join(PUBLIC_ROOT, dir), { recursive: true });
  }
  await fs.mkdir(path.join(PRIVATE_ROOT, 'kyc'), { recursive: true });
  await fs.mkdir(path.join(PRIVATE_ROOT, 'files'), { recursive: true });
};

/**
 * @returns {string} storage key, e.g. "avatars/avatar-aman_sharma-...jpg".
 *   Keys are relative and never absolute paths — that is what lets the S3
 *   adapter drop in later without a migration.
 */
export const putObject = async ({ visibility = 'public', folder, fileName, buffer }) => {
  const dir = path.join(rootFor(visibility), folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, fileName), buffer);
  const key = `${folder}/${fileName}`;
  await blobPut({ visibility, key, buffer });
  return key;
};

export const deleteObject = async ({ visibility = 'public', key }) => {
  if (!key) return;
  // Reject traversal before touching the filesystem: a key is data, and data
  // that arrived from a database row still should not be able to escape the root.
  if (key.includes('..')) return;
  await fs.rm(path.join(rootFor(visibility), key), { force: true });
  await blobDelete({ visibility, key });
};

export const readObject = ({ visibility = 'private', key }) =>
  readLocalOrBlob({ visibility, key, filePath: path.join(rootFor(visibility), key) });

export const buildPublicUrl = (key) => {
  if (!key) return null;
  return isAzure ? blobUrl(key) : `${env.storage.publicBaseUrl}/uploads/${key}`;
};

/**
 * HMAC over key + expiry. Reviewers get a link that stops working in minutes,
 * so a URL copied out of an admin console is not a permanent leak of someone's
 * identity document.
 */
export const signKey = (key, expiresAt) =>
  crypto.createHmac('sha256', env.storage.signingSecret).update(`${key}:${expiresAt}`).digest('hex');

export const buildSignedUrl = (key, pathPrefix) => {
  const expiresAt = Date.now() + env.storage.signedUrlTtlSeconds * 1000;
  const signature = signKey(key, expiresAt);
  const params = new URLSearchParams({ expires: String(expiresAt), signature });
  return `${env.storage.publicBaseUrl}${pathPrefix}?${params.toString()}`;
};

export const verifySignature = (key, expires, signature) => {
  const expiresAt = Number(expires);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;

  const expected = signKey(key, expiresAt);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ''));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};
