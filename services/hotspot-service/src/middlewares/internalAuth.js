import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/** Length-safe constant-time compare — timingSafeEqual throws on length mismatch. */
const secretsMatch = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
};

/**
 * Guards the /internal routes, which carry no user token.
 *
 * Copied from feed-service. Called by user-service, not by a client — the
 * Delete Account summary and cleanup. A user token would be wrong here: the
 * caller is a service acting on a decision already authorised elsewhere, about an
 * account whose token may already be revoked.
 *
 * The key is compared in constant time. With INTERNAL_API_KEY unset nothing can
 * match, so every /internal call is refused (fails closed). Never exposed by the
 * gateway.
 */
export const internalAuth = (req, res, next) => {
  const provided = req.headers['x-internal-key'];

  if (!secretsMatch(provided, env.internalApiKey)) {
    return next(new ApiError(401, 'Invalid internal key'));
  }

  return next();
};
