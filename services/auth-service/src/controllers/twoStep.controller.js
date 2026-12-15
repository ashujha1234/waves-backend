import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { User } from '../models/user.model.js';
import { notify } from '../services/notification.client.js';
import { consumeOtp, issueOtp } from '../services/otp.service.js';
import {
  issueTokens,
  markLogin,
  signedInPayload,
  verifyTwoStepChallenge,
} from '../services/session.service.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  accountDisabled,
  twoStepAlreadyOn,
  twoStepChallengeInvalid,
  twoStepCodeIncorrect,
  twoStepLocked,
  twoStepNotOn,
  twoStepSetupNotStarted,
} from '../utils/errors.js';
import { openSecret, sealSecret } from '../utils/secretBox.js';
import {
  generateTotpSecret,
  matchTotpStep,
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  totpUri,
} from '../utils/totp.js';
import { loadSignedInUser } from './auth.controller.js';

/**
 * Two-step verification with an authenticator app (Settings → Account →
 * Two-step verification), and the extra sign-in step it adds.
 *
 * No SMS and no provider: the app and this server compute the same 6 digits
 * from a shared secret and the clock (utils/totp.js). Backup codes cover a lost
 * phone; "Email me a code" at sign-in covers a phone left at home.
 */

export const SECRET_FIELDS = '+twoStep.secret +twoStep.pendingSecret +twoStep.backupCodes';

// No 0/O, 1/I/L — backup codes get read off paper and typed by hand.
const BACKUP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const normalizeBackupCode = (code) => String(code).replace(/[\s-]/g, '').toUpperCase();
export const hashBackupCode = (code) =>
  crypto.createHash('sha256').update(normalizeBackupCode(code)).digest('hex');

export const newBackupCodes = () =>
  Array.from({ length: env.twoStep.backupCodeCount }, () => {
    const raw = Array.from({ length: 10 }, () => BACKUP_ALPHABET[crypto.randomInt(BACKUP_ALPHABET.length)]).join('');
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });

export const backupCodesRemaining = (user) =>
  (user.twoStep?.backupCodes ?? []).filter((entry) => !entry.usedAt).length;

const looksLikeTotp = (code) => new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(String(code).trim());

// --- guessing limits --------------------------------------------------------

export const assertNotLocked = (user) => {
  const lockedUntil = user.twoStep?.lockedUntil;
  if (lockedUntil && lockedUntil > new Date()) {
    throw twoStepLocked(Math.ceil((lockedUntil - Date.now()) / 1000));
  }
};

/**
 * Counts a wrong code with `$inc` (parallel guesses cannot all read "0 so
 * far"), locks at TWO_STEP_MAX_ATTEMPTS, and always throws.
 */
const recordFailure = async (user) => {
  const { maxAttempts, lockSeconds } = env.twoStep;
  const updated = await User.findOneAndUpdate(
    { _id: user._id },
    { $inc: { 'twoStep.failures': 1 } },
    { new: true, projection: { 'twoStep.failures': 1 } }
  );
  const failures = updated?.twoStep?.failures ?? maxAttempts;

  if (failures >= maxAttempts) {
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          'twoStep.failures': 0,
          'twoStep.lockedUntil': new Date(Date.now() + lockSeconds * 1000),
        },
      }
    );
    throw twoStepLocked(lockSeconds);
  }
  throw twoStepCodeIncorrect(maxAttempts - failures);
};

const CLEAR_FAILURES = { $set: { 'twoStep.failures': 0 }, $unset: { 'twoStep.lockedUntil': 1 } };

/**
 * An authenticator code. The step is claimed atomically, so the same 6 digits
 * cannot be used twice, even by two requests racing each other.
 */
const spendTotp = async (user, code) => {
  const step = matchTotpStep(openSecret(user.twoStep.secret), code);
  if (step === null) return recordFailure(user);

  const { modifiedCount } = await User.updateOne(
    {
      _id: user._id,
      $or: [{ 'twoStep.lastUsedStep': { $lt: step } }, { 'twoStep.lastUsedStep': { $exists: false } }],
    },
    { ...CLEAR_FAILURES, $set: { ...CLEAR_FAILURES.$set, 'twoStep.lastUsedStep': step } }
  );
  if (!modifiedCount) return recordFailure(user);
  return 'totp';
};

/** A backup code: each works once, claimed atomically. */
const spendBackupCode = async (user, code) => {
  const hash = hashBackupCode(code);
  const { modifiedCount } = await User.updateOne(
    { _id: user._id, 'twoStep.backupCodes': { $elemMatch: { hash, usedAt: { $exists: false } } } },
    {
      ...CLEAR_FAILURES,
      $set: { ...CLEAR_FAILURES.$set, 'twoStep.backupCodes.$.usedAt': new Date() },
    }
  );
  if (!modifiedCount) return recordFailure(user);
  return 'backup_code';
};

/**
 * The second factor, by method. Without a method (turn off, new backup codes)
 * six digits mean the app and anything else a backup code.
 */
export const assertSecondFactor = async (user, code, method) => {
  assertNotLocked(user);
  const chosen = method ?? (looksLikeTotp(code) ? 'totp' : 'backup_code');
  if (chosen === 'totp') {
    if (!looksLikeTotp(code)) return recordFailure(user);
    return spendTotp(user, code);
  }
  return spendBackupCode(user, code);
};

const statusBody = (user) => ({
  enabled: Boolean(user.twoStep?.enabled),
  enabledAt: user.twoStep?.enabledAt ?? null,
  backupCodesRemaining: user.twoStep?.enabled ? backupCodesRemaining(user) : 0,
});

// --- settings ---------------------------------------------------------------

export const getTwoStep = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id, SECRET_FIELDS);
  res.status(200).json({ success: true, data: statusBody(user) });
});

/**
 * Step 1 of turning it on: a new secret, parked as `pendingSecret` until a
 * code from it comes back to /enable. Calling again replaces the pending one.
 *
 * `otpauthUrl` opens the authenticator app directly on the same phone (a QR
 * code cannot be scanned by the phone showing it); the app can also render it
 * as a QR for a second device. `secret` is for typing it in by hand.
 */
export const setupTwoStep = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id, SECRET_FIELDS);
  if (user.twoStep?.enabled) throw twoStepAlreadyOn();

  const secret = generateTotpSecret();
  user.set('twoStep.pendingSecret', sealSecret(secret));
  user.set('twoStep.pendingCreatedAt', new Date());
  await user.save({ validateBeforeSave: false });

  res.status(200).json({
    success: true,
    data: {
      secret,
      secretGrouped: secret.match(/.{1,4}/g).join(' '),
      otpauthUrl: totpUri({ secret, issuer: env.twoStep.issuer, accountName: user.email }),
      issuer: env.twoStep.issuer,
      accountName: user.email,
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
      expiresInSeconds: env.twoStep.setupTtlSeconds,
    },
  });
});

/**
 * Step 2: the first code from the app proves it was added correctly. Two-step
 * is on from here, and the backup codes are shown — **once**; only their
 * hashes are kept.
 */
export const enableTwoStep = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id, SECRET_FIELDS);
  if (user.twoStep?.enabled) throw twoStepAlreadyOn();

  const { pendingSecret, pendingCreatedAt } = user.twoStep ?? {};
  const fresh =
    pendingSecret &&
    pendingCreatedAt &&
    Date.now() - pendingCreatedAt.getTime() < env.twoStep.setupTtlSeconds * 1000;
  if (!fresh) throw twoStepSetupNotStarted();

  const step = matchTotpStep(openSecret(pendingSecret), req.body.code);
  if (step === null) throw twoStepCodeIncorrect();

  const backupCodes = newBackupCodes();
  const enabledAt = new Date();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'twoStep.enabled': true,
        'twoStep.enabledAt': enabledAt,
        'twoStep.secret': pendingSecret,
        'twoStep.lastUsedStep': step,
        'twoStep.backupCodes': backupCodes.map((code) => ({ hash: hashBackupCode(code) })),
        'twoStep.failures': 0,
      },
      $unset: { 'twoStep.pendingSecret': 1, 'twoStep.pendingCreatedAt': 1, 'twoStep.lockedUntil': 1 },
    }
  );

  // Critical type: delivered even when notifications are paused.
  notify({ userId: user._id, type: 'security.two_step_enabled', preview: 'Two-step verification was turned on' });

  res.status(200).json({
    success: true,
    message: 'Two-step verification is on. Save your backup codes somewhere safe.',
    data: { enabled: true, enabledAt, backupCodes, backupCodesRemaining: backupCodes.length },
  });
});

/** Off again — needs a current code (or a backup code), not just the session. */
export const disableTwoStep = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id, SECRET_FIELDS);
  if (!user.twoStep?.enabled) throw twoStepNotOn();

  await assertSecondFactor(user, req.body.code);

  await User.updateOne(
    { _id: user._id },
    { $set: { twoStep: { enabled: false, failures: 0 } } }
  );

  notify({ userId: user._id, type: 'security.two_step_disabled', preview: 'Two-step verification was turned off' });

  res.status(200).json({
    success: true,
    message: 'Two-step verification is off.',
    data: { enabled: false, enabledAt: null, backupCodesRemaining: 0 },
  });
});

/** A fresh set of backup codes; every old one stops working. */
export const regenerateBackupCodes = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id, SECRET_FIELDS);
  if (!user.twoStep?.enabled) throw twoStepNotOn();

  await assertSecondFactor(user, req.body.code);

  const backupCodes = newBackupCodes();
  await User.updateOne(
    { _id: user._id },
    { $set: { 'twoStep.backupCodes': backupCodes.map((code) => ({ hash: hashBackupCode(code) })) } }
  );

  notify({
    userId: user._id,
    type: 'security.backup_codes_regenerated',
    preview: 'New backup codes were made. The old ones no longer work',
  });

  res.status(200).json({
    success: true,
    message: 'New backup codes made. The old ones no longer work.',
    data: { backupCodes, backupCodesRemaining: backupCodes.length },
  });
});

// --- the sign-in step -------------------------------------------------------

const loadChallengedUser = async (challengeToken) => {
  let payload;
  try {
    payload = verifyTwoStepChallenge(challengeToken);
  } catch {
    throw twoStepChallengeInvalid();
  }
  const user = await User.findById(payload.sub).select(SECRET_FIELDS);
  if (!user || user.isDeleted()) throw twoStepChallengeInvalid();
  if (!user.isActive) throw accountDisabled();
  return user;
};

/**
 * Sign-in step 2: the challenge from step 1 plus a code. Answers with the same
 * payload as any sign-in (tokens, `profile`, `consent`).
 */
export const verifyTwoStep = asyncHandler(async (req, res) => {
  const { challengeToken, code, method } = req.body;
  const user = await loadChallengedUser(challengeToken);

  let used = null;
  if (user.twoStep?.enabled) {
    if (method === 'email') {
      assertNotLocked(user);
      // Attempts on an emailed code are counted by the code itself.
      await consumeOtp(user.email, 'two_step', code);
      await User.updateOne({ _id: user._id }, CLEAR_FAILURES);
      used = 'email';
    } else {
      used = await assertSecondFactor(user, code, method);
    }
  }
  // (Two-step turned off between the two steps: the password step stands.)

  await markLogin(user);
  const tokens = await issueTokens(user);
  const fresh = await User.findById(user._id).select('+twoStep.backupCodes');

  res.status(200).json({
    success: true,
    message: 'Signed in.',
    data: {
      ...(await signedInPayload(fresh, tokens)),
      twoStep: { method: used, backupCodesRemaining: backupCodesRemaining(fresh) },
    },
  });
});

/** "Email me a code instead" on the two-step screen. */
export const emailTwoStepCode = asyncHandler(async (req, res) => {
  const user = await loadChallengedUser(req.body.challengeToken);
  if (!user.twoStep?.enabled) throw twoStepNotOn();

  const code = await issueOtp(user.email, 'two_step');

  res.status(200).json({
    success: true,
    message: `Code sent to your email. It expires in ${env.otp.ttlSeconds} seconds.`,
    data: {
      sent: true,
      expiresInSeconds: env.otp.ttlSeconds,
      resendAfterSeconds: env.otp.ttlSeconds,
      ...(env.otp.exposeInResponse && code ? { devCode: code } : {}),
    },
  });
});
