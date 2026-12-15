import { consoleClaims } from './adminAccess.js';
import { ApiError } from '../utils/ApiError.js';
import {
  accessTokenExpired,
  accessTokenInvalid,
  authHeaderMissing,
} from '../utils/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';

export const authenticate = (req, res, next) => {
  const header = req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) {
    return next(authHeaderMissing());
  }

  try {
    const payload = verifyAccessToken(header.slice(7));
    req.user = { id: payload.sub, email: payload.email, role: payload.role, ...consoleClaims(payload) };
    return next();
  } catch (error) {
    /**
     * Expired and invalid are separated on purpose, and it is the one place a
     * distinct code really earns its keep: on expiry a client should silently
     * refresh and retry, while on an invalid token it must send the user back to
     * sign in. Same status, opposite handling.
     */
    return next(error.name === 'TokenExpiredError' ? accessTokenExpired() : accessTokenInvalid());
  }
};
