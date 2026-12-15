import { consoleClaims } from './adminAccess.js';
import { verifyAccessToken } from '../utils/jwt.js';

/**
 * Attaches req.user when a valid bearer token is present, and does nothing when
 * it is absent or bad. Used by routes that accept either an authenticated admin
 * or a bootstrap key — the route itself decides whether what arrived is enough.
 */
export const optionalAuthenticate = (req, res, next) => {
  const header = req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) return next();

  try {
    const payload = verifyAccessToken(header.slice(7));
    req.user = { id: payload.sub, email: payload.email, role: payload.role, ...consoleClaims(payload) };
  } catch {
    // Deliberately ignored: an invalid token is treated as no token here.
  }

  return next();
};
