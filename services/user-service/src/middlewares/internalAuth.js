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
 * Copied from feed-service's middleware of the same name. The callers are other
 * services — hotspot-service asking "has this person blocked that one?" before
 * a join request, notification-service checking who may message whom — and they
 * ask about two accounts at once, neither of which is necessarily the token
 * holder. A user token would be the wrong credential: the question is not one
 * any single user is entitled to have answered about somebody else.
 *
 * With INTERNAL_API_KEY unset, `env.internalApiKey` is undefined and nothing
 * matches, so the routes fail closed with 401 rather than open.
 */
export const internalAuth = (req, res, next) => {
  const provided = req.headers['x-internal-key'];

  if (!secretsMatch(provided, env.internalApiKey)) {
    return next(new ApiError(401, 'Invalid internal key'));
  }

  return next();
};
