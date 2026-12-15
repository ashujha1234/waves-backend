import crypto from 'node:crypto';

import { env } from '../config/env.js';
import {
  findLivePendingRegistration,
  PendingRegistration,
  stageRegistration,
} from '../models/pendingRegistration.model.js';
import { RefreshToken } from '../models/refreshToken.model.js';
import { User } from '../models/user.model.js';
import { verifyGoogleIdToken } from '../services/google.service.js';
import { consumeOtp, issueOtp } from '../services/otp.service.js';
import { notify } from '../services/notification.client.js';
import {
  applyConsent,
  consentVersionsCurrent,
  consentView,
  issueTokens,
  markLogin,
  respondSignedIn,
  signedInPayload,
} from '../services/session.service.js';
import { getUsername } from '../services/userService.client.js';
import {
  accountDisabled,
  accountNotFound,
  accountUsesSocialLogin,
  adminSetupRefused,
  alreadyAdmin,
  appleNotImplemented,
  currentPasswordIncorrect,
  emailChangeNotPending,
  emailSameAsCurrent,
  emailTaken,
  invalidCredentials,
  newEmailTaken,
  noAccountForEmail,
  noPasswordToChange,
  noPasswordToReset,
  passwordChangeLocked,
  passwordMatchesIdentity,
  passwordReused,
  passwordSameAsCurrent,
  registrationNotStarted,
  registrationExpired,
  resetTokenInvalid,
  sessionExpired,
} from '../utils/errors.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  signAccessToken,
  signResetToken,
  verifyRefreshToken,
  verifyResetToken,
} from '../utils/jwt.js';
import { logger } from '../utils/logger.js';
import { sendEmailChangedAlert } from '../utils/mailer.js';

/**
 * What the code is for, in words the user is already looking at on screen.
 */
const PURPOSE_WORDING = {
  login: 'to sign in',
  register: 'to finish signing up',
  password_reset: 'to reset your password',
  email_change: 'to confirm your new email',
};

/**
 * Builds the "code sent" body.
 *
 * The message names the address the code went to and how long it lasts, because
 * both are things the user is about to wonder. `purpose` comes back too so a
 * client that reuses one verify screen knows which flow it is in.
 *
 * `devCode` rides along only when OTP_DEBUG_EXPOSE is on — see
 * env.otp.exposeInResponse for why it can never be on in production.
 */
const otpSentBody = (code, { email, purpose } = {}) => ({
  success: true,
  message: `Code sent to ${email}. It expires in ${env.otp.ttlSeconds} seconds.`,
  data: {
    email,
    purpose,
    sent: true,
    reason: PURPOSE_WORDING[purpose] ?? 'to continue',
    expiresInSeconds: env.otp.ttlSeconds,
    resendAfterSeconds: env.otp.ttlSeconds,
    ...(env.otp.exposeInResponse && code ? { devCode: code } : {}),
  },
});

/**
 * Step one of two: park the details and email a code. **No account is created
 * here.**
 *
 * Nothing lands in `users` until the code comes back to
 * `POST /auth/otp/verify` with `purpose=register`. Until then the address
 * cannot log in, cannot be found, and cannot be sent a password reset — because
 * there is nothing to find. That is the point: an address nobody has proven they
 * own should not become an account.
 *
 * The password is bcrypt-hashed before it is parked, never held in the clear.
 *
 * Answering 409 for an address that already has an account is a deliberate
 * exception to this service's usual enumeration-resistance. The register screen
 * has to be able to say "that email is taken", and any signup form reveals the
 * same thing by rejecting a duplicate — so hiding it here would cost usability
 * and buy nothing.
 */
export const register = asyncHandler(async (req, res) => {
  const { email, password, acceptedTerms, termsVersion, privacyVersion, marketingOptIn } = req.body;

  if (await User.exists({ email })) {
    throw emailTaken();
  }

  // The terms box. Versions left out are the ones in force right now; whether
  // they still are is checked when the account is created.
  const consent =
    acceptedTerms === true
      ? {
          termsVersion: termsVersion || env.consent.termsVersion,
          privacyVersion: privacyVersion || env.consent.privacyVersion,
          marketingOptIn: marketingOptIn === true,
        }
      : null;

  await stageRegistration({ email, password, consent });
  const code = await issueOtp(email, 'register');

  // 202, not 201: the request was accepted, but the account it asks for does not
  // exist yet.
  res.status(202).json({
    success: true,
    message: 'Verify the code sent to your email to finish signing up.',
    data: {
      email,
      verificationRequired: true,
      purpose: 'register',
      expiresInSeconds: env.otp.ttlSeconds,
      registrationExpiresInSeconds: env.pendingRegistration.ttlSeconds,
      ...(env.otp.exposeInResponse && code ? { devCode: code } : {}),
    },
  });
});

/**
 * Step two: the parked registration becomes a real account.
 *
 * Called from verifyOtpCode once the code checks out. The hash is carried across
 * as-is — see the `passwordAlreadyHashed` flag in the User model for why it must
 * not be re-hashed.
 *
 * `emailVerifiedAt` is stamped at creation rather than left for later: passing
 * the emailed challenge is exactly what verification means, and this account has
 * no other way to have come into existence.
 */
const completeRegistration = async (email) => {
  const pending = await findLivePendingRegistration(email);

  if (!pending) {
    throw registrationExpired();
  }

  // A race, or a second tab: the account got created between the code check and
  // here. Treat it as done rather than failing the user's second tap.
  const existing = await User.findOne({ email });
  if (existing) {
    await pending.deleteOne();
    return existing;
  }

  const user = new User({
    email: pending.email,
    password: pending.passwordHash,
    providers: ['local'],
    emailVerifiedAt: new Date(),
  });
  // Terms ticked at signup and still the versions in force: no consent screen.
  // Stale versions are dropped quietly — the account sees the screen instead.
  if (pending.consent?.termsVersion && consentVersionsCurrent(pending.consent)) {
    applyConsent(user, { marketingOptIn: Boolean(pending.consent.marketingOptIn) });
  }
  user.$locals.passwordAlreadyHashed = true;
  await user.save();

  // The staged copy has served its purpose; leaving a password hash lying around
  // after it is no longer needed is pure downside.
  await pending.deleteOne();

  return user;
};

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email }).select('+password');

  /**
   * One message for both "no such account" and "wrong password".
   *
   * Kept merged even though the code endpoints now say plainly whether an
   * address is registered, so the honest reason is not enumeration-resistance
   * any more. It is that splitting them here helps nobody: the user has already
   * typed a password, so "no account" and "wrong password" lead to the same next
   * move, while a distinct answer would hand a credential-stuffing script a free
   * filter for which addresses are worth attacking.
   */
  // A deleted account answers exactly like an unknown one. Its email has been
  // scrubbed so this lookup should already miss; the check is the belt to that
  // brace, and it must come before the no-password branch, because deletion
  // clears the password and would otherwise answer "use Google".
  if (!user || user.isDeleted()) {
    throw invalidCredentials();
  }

  // A social-only account has no password to compare. Say so plainly instead of
  // returning "invalid password" and leaving the user stuck retyping forever.
  if (!user.hasPassword()) {
    const provider = user.providers.find((entry) => entry !== 'local') || 'social';
    throw accountUsesSocialLogin(provider);
  }

  if (!(await user.comparePassword(password))) {
    throw invalidCredentials();
  }

  if (!user.isActive) {
    throw accountDisabled();
  }

  // Tokens — or, with two-step on, a challenge for the code (session.service).
  await respondSignedIn(res, user, { message: 'Signed in.' });
});

/**
 * Says plainly what happened, rather than the identical-for-every-case answer
 * this endpoint used to give.
 *
 * The old response ("If that email is registered, a code has been sent.") was
 * there to stop anyone testing which addresses have accounts. That protection
 * turns out to be worth almost nothing here: `POST /auth/register` already
 * answers 409 for a taken address, and it has to — every signup form on the
 * internet tells you when an email is already in use. So the same fact was
 * already discoverable one endpoint over, while this screen was left unable to
 * tell a user the one thing they needed to know.
 *
 * Being vague in one place and clear in another is not security, it is just a
 * worse product. What actually protects these endpoints is elsewhere and
 * unchanged: codes are hashed, single-use, expire in a minute, allow five
 * attempts, and are throttled per address.
 *
 * Every case answers distinctly:
 *
 *   register  + parked signup       -> 200, code sent
 *   register  + already an account  -> 409 EMAIL_TAKEN, sign in instead
 *   register  + nothing at all      -> 404 REGISTRATION_NOT_STARTED
 *   login     + active account      -> 200, code sent
 *   login     + no account          -> 404 ACCOUNT_NOT_FOUND, sign up first
 *   login     + disabled account    -> 403 ACCOUNT_DISABLED
 *   reset     + password account    -> 200, code sent
 *   reset     + social-only account -> 400 ACCOUNT_HAS_NO_PASSWORD
 *   any       + too many requests   -> 429 OTP_RATE_LIMITED with a countdown
 */
export const requestOtp = asyncHandler(async (req, res) => {
  const { email, purpose } = req.body;

  if (purpose === 'register') {
    // A register code belongs to a parked signup, not to an account. Resending
    // is what the countdown on the verify screen calls at 00:00.
    const pending = await findLivePendingRegistration(email);

    if (!pending) {
      // Distinguish the two reasons there is no parked signup: the address is
      // already taken, or nothing was ever started. They need opposite actions.
      if (await User.exists({ email })) throw emailTaken();
      throw registrationNotStarted();
    }

    const code = await issueOtp(email, 'register');
    return res.status(200).json(otpSentBody(code, { email, purpose }));
  }

  const user = await User.findOne({ email }).select('+password');
  if (!user || user.isDeleted()) throw noAccountForEmail();
  if (!user.isActive) throw accountDisabled();

  if (purpose === 'password_reset' && !user.hasPassword()) {
    const provider = user.providers.find((entry) => entry !== 'local') || 'social';
    throw noPasswordToReset(provider);
  }

  const code = await issueOtp(email, purpose);
  return res.status(200).json(otpSentBody(code, { email, purpose }));
});

export const verifyOtpCode = asyncHandler(async (req, res) => {
  const { email, code, purpose } = req.body;

  await consumeOtp(email, purpose, code);

  /**
   * `register` is the one purpose where there is no account to look up — the
   * code proves the address, and only then does the account come into being.
   * The response is deliberately identical to what `POST /auth/register` used to
   * return, so the client's success path does not change shape.
   *
   * A code minted for one purpose is never spendable on another, so a login code
   * cannot be used to complete a signup, or the reverse.
   */
  if (purpose === 'register') {
    const created = await completeRegistration(email);
    const tokens = await issueTokens(created);

    return res.status(201).json({
      success: true,
      message: 'Account created. Welcome!',
      data: await signedInPayload(created, tokens),
    });
  }

  const user = await User.findOne({ email });
  // Split apart: "no such account" and "account disabled" need different words
  // and different next steps on screen.
  if (!user || user.isDeleted()) throw accountNotFound();
  if (!user.isActive) throw accountDisabled();

  // Passing an emailed challenge proves control of the inbox.
  if (!user.emailVerifiedAt) {
    user.emailVerifiedAt = new Date();
    await user.save({ validateBeforeSave: false });
  }

  if (purpose === 'password_reset') {
    return res.status(200).json({
      success: true,
      message: 'Code verified. Choose a new password.',
      data: { resetToken: signResetToken(user), expiresIn: env.jwt.resetExpiresIn },
    });
  }

  // An emailed code proves the inbox, not the authenticator — two-step still
  // applies on this path.
  return respondSignedIn(res, user);
});

/**
 * "Forgot Password?" — same explicit answers as requestOtp, for the same
 * reasons. A user who mistyped their email deserves to be told so, rather than
 * staring at a verify screen waiting for a code that was never sent.
 */
export const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;

  const user = await User.findOne({ email }).select('+password');
  if (!user || user.isDeleted()) throw noAccountForEmail();
  if (!user.isActive) throw accountDisabled();

  if (!user.hasPassword()) {
    const provider = user.providers.find((entry) => entry !== 'local') || 'social';
    throw noPasswordToReset(provider);
  }

  const code = await issueOtp(email, 'password_reset');

  res.status(200).json(otpSentBody(code, { email, purpose: 'password_reset' }));
});

export const resetPassword = asyncHandler(async (req, res) => {
  const { resetToken, newPassword } = req.body;

  let payload;
  try {
    payload = verifyResetToken(resetToken);
  } catch {
    throw resetTokenInvalid();
  }

  const user = await User.findById(payload.sub).select('+password +previousPasswordHash');
  if (!user || user.isDeleted()) throw accountNotFound();
  if (!user.isActive) throw accountDisabled();

  // The screen promises "new password should be different from previous", and
  // Change password promises "different from your last password". Both hold
  // here too, or Forgot Password would be the way round the second promise.
  if (user.hasPassword() && (await user.comparePassword(newPassword))) {
    throw passwordSameAsCurrent();
  }
  if (await user.matchesPreviousPassword(newPassword)) {
    throw passwordReused();
  }

  // setPassword remembers the outgoing hash and stamps passwordChangedAt.
  user.setPassword(newPassword);
  if (!user.providers.includes('local')) user.providers.push('local');
  await user.save();

  // Whoever held a session before the reset should not keep it — that is the
  // whole point of resetting a password you think someone else knows.
  await RefreshToken.updateMany(
    { user: user._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } }
  );

  res.status(200).json({ success: true, message: 'Password updated. Sign in again.' });
});

export const googleSignIn = asyncHandler(async (req, res) => {
  const { googleId, email, name } = await verifyGoogleIdToken(req.body.idToken);

  // A deleted row is never matched: deletion unsets googleId and scrubs the
  // email, and this filter guarantees it even for a row deleted before that.
  let user = await User.findOne({
    $or: [{ googleId }, { email }],
    deletedAt: { $exists: false },
  });

  if (!user) {
    user = await User.create({
      email,
      name,
      googleId,
      providers: ['google'],
      emailVerifiedAt: new Date(),
    });
  } else {
    // Existing local account with the same verified email: link it rather than
    // creating a second account for the same person.
    if (!user.googleId) user.googleId = googleId;
    if (!user.providers.includes('google')) user.providers.push('google');
    if (!user.emailVerifiedAt) user.emailVerifiedAt = new Date();
    if (!user.name && name) user.name = name;
    await user.save({ validateBeforeSave: false });
  }

  if (!user.isActive) {
    throw accountDisabled();
  }

  // Same shape as the other sign-ins now (adds `profile` and `consent`), and
  // the same two-step gate.
  await respondSignedIn(res, user);
});

export const appleSignIn = asyncHandler(async () => {
  // The developer-facing reason (Team ID, Key ID, Service ID, .p8 key still
  // needed) belongs in the docs, not on a user's screen.
  throw appleNotImplemented();
});

export const refresh = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    throw sessionExpired();
  }

  const stored = await RefreshToken.findOne({ token: refreshToken });
  if (!stored || stored.revokedAt) {
    throw sessionExpired();
  }

  const user = await User.findById(payload.sub);
  if (!user) throw accountNotFound();
  // Deletion revokes every refresh token already; answering like an expired
  // session rather than "not found" keeps a deleted account indistinguishable
  // from a signed-out one.
  if (user.isDeleted()) throw sessionExpired();
  if (!user.isActive) throw accountDisabled();

  // A console session ends when the account stops being a console admin
  // (removed from the team, or no role) — AD-1.
  if (stored.console && (user.role !== 'admin' || !user.adminRole)) throw sessionExpired();

  // Rotation: the presented token dies as soon as a new pair is handed out.
  stored.revokedAt = new Date();
  await stored.save();

  const tokens = await issueTokens(user, { console: stored.console });
  if (stored.console) {
    await User.updateOne({ _id: user._id }, { $set: { adminActiveAt: new Date() } });
  }

  res.status(200).json({ success: true, data: tokens });
});

export const logout = asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  await RefreshToken.updateOne(
    { token: refreshToken, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } }
  );

  res.status(200).json({ success: true, message: 'Logged out' });
});

/**
 * The account as the Settings → Account and Email screens need it.
 *
 * Every field the old response carried is still here, unchanged, at the same
 * level — the additions sit alongside them so existing callers do not notice.
 *
 *   - `emailAddedAt` — "Added 12 Mar 2026" under the current email: when the
 *     address became this account's, i.e. the last change, else signup.
 *   - `pendingEmail` — set while a change waits for its code; lets the app
 *     reopen the Verify screen instead of starting over.
 *   - `phone` — E.164, null until one is added through POST /auth/phone.
 *     `phoneVerification.available` is false while Firebase is not configured,
 *     so the app can keep the Phone row on "coming soon".
 *   - `hasPassword` — false for a Google-only account, which has nothing for
 *     Change password to change (that route answers 409).
 *   - `twoStepEnabled` — authenticator-app two-step (POST /auth/2fa/*).
 *   - `consent` — the Terms & Consent state, same block as on sign-in.
 */
export const accountView = (user) => ({
  ...user.toJSON(),
  emailVerifiedAt: user.emailVerifiedAt ?? null,
  emailAddedAt: user.emailChangedAt ?? user.createdAt,
  pendingEmail: user.pendingEmail ?? null,
  phone: user.phone ?? null,
  phoneVerifiedAt: user.phoneVerifiedAt ?? null,
  phoneVerification: {
    available: Boolean(env.firebase.projectId) || env.firebase.phoneDevBypass,
  },
  hasPassword: user.hasPassword(),
  passwordChangedAt: user.passwordChangedAt ?? null,
  twoStepEnabled: Boolean(user.twoStep?.enabled),
  consent: consentView(user),
});

export const me = asyncHandler(async (req, res) => {
  // +password only so hasPassword can be answered; toJSON strips it again.
  const user = await User.findById(req.user.id).select('+password');
  // The token verified, so the account existed a moment ago — it has since been
  // deleted. Signing in again is the only way forward.
  if (!user || user.isDeleted()) throw accountNotFound();

  res.status(200).json({ success: true, data: accountView(user) });
});

/**
 * The signed-in account, refusing one that has been deleted or disabled since
 * its access token was issued. Access tokens cannot be revoked, so every
 * settings write re-checks the row rather than trusting the token.
 */
export const loadSignedInUser = async (userId, select) => {
  const query = User.findById(userId);
  if (select) query.select(select);
  const user = await query;
  if (!user || user.isDeleted()) throw accountNotFound();
  if (!user.isActive) throw accountDisabled();
  return user;
};

const socialProvider = (user) => user.providers.find((entry) => entry !== 'local') || 'social';

/**
 * "Not your email or username", case-insensitively. The email local part is
 * included because "aayushi@gmail.com" → "aayushi" is the password people
 * actually pick, not the full address.
 *
 * The username lives in user-service. It is fetched only when the cheap local
 * comparisons pass; if user-service cannot answer, that one comparison is
 * skipped (and logged by the client) rather than blocking the change — see
 * getUsername.
 */
const assertNotIdentity = async (candidate, user, authorization) => {
  const lowered = candidate.toLowerCase();
  const [localPart] = user.email.split('@');
  if (lowered === user.email || lowered === localPart) throw passwordMatchesIdentity();

  const username = await getUsername(authorization);
  if (username && lowered === String(username).toLowerCase()) throw passwordMatchesIdentity();
};

/**
 * The "current password" check on Change password, with a lockout: after
 * PASSWORD_CHANGE_MAX_ATTEMPTS (5) wrong guesses in a row the screen answers
 * 429 PASSWORD_CHANGE_LOCKED for PASSWORD_CHANGE_LOCK_SECONDS (15 min), even to
 * the right password. Each miss says how many tries are left.
 *
 * The counter moves with `$inc` rather than a read-then-save, so parallel
 * guesses cannot all read "0 so far" and slip past the limit.
 */
const assertCurrentPassword = async (user, currentPassword) => {
  const { maxAttempts, lockSeconds } = env.passwordChange;
  const lockedUntil = user.passwordChangeGuard?.lockedUntil;
  if (lockedUntil && lockedUntil > new Date()) {
    throw passwordChangeLocked(Math.ceil((lockedUntil - Date.now()) / 1000));
  }

  if (await user.comparePassword(currentPassword)) {
    if (user.passwordChangeGuard?.failures || lockedUntil) {
      await User.updateOne(
        { _id: user._id },
        { $set: { 'passwordChangeGuard.failures': 0 }, $unset: { 'passwordChangeGuard.lockedUntil': 1 } }
      );
    }
    return;
  }

  const updated = await User.findOneAndUpdate(
    { _id: user._id },
    { $inc: { 'passwordChangeGuard.failures': 1 }, $unset: { 'passwordChangeGuard.lockedUntil': 1 } },
    { new: true, projection: { passwordChangeGuard: 1 } }
  );
  const failures = updated?.passwordChangeGuard?.failures ?? maxAttempts;

  if (failures >= maxAttempts) {
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          'passwordChangeGuard.failures': 0,
          'passwordChangeGuard.lockedUntil': new Date(Date.now() + lockSeconds * 1000),
        },
      }
    );
    throw passwordChangeLocked(lockSeconds);
  }

  throw currentPasswordIncorrect(maxAttempts - failures);
};

/**
 * Settings → Account → Change password.
 *
 * Check order is what the user would expect to be told first: the old password
 * is wrong; then "that's your current password"; then "you used that last
 * time"; then "that's your email/username". Strength (8+, a number or symbol)
 * was already enforced by the validator.
 *
 * **"You'll stay signed in on this phone. Other devices sign out."** Every
 * refresh token the account holds is revoked — including the one this device
 * was using — and a fresh pair is returned in the same response. The device
 * that made the change swaps to the new pair and carries on; every other device
 * fails its next refresh with SESSION_EXPIRED and lands on sign-in.
 *
 * Chosen over asking the client to name its current session (send its
 * refreshToken, or a session id in the access token) because it needs nothing
 * from the client, cannot be got wrong by a client sending a stale token, and
 * is exactly the rotation POST /auth/refresh already does. The one thing the
 * client must do is store the returned tokens.
 *
 * Access tokens already issued elsewhere stay valid until they expire — they
 * are stateless and verified by every service — so "signed out" takes effect at
 * the other device's next refresh, the same as with password reset.
 */
export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;

  const user = await loadSignedInUser(req.user.id, '+password +previousPasswordHash');

  if (!user.hasPassword()) throw noPasswordToChange(socialProvider(user));
  await assertCurrentPassword(user, currentPassword);

  if (newPassword === currentPassword) throw passwordSameAsCurrent();
  if (await user.matchesPreviousPassword(newPassword)) throw passwordReused();
  await assertNotIdentity(newPassword, user, req.headers.authorization);

  user.setPassword(newPassword);
  await user.save();

  const { modifiedCount } = await RefreshToken.updateMany(
    { user: user._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } }
  );

  const tokens = await issueTokens(user);

  // Critical type: delivered even when notifications are paused.
  notify({ userId: user._id, type: 'security.password_changed', preview: 'Your password was changed' });

  res.status(200).json({
    success: true,
    message: 'Password updated. Other devices have been signed out.',
    data: {
      ...tokens,
      passwordChangedAt: user.passwordChangedAt,
      sessionsRevoked: modifiedCount,
    },
  });
});

/**
 * Settings → Account → Email → "Send code".
 *
 * Nothing about the live address changes here. The new one is parked on the
 * account as `pendingEmail` and a code is mailed **to the new address** — the
 * only way to prove the user owns it. Sign-in, receipts and alerts keep using
 * the old address until the code comes back ("Your old email keeps working
 * until the new one is verified").
 *
 * Calling this again with a different address replaces the pending one — that
 * is all "Wrong address? Change it" needs. A code already sent to the earlier
 * address becomes useless, because verify only ever checks codes against the
 * current `pendingEmail`.
 *
 * The send is throttled per address by the same machinery as every other code,
 * and the code is issued before the pending address is stored, so a throttled
 * request leaves the account exactly as it was.
 */
export const requestEmailChange = asyncHandler(async (req, res) => {
  const { newEmail } = req.body;

  const user = await loadSignedInUser(req.user.id);
  if (newEmail === user.email) throw emailSameAsCurrent();
  if (await User.exists({ email: newEmail })) throw newEmailTaken();

  const code = await issueOtp(newEmail, 'email_change');

  user.pendingEmail = newEmail;
  user.pendingEmailRequestedAt = new Date();
  await user.save({ validateBeforeSave: false });

  res.status(200).json(otpSentBody(code, { email: newEmail, purpose: 'email_change' }));
});

/**
 * "Resend in 00:42" reaching zero. Re-sends to the pending address; the same
 * per-address throttle applies, so this answers 429 OTP_RATE_LIMITED with a
 * countdown rather than mailing without limit.
 */
export const resendEmailChange = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id);
  if (!user.pendingEmail) throw emailChangeNotPending();

  // Someone may have signed up with it in the meantime.
  if (await User.exists({ email: user.pendingEmail })) throw newEmailTaken();

  const code = await issueOtp(user.pendingEmail, 'email_change');
  res.status(200).json(otpSentBody(code, { email: user.pendingEmail, purpose: 'email_change' }));
});

/**
 * "Verify email" — the swap.
 *
 * The code is checked against the *current* pending address only, so a code
 * sent to an address the user has since replaced cannot complete the change.
 * Uniqueness is checked again here, and the unique index backs it up for a
 * race: a pending address reserves nothing, so it may have been claimed by
 * another account since the code was sent.
 *
 * Any parked signup for the new address is dropped. Its owner has just proved
 * the same inbox here, and leaving it would let that signup's verify step
 * resolve to this account (completeRegistration treats an existing account as
 * "already done").
 *
 * The response carries a fresh `accessToken` because the current one has the
 * old address in its `email` claim. Refresh tokens are untouched — changing an
 * email signs nobody out.
 */
export const verifyEmailChange = asyncHandler(async (req, res) => {
  const { code } = req.body;

  const user = await loadSignedInUser(req.user.id);
  if (!user.pendingEmail) throw emailChangeNotPending();

  const newEmail = user.pendingEmail;
  await consumeOtp(newEmail, 'email_change', code);

  const clearPending = () => {
    user.pendingEmail = undefined;
    user.pendingEmailRequestedAt = undefined;
  };

  if (await User.exists({ email: newEmail, _id: { $ne: user._id } })) {
    clearPending();
    await user.save({ validateBeforeSave: false });
    throw newEmailTaken();
  }

  const oldEmail = user.email;
  const now = new Date();
  user.email = newEmail;
  user.emailVerifiedAt = now;
  user.emailChangedAt = now;
  clearPending();

  try {
    await user.save({ validateBeforeSave: false });
  } catch (error) {
    if (error?.code === 11000) throw newEmailTaken();
    throw error;
  }

  await PendingRegistration.deleteMany({ email: newEmail });

  // Critical type: delivered even when notifications are paused.
  notify({ userId: user._id, type: 'security.email_changed', preview: `Your email was changed to ${newEmail}` });
  /**
   * And a mail to the address that just lost the account — the one place a
   * user whose session was taken over will still look. Fire-and-forget: the
   * change is done, and a mail outage must not turn it into an error.
   */
  sendEmailChangedAlert({ to: oldEmail, newEmail, changedAt: now }).catch((error) =>
    logger.warn('Email-changed alert to the old address failed:', error.message)
  );

  res.status(200).json({
    success: true,
    message: 'Email updated. Your new address is verified and in use.',
    data: {
      oldEmail,
      newEmail,
      verified: true,
      emailVerifiedAt: now,
      accessToken: signAccessToken(user),
    },
  });
});

/**
 * "Cancel" on the Email or Verify screen. Idempotent — cancelling when nothing
 * is pending is still a 200, because the user's intent ("no change") is already
 * the state of the account.
 */
export const cancelEmailChange = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id);
  const cancelled = Boolean(user.pendingEmail);

  if (cancelled) {
    user.pendingEmail = undefined;
    user.pendingEmailRequestedAt = undefined;
    await user.save({ validateBeforeSave: false });
  }

  res.status(200).json({
    success: true,
    message: cancelled ? 'Email change cancelled.' : 'No email change was pending.',
    data: { cancelled, email: user.email, pendingEmail: null },
  });
});

/**
 * A token for any account, without a password — **development only**.
 *
 * Testing this API means being two people at once: a host approves, a joiner
 * pays, and the host checks them in. Getting a second token today means running
 * register → OTP → verify again, or writing a script that signs one by hand.
 * Both are friction with no upside on a machine that is already trusted.
 *
 * **The guard is the whole feature.** An endpoint that mints a token for an
 * arbitrary userId is a complete authentication bypass — it is the single most
 * dangerous route in this codebase if it ever answers in production. So it is
 * refused unless `NODE_ENV` is explicitly `development`, and it is refused with
 * a 404 rather than a 403: a 403 confirms the route exists, which is a map for
 * anybody probing a deployment that was misconfigured.
 *
 * Same shape as `OTP_DEBUG_EXPOSE`, which is disabled in production the same way
 * and for the same reason.
 */
export const devToken = asyncHandler(async (req, res) => {
  if (env.nodeEnv !== 'development') {
    throw new ApiError(404, `Cannot POST ${req.originalUrl}`);
  }

  const userId = String(req.body?.userId ?? '').trim();
  if (!userId) throw new ApiError(400, 'Provide userId — the account to sign a token for');

  /**
   * The account has to exist. Signing a token for an id that was never real
   * produces something that verifies at the gateway and then 404s in whichever
   * service reads a profile — a confusing failure to hand somebody who is only
   * trying to test a screen.
   */
  const user = await User.findById(userId).catch(() => null);
  if (!user || user.isDeleted()) throw accountNotFound();

  res.status(200).json({
    success: true,
    message: 'Development token. This route does not exist outside development.',
    data: {
      accessToken: signAccessToken(user),
      userId: String(user._id),
      email: user.email,
      expiresIn: env.jwt.accessExpiresIn,
    },
  });
});

// Resend is a distinct route so the client can call it from the "expired" state
// without re-deciding the purpose, but the underlying behaviour is one issue.
export const resendOtp = requestOtp;

/** Length-safe constant-time compare — timingSafeEqual throws on length mismatch. */
const secretsMatch = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
};

/**
 * Creates an admin account. Multiple admins are allowed.
 *
 * Two ways in, and never a third:
 *   1. An existing admin's bearer token — the normal path once one admin exists.
 *   2. ADMIN_SETUP_KEY from the environment — the bootstrap path for the first one.
 *
 * With no key configured and no admin token, the endpoint refuses outright. An
 * unauthenticated "make me an admin" route is a full account takeover, so the
 * default has to be closed rather than open.
 */
export const createAdmin = asyncHandler(async (req, res) => {
  const { email, password, setupKey } = req.body;
  // AD-1: only the console owner (console session) may add admins with a token.
  const callerIsAdmin = req.user?.role === 'admin' && req.user?.console === true && req.user?.adminRole === 'owner';
  const hasOwner = await User.exists({ role: 'admin', adminRole: 'owner', deletedAt: { $exists: false } });
  // Left out: the first admin becomes the owner, later ones moderators. Only
  // the setup key can make a second owner, and only while none exists.
  let adminRole = req.body.role ?? (hasOwner ? 'moderator' : 'owner');
  if (adminRole === 'owner' && hasOwner) adminRole = 'moderator';

  if (!callerIsAdmin) {
    if (!env.adminSetupKey) {
      throw adminSetupRefused();
    }
    if (!secretsMatch(setupKey, env.adminSetupKey)) {
      throw adminSetupRefused();
    }
  }

  const existing = await User.findOne({ email });

  // Promote rather than refuse: during setup the address often already has a
  // normal account, and a 409 would leave no way forward without a database edit.
  if (existing) {
    if (existing.role === 'admin') {
      throw alreadyAdmin();
    }
    existing.role = 'admin';
    existing.adminRole = adminRole;
    await existing.save({ validateBeforeSave: false });

    return res.status(200).json({
      success: true,
      message: 'Existing account promoted to admin',
      data: { user: existing.toJSON() },
    });
  }

  const user = await User.create({
    email,
    password,
    role: 'admin',
    adminRole,
    providers: ['local'],
    emailVerifiedAt: new Date(),
  });

  return res.status(201).json({
    success: true,
    message: 'Admin account created',
    data: { user: user.toJSON() },
  });
});

// Admin console sign-in moved to adminConsole.controller.js (AD-1).
