import { consoleClaims } from './adminAccess.js';
import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Verifies the access token issued by auth-service using the shared secret.
 * The raw token is kept on the request because this service forwards it when
 * reading from user-service — see services/userService.client.js.
 */

/**
 * The verify step on its own, shared with the socket handshake so a REST call
 * and a socket connection accept exactly the same tokens. Throws
 * jsonwebtoken's own errors; callers map them to a code.
 */
export const verifyAccessToken = (token) => {
  const payload = jwt.verify(token, env.jwt.accessSecret, { issuer: env.jwt.issuer });
  return { id: payload.sub, email: payload.email, role: payload.role, ...consoleClaims(payload) };
};

export const authenticate = (req, res, next) => {
  const header = req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) {
    return next(new ApiError(401, 'Missing or malformed Authorization header', undefined, 'AUTH_REQUIRED'));
  }

  const token = header.slice(7);

  try {
    req.user = verifyAccessToken(token);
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
