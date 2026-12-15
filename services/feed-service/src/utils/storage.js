import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';
import { blobDelete, blobPut, blobUrl, isAzure } from './blobStore.js';

/**
 * Local-disk storage behind an S3-shaped interface, mirroring the other services.
 *
 * Everything here is public by nature — post photos, video and poster frames.
 * Access control happens at the API layer, not the file layer: a post's
 * visibility is enforced when the JSON is served, and the media key is only ever
 * handed to a viewer who already passed that check.
 */
export const PUBLIC_ROOT = path.resolve(env.storage.root, 'public');

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

export const slugify = (value, fallback = 'file') => {
  const slug = String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
};

const timestamp = () => {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
};

/**
 * Readable from `ls` alone:
 *   post-rahul-m-1-20260820-130512.jpg
 *   post-rahul-m-2-poster-20260820-130512.jpg
 */
export const buildFileName = ({ kind, parts = [], mimeType, originalName, extension }) => {
  const ext =
    extension ||
    EXTENSIONS[mimeType] ||
    path.extname(originalName || '').replace('.', '').toLowerCase() ||
    'bin';
  const middle = parts.filter(Boolean).map((part) => slugify(part)).join('-');
  return `${[slugify(kind), middle, timestamp()].filter(Boolean).join('-')}.${ext}`;
};

export const ensureStorageDirs = async () => {
  for (const dir of ['posts', 'stories', 'tmp']) {
    await fs.mkdir(path.join(PUBLIC_ROOT, dir), { recursive: true });
  }
};

export const absolutePath = (key) => path.join(PUBLIC_ROOT, key);

export const putObject = async ({ folder, fileName, buffer }) => {
  const dir = path.join(PUBLIC_ROOT, folder);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, fileName), buffer);
  const key = `${folder}/${fileName}`;
  await blobPut({ key, buffer });
  return key;
};

export const deleteObject = async ({ key }) => {
  if (!key || key.includes('..')) return;
  await fs.rm(path.join(PUBLIC_ROOT, key), { force: true });
  await blobDelete({ key });
};

export const buildPublicUrl = (key) => {
  if (!key) return null;
  return isAzure ? blobUrl(key) : `${env.storage.publicBaseUrl}/feed-uploads/${key}`;
};

/**
 * The shape half of a media object, in API form.
 *
 * `aspectRatio` is derived rather than stored so there is one source of truth,
 * and it is sent alongside the raw dimensions because clients want both: a ratio
 * to reserve the right box before the bytes land, and pixel sizes to pick a
 * sensible decode resolution.
 *
 * All three are null together on anything uploaded before dimensions were
 * recorded, and on a file that would not decode. Clients treat null as "unknown"
 * and fall back to a square — never as an error.
 */
export const buildDimensions = (media) => {
  const width = Number.isFinite(media?.width) && media.width > 0 ? media.width : null;
  const height = Number.isFinite(media?.height) && media.height > 0 ? media.height : null;

  return {
    width,
    height,
    // Rounded because four decimals is already finer than any layout can use,
    // and a full float here makes responses noisier to read.
    aspectRatio: width && height ? Number((width / height).toFixed(4)) : null,
  };
};
