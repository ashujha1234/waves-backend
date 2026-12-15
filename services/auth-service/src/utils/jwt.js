import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';

/**
 * `console` (AD-1): only the admin console sign-in passes it. The token then
 * also carries `adminRole` + `console: true`, which every admin route checks
 * (middlewares/adminAccess.js). App tokens stay exactly as before.
 */
export const signAccessToken = (user, { console: isConsole = false } = {}) =>
  jwt.sign(
    {
      sub: String(user._id),
      email: user.email,
      role: user.role,
      ...(isConsole && user.role === 'admin' && user.adminRole
        ? { adminRole: user.adminRole, console: true }
        : {}),
    },
    env.jwt.accessSecret,
    {
      expiresIn: env.jwt.accessExpiresIn,
      issuer: env.jwt.issuer,
    }
  );

/**
 * `jti` is required, not decorative: without it two refresh tokens minted for the
 * same user inside the same second are byte-identical (payload + iat + exp all
 * match), and the second one violates the unique index on RefreshToken.token.
 * That turns a normal login-right-after-register into a 409.
 */
export const signRefreshToken = (user) =>
  jwt.sign(
    { sub: String(user._id), type: 'refresh', jti: crypto.randomUUID() },
    env.jwt.refreshSecret,
    {
      expiresIn: env.jwt.refreshExpiresIn,
      issuer: env.jwt.issuer,
    }
  );

/**
 * Short-lived proof that the holder just passed an OTP challenge for this email.
 * Signed with a dedicated secret so it cannot be presented as an access token.
 */
export const signResetToken = (user) =>
  jwt.sign(
    { sub: String(user._id), email: user.email, type: 'password_reset' },
    env.jwt.resetSecret,
    {
      expiresIn: env.jwt.resetExpiresIn,
      issuer: env.jwt.issuer,
    }
  );

export const verifyAccessToken = (token) =>
  jwt.verify(token, env.jwt.accessSecret, { issuer: env.jwt.issuer });

export const verifyRefreshToken = (token) =>
  jwt.verify(token, env.jwt.refreshSecret, { issuer: env.jwt.issuer });

export const verifyResetToken = (token) => {
  const payload = jwt.verify(token, env.jwt.resetSecret, { issuer: env.jwt.issuer });
  if (payload.type !== 'password_reset') {
    throw new jwt.JsonWebTokenError('Wrong token type');
  }
  return payload;
};

/** Expiry as a Date, so it can be stored alongside the persisted refresh token. */
export const getTokenExpiry = (token) => new Date(jwt.decode(token).exp * 1000);
