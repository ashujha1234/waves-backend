import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { RefreshToken } from '../models/refreshToken.model.js';
import { getTokenExpiry, signAccessToken, signRefreshToken } from '../utils/jwt.js';
import { getOnboardingStatus } from './userService.client.js';

/**
 * Everything that turns a proven user into a signed-in session — shared by the
 * sign-in routes in auth.controller and the two-step step in
 * twoStep.controller, so both answer in exactly the same shape.
 */

export const issueTokens = async (user, { console: isConsole = false } = {}) => {
  const accessToken = signAccessToken(user, { console: isConsole });
  const refreshToken = signRefreshToken(user);

  await RefreshToken.create({
    user: user._id,
    token: refreshToken,
    expiresAt: getTokenExpiry(refreshToken),
    console: isConsole,
  });

  return { accessToken, refreshToken };
};

export const markLogin = async (user) => {
  user.lastLoginAt = new Date();
  await user.save({ validateBeforeSave: false });
};

/**
 * Where the account stands on the Terms & Consent screen.
 *
 * `required` is true until the account has agreed to the versions in force —
 * so a never-asked account and one that agreed to an older version both see
 * the screen. Nothing on the server is blocked by it: the app decides to show
 * the screen, the same way it reads `profile` to resume onboarding.
 */
export const consentView = (user) => {
  const consents = user.consents ?? {};
  const { termsVersion, privacyVersion } = env.consent;
  return {
    required:
      !consents.acceptedAt ||
      consents.termsVersion !== termsVersion ||
      consents.privacyVersion !== privacyVersion,
    termsVersion,
    privacyVersion,
    acceptedTermsVersion: consents.termsVersion ?? null,
    acceptedPrivacyVersion: consents.privacyVersion ?? null,
    acceptedAt: consents.acceptedAt ?? null,
    marketingOptIn: Boolean(consents.marketingOptIn),
  };
};

/**
 * True when the versions a client says it showed are the ones in force. A
 * version left out counts as the current one, the same rule as
 * POST /auth/me/consents.
 */
export const consentVersionsCurrent = ({ termsVersion, privacyVersion } = {}) =>
  (!termsVersion || termsVersion === env.consent.termsVersion) &&
  (!privacyVersion || privacyVersion === env.consent.privacyVersion);

/**
 * Records agreement to the versions in force plus the marketing box, on an
 * unsaved user. Shared by "Agree and continue" (POST /auth/me/consents) and
 * signup (the terms box on the register screen), so both store the same thing.
 */
export const applyConsent = (user, { marketingOptIn = false } = {}, now = new Date()) => {
  const marketingChanged = Boolean(user.consents?.marketingOptIn) !== marketingOptIn;

  user.set('consents.termsVersion', env.consent.termsVersion);
  user.set('consents.privacyVersion', env.consent.privacyVersion);
  user.set('consents.acceptedAt', now);
  user.set('consents.marketingOptIn', marketingOptIn);
  if (marketingChanged || !user.consents?.marketingUpdatedAt) {
    user.set('consents.marketingUpdatedAt', now);
  }
};

/**
 * The payload every successful sign-in returns: the account, its tokens, where
 * the profile wizard stands and where the account stands on consent.
 *
 * `profile: null` means user-service could not be reached. Sign-in still
 * succeeded — the client should fall back to calling GET /users/me/onboarding.
 * Making sign-in depend on another service being up would be a bad trade.
 */
export const signedInPayload = async (user, tokens) => ({
  user: user.toJSON(),
  ...tokens,
  profile: await getOnboardingStatus(tokens.accessToken),
  consent: consentView(user),
});

// --- two-step challenge -----------------------------------------------------

export const signTwoStepChallenge = (user) =>
  jwt.sign(
    { sub: String(user._id), type: 'two_step', jti: crypto.randomUUID() },
    env.twoStep.challengeSecret,
    { expiresIn: env.twoStep.challengeExpiresIn, issuer: env.jwt.issuer }
  );

/** Throws (any jsonwebtoken error) unless this is a live two-step challenge. */
export const verifyTwoStepChallenge = (token) => {
  const payload = jwt.verify(token, env.twoStep.challengeSecret, { issuer: env.jwt.issuer });
  if (payload.type !== 'two_step') throw new jwt.JsonWebTokenError('Wrong token type');
  return payload;
};

const maskEmail = (email) => {
  const [local, domain] = email.split('@');
  return `${local.slice(0, 2)}${'*'.repeat(Math.max(local.length - 2, 1))}@${domain}`;
};

/**
 * The one place a sign-in turns into a response.
 *
 * Two-step off (every account until its owner turns it on): tokens, exactly as
 * before. Two-step on: **no tokens** — a short-lived `challengeToken` instead,
 * spent at POST /auth/2fa/verify with a code from the authenticator app, a
 * backup code, or a code emailed via POST /auth/2fa/email. Status 200 either
 * way; the client branches on `data.twoStepRequired`.
 */
export const respondSignedIn = async (res, user, { status = 200, message } = {}) => {
  if (user.twoStep?.enabled) {
    return res.status(200).json({
      success: true,
      message: 'Enter the code from your authenticator app.',
      data: {
        twoStepRequired: true,
        challengeToken: signTwoStepChallenge(user),
        expiresIn: env.twoStep.challengeExpiresIn,
        methods: ['totp', 'backup_code', 'email'],
        email: maskEmail(user.email),
      },
    });
  }

  await markLogin(user);
  const tokens = await issueTokens(user);

  return res.status(status).json({
    success: true,
    ...(message ? { message } : {}),
    data: await signedInPayload(user, tokens),
  });
};
