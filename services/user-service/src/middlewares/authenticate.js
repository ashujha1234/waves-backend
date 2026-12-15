import { consoleClaims } from './adminAccess.js';
import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Verifies the access token issued by auth-service. This service holds only the
 * shared secret — it never calls auth-service per request, so a login outage
 * does not take profile reads down with it.
 *
 * The raw token is kept on the request because this service now forwards it when
 * assembling the profile stats bar: the post and hotspot counts come from
 * feed-service and hotspot-service, and each applies its own visibility rules to
 * the number. Forwarding the caller's token rather than the internal key is what
 * makes a stranger's "24 Posts" mean 24 posts *they* can see — the same reason
 * hotspot-service keeps it for its reads from here.
 */
export const authenticate = (req, res, next) => {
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
