import { consoleClaims } from './adminAccess.js';
import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Verifies the access token issued by auth-service using the shared secret.
 * The raw token is kept on the request because this service forwards it when
 * reading from user-service — see services/userService.client.js.
 */
export const authenticate = (req, res, next) => {
  /**
   * Already verified, so verify nothing.
   *
   * Two routers are mounted at /hotspots — host tools first, so its
   * collection-level paths are not swallowed by /hotspots/:id — and both apply
   * this middleware to everything under their mount. Without this line every
   * request that falls through the first router pays for a second signature
   * check. Idempotent either way; this just stops it being wasteful.
   */
  if (req.user && req.accessToken) return next();

  const header = req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) {
    return next(new ApiError(401, 'Missing or malformed Authorization header', undefined, 'AUTH_REQUIRED'));
  }

  const token = header.slice(7);

  try {
    const payload = jwt.verify(token, env.jwt.accessSecret, { issuer: env.jwt.issuer });
    req.user = { id: payload.sub, email: payload.email, role: payload.role, ...consoleClaims(payload) };
    req.accessToken = token;
    return next();
  } catch (error) {
    const expired = error.name === 'TokenExpiredError';
    return next(
      new ApiError(
        401,
        expired ? 'Access token expired' : 'Invalid token',
        undefined,
        expired ? 'ACCESS_TOKEN_EXPIRED' : 'ACCESS_TOKEN_INVALID'
      )
    );
  }
};

export const requireRole =
  (...roles) =>
  (req, res, next) => {
    if (!req.user) return next(new ApiError(401, 'Authentication required', undefined, 'AUTH_REQUIRED'));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, 'Insufficient permissions'));
    }
    return next();
  };
