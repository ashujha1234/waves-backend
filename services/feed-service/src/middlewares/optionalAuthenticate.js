import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';

/**
 * Attaches the caller when a valid token is present, and carries on quietly when
 * it is not.
 *
 * Used by the share-link route. A link pasted into a chat has to open for
 * someone who is not signed in — that is what makes it a share link — but a
 * viewer who *is* signed in should see a connections-only post their friend
 * sent them. So the token is optional, not absent.
 *
 * A malformed or expired token is treated as no token rather than a 401: the
 * link should still open the post it is allowed to show.
 */
export const optionalAuthenticate = (req, res, next) => {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return next();

  const token = header.slice(7);

  try {
    const payload = jwt.verify(token, env.jwt.accessSecret, { issuer: env.jwt.issuer });
    req.user = { id: payload.sub, email: payload.email, role: payload.role };
    req.accessToken = token;
  } catch {
    // Deliberately ignored — see above.
  }

  return next();
};
