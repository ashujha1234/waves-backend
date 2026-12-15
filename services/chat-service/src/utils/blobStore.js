import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';

/**
 * Optional Azure Blob Storage mirror for uploads.
 *
 * STORAGE_DRIVER=local (the default): every function here is a no-op and files
 * live only under UPLOAD_ROOT, exactly as before.
 *
 * STORAGE_DRIVER=azure: files are still written to local disk first — ffmpeg,
 * ffprobe and the signed private-download routes all want a real path — and are
 * then uploaded to Blob under the SAME key. Public URLs point at Blob (or the
 * CDN in AZURE_PUBLIC_URL), so every server instance and every developer
 * machine sees the same file no matter which one received the upload. Reads
 * fall back to Blob when the local copy is missing.
 *
 * Keys are never rewritten, so moving an existing environment over is a copy of
 * the uploads folders (tools/migrateUploadsToAzure.mjs) and no database change.
 *
 * This file is identical in user, feed, hotspot and chat services; only the
 * container names in each service's .env differ.
 */

const CONTENT_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  opus: 'audio/opus',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
};

const azure = env.storage.azure;
export const isAzure = env.storage.driver === 'azure';

if (isAzure) {
  // Fail at boot, not on the first upload hours later.
  if (!azure.connectionString) {
    throw new Error('STORAGE_DRIVER=azure needs AZURE_STORAGE_CONNECTION_STRING');
  }
  if (!azure.publicContainer) {
    throw new Error('STORAGE_DRIVER=azure needs AZURE_PUBLIC_CONTAINER');
  }
}

/** Blob endpoint from the connection string, e.g. https://acct.blob.core.windows.net */
const accountUrl = () => {
  const parts = Object.fromEntries(
    String(azure.connectionString || '')
      .split(';')
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf('=');
        return [pair.slice(0, at), pair.slice(at + 1)];
      })
  );
  if (parts.BlobEndpoint) return parts.BlobEndpoint.replace(/\/+$/, '');
  const protocol = parts.DefaultEndpointsProtocol || 'https';
  const suffix = parts.EndpointSuffix || 'core.windows.net';
  return `${protocol}://${parts.AccountName}.blob.${suffix}`;
};

let servicePromise = null;
const serviceClient = () => {
  // Imported lazily so local mode never loads the SDK.
  servicePromise ??= import('@azure/storage-blob').then(({ BlobServiceClient }) =>
    BlobServiceClient.fromConnectionString(azure.connectionString)
  );
  return servicePromise;
};

const containerFor = (visibility) => {
  if (visibility !== 'private') return azure.publicContainer;
  if (!azure.privateContainer) {
    throw new Error('A private upload needs AZURE_PRIVATE_CONTAINER in this service');
  }
  return azure.privateContainer;
};

const assertKey = (key) => {
  if (!key || key.includes('..') || key.startsWith('/')) throw new Error(`Bad storage key: ${key}`);
};

const blobClient = async (visibility, key) => {
  assertKey(key);
  const service = await serviceClient();
  return service.getContainerClient(containerFor(visibility)).getBlockBlobClient(key);
};

export const contentTypeOf = (key) =>
  CONTENT_TYPES[path.extname(key).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** Uploads one object. Pass `buffer`, or `filePath` for a file already on disk. */
export const blobPut = async ({ visibility = 'public', key, buffer, filePath }) => {
  if (!isAzure) return;
  const data = buffer ?? (await fs.readFile(filePath));
  const client = await blobClient(visibility, key);
  await client.uploadData(data, {
    blobHTTPHeaders: {
      blobContentType: contentTypeOf(key),
      // Keys carry a timestamp or random part, so a day of caching is safe.
      blobCacheControl: visibility === 'private' ? 'private, no-store' : 'public, max-age=86400',
    },
  });
};

export const blobGet = async ({ visibility = 'public', key }) => {
  const client = await blobClient(visibility, key);
  return client.downloadToBuffer();
};

export const blobDelete = async ({ visibility = 'public', key }) => {
  if (!isAzure || !key || key.includes('..')) return;
  const client = await blobClient(visibility, key);
  await client.deleteIfExists();
};

/** Public URL of a key in the public container (or behind AZURE_PUBLIC_URL). */
export const blobUrl = (key) => {
  if (!key) return null;
  const base = (azure.publicUrl || `${accountUrl()}/${azure.publicContainer}`).replace(/\/+$/, '');
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
};

/**
 * Reads a local file, falling back to Blob when this machine does not have it
 * (an upload received by another instance). Local mode just reads the disk.
 */
export const readLocalOrBlob = async ({ visibility = 'public', key, filePath }) => {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (!isAzure || error.code !== 'ENOENT') throw error;
    return blobGet({ visibility, key });
  }
};
