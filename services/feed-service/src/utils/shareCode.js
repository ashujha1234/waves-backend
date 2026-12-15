import crypto from 'node:crypto';

import { env } from '../config/env.js';

const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LENGTH = 11;

/**
 * Random, not derived from the post id.
 *
 * A sequential or id-based code would let anyone walk /p/1, /p/2 and enumerate
 * every post, including ones they are not allowed to read. 11 characters from a
 * 56-character alphabet is far past guessing range, and the internal ObjectId
 * never leaves the service.
 *
 * Look-alike characters (l, I, 1, O, 0) are left out so a code read aloud or
 * typed by hand still resolves.
 */
export const generateShareCode = () => {
  const bytes = crypto.randomBytes(LENGTH);
  let code = '';
  for (let i = 0; i < LENGTH; i += 1) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
};

export const buildShareUrl = (shareCode) =>
  shareCode ? `${env.shareBaseUrl.replace(/\/$/, '')}/${shareCode}` : null;
