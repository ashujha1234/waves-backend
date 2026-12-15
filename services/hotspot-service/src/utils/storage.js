import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';
import { blobDelete, blobPut, blobUrl, isAzure } from './blobStore.js';

/**
 * Local-disk storage behind an S3-shaped interface, mirroring user-service.
 *
 * This service holds no sensitive documents — cover photos and requirement icons
 * are public by nature — so there is only a public root here. Identity documents
 * stay in user-service, which keeps its own private root.
 */
export const PUBLIC_ROOT = path.resolve(env.storage.root, 'public');

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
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
 *   cover-sunday-football-match-9e7c7d0b-20260816-124512.jpg
 *   requirement-shin-guard-20260816-124512.png
 */
export const buildFileName = ({ kind, parts = [], mimeType, originalName }) => {
  const ext =
    EXTENSIONS[mimeType] ||
    path.extname(originalName || '').replace('.', '').toLowerCase() ||
    'bin';
  const middle = parts.filter(Boolean).map((part) => slugify(part)).join('-');
  return `${[slugify(kind), middle, timestamp()].filter(Boolean).join('-')}.${ext}`;
};

export const ensureStorageDirs = async () => {
  for (const dir of ['covers', 'requirements']) {
    await fs.mkdir(path.join(PUBLIC_ROOT, dir), { recursive: true });
  }
  await ensureDefaultRequirementIcon();
};

/**
 * The grey tile every requirement wears until its real icon is uploaded.
 *
 * SVG rather than a PNG because it has to be written from code with no image
 * library, and because one file scales to whatever size the tile is drawn at.
 * Written on boot rather than committed as a binary so a fresh checkout with an
 * empty uploads directory still renders the create form.
 *
 * Never overwritten: replacing it is a deliberate act — drop your own file at
 * this key, or point `DEFAULT_REQUIREMENT_ICON` somewhere else — and a rewrite on
 * every boot would undo that silently.
 */
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" role="img" aria-label="Requirement">
  <rect width="48" height="48" rx="12" fill="#EFEBFF"/>
  <path d="M17 19V17a7 7 0 0 1 14 0v2h3a2 2 0 0 1 2 2v13a3 3 0 0 1-3 3H15a3 3 0 0 1-3-3V21a2 2 0 0 1 2-2h3Zm3 0h8v-2a4 4 0 0 0-8 0v2Z" fill="#8B7CF6"/>
</svg>
`;

export const ensureDefaultRequirementIcon = async () => {
  const target = path.join(PUBLIC_ROOT, env.storage.defaultRequirementIcon);
  try {
    await fs.access(target);
    return env.storage.defaultRequirementIcon;
  } catch {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, PLACEHOLDER_SVG, 'utf8');
    await blobPut({ key: env.storage.defaultRequirementIcon, buffer: Buffer.from(PLACEHOLDER_SVG, 'utf8') });
    return env.storage.defaultRequirementIcon;
  }
};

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
  return isAzure ? blobUrl(key) : `${env.storage.publicBaseUrl}/hotspot-uploads/${key}`;
};

/**
 * A requirement's icon, falling back to the shared placeholder.
 *
 * Never null, unlike `buildPublicUrl`: the create form draws a grid of tiles, and
 * a null here is a row of blank squares. A generic icon is a worse tile than the
 * real one and a far better screen than no tile at all.
 */
export const buildRequirementIconUrl = (key) =>
  buildPublicUrl(key) ?? buildPublicUrl(env.storage.defaultRequirementIcon);
