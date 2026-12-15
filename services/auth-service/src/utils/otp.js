import crypto from 'node:crypto';

import bcrypt from 'bcryptjs';

import { env } from '../config/env.js';

/**
 * Generates a zero-padded numeric code using a CSPRNG.
 *
 * Math.random() would be wrong here — it is seeded predictably and a login code
 * is a credential. crypto.randomInt is uniform and unpredictable.
 */
export const generateOtp = (length = env.otp.length) => {
  const max = 10 ** length;
  return String(crypto.randomInt(0, max)).padStart(length, '0');
};

export const hashOtp = (code) => bcrypt.hash(code, env.bcryptRounds);

/**
 * bcrypt.compare is already constant-time for a given hash, which is what keeps
 * a timing side channel from leaking how many leading digits were correct.
 */
export const verifyOtp = (code, codeHash) => bcrypt.compare(code, codeHash);
