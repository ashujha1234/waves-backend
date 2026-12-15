import fs from 'node:fs/promises';
import path from 'node:path';

import { env } from '../config/env.js';
import { blobUrl, isAzure } from './blobStore.js';

/**
 * Local-disk storage, mirroring feed-service.
 *
 * Attachments are served as static files under /chat-uploads, so the bytes are
 * not access controlled — anyone holding a URL can fetch it. The URL is only
 * ever handed to a member of the conversation, which is the same trade the
 * other services make for post media and avatars. File names carry a random
 * part so a URL cannot be guessed from another one.
 */
export const PUBLIC_ROOT = path.resolve(env.storage.root, 'public');

/** One folder per attachment kind, so `ls` alone tells you what is there. */
export const STORAGE_DIRS = ['images', 'videos', 'docs', 'voice', 'tmp'];

export const ensureStorageDirs = async () => {
  for (const dir of STORAGE_DIRS) {
    await fs.mkdir(path.join(PUBLIC_ROOT, dir), { recursive: true });
  }
};

export const publicUrl = (key) => {
  if (!key) return null;
  // STORAGE_DRIVER=azure: attachments are mirrored to Blob (see blobStore.js).
  return isAzure ? blobUrl(key) : `${env.storage.publicBaseUrl.replace(/\/+$/, '')}/chat-uploads/${key}`;
};
