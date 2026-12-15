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
 * Called by other services, never by a client — hotspot-service, when the seats
 * behind a hotspot group change (slice 8). A user token would be wrong: the
 * caller is a service acting on a decision already authorised elsewhere.
 *
 * The key is compared in constant time and the route is never reachable without
 * INTERNAL_API_KEY being configured, which assertRequiredEnv enforces at boot.
 */
export const internalAuth = (req, res, next) => {
  const provided = req.headers['x-internal-key'];

  if (!secretsMatch(provided, env.internalApiKey)) {
    return next(new ApiError(401, 'Invalid internal key'));
  }

  return next();
};
