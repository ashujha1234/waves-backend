import crypto from 'node:crypto';

import { env } from '../config/env.js';

/**
 * Encryption at rest for the two-step secret.
 *
 * Unlike a password, the authenticator secret cannot be hashed — the server
 * has to read it back to compute the expected code. So it is stored encrypted
 * (AES-256-GCM) and a database dump alone does not hand out working codes.
 *
 * The key comes from TWO_STEP_ENCRYPTION_KEY. Changing it makes every stored
 * secret unreadable, which turns two-step off in practice for everyone who had
 * it on — so treat it like the JWT secrets: set once, never rotate casually.
 */

const key = () => crypto.createHash('sha256').update(env.twoStep.encryptionKey).digest();

export const sealSecret = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
};

export const openSecret = (sealed) => {
  const [version, iv, tag, encrypted] = String(sealed).split(':');
  if (version !== 'v1') throw new Error('Unknown secret format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]).toString('utf8');
};
