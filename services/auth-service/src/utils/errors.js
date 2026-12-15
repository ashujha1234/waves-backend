import { ApiError } from './ApiError.js';

/**
 * Every user-facing error this service can produce, in one place.
 *
 * Two reasons it lives here rather than inline at each throw site:
 *
 *   1. **All the copy is reviewable at once.** Wording that reaches a screen
 *      deserves to be read together, not hunted through six controllers.
 *   2. **The `code` is the contract, not the prose.** Clients switch on `code`,
 *      so wording can be improved — or translated — without breaking anything.
 *      A client matching on message text breaks the first time someone fixes a
 *      typo.
 *
 * Copy rules applied throughout:
 *
 *   - "code", never "OTP". Users know what a code is.
 *   - "1 try left" / "4 tries left", never "attempt(s)".
 *   - Point at the button on screen ("Tap Resend"), not at an API call.
 *   - Never echo the email address in an error — only in a success message.
 *   - Every message ends with a next step, or it is just bad news.
 *
 * `details.action` tells the client what to *do*: retry the field, enable
 * Resend, start the signup over, or wait out a cooldown.
 */

const build = (statusCode, code, message, details) =>
  new ApiError(statusCode, message, details, code);

// --- one-time codes ---------------------------------------------------------

/**
 * Covers three situations that feel identical to the user: no code was ever
 * requested, the code was already used, or it aged out and its row is gone.
 *
 * They are deliberately one message. The user cannot tell them apart and the
 * next step is the same in all three, so a second code would give the client a
 * branch that changes nothing on screen. Separating them would also let someone
 * probing an address learn whether a code is currently pending for it.
 */
export const otpExpired = () =>
  build(400, 'OTP_EXPIRED', 'This code has expired. Tap Resend to get a new one.', {
    canResend: true,
    action: 'resend',
  });

export const otpIncorrect = (attemptsRemaining) =>
  build(
    400,
    'OTP_INCORRECT',
    `That code isn't right. ${attemptsRemaining} ${attemptsRemaining === 1 ? 'try' : 'tries'} left.`,
    { attemptsRemaining, canResend: true, action: 'retry' }
  );

export const otpAttemptsExhausted = (statusCode = 400) =>
  build(
    statusCode,
    'OTP_ATTEMPTS_EXHAUSTED',
    'Too many wrong tries. Tap Resend to get a new code.',
    { attemptsRemaining: 0, canResend: true, action: 'resend' }
  );

export const otpRateLimited = (retryAfterSeconds) => {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = minutes <= 1 ? 'a minute' : `${minutes} minutes`;

  return build(
    429,
    'OTP_RATE_LIMITED',
    `Too many codes requested. Try again in ${wait}.`,
    { retryAfterSeconds, canResend: false, action: 'wait' }
  );
};

// --- registration -----------------------------------------------------------

export const emailTaken = () =>
  build(409, 'EMAIL_TAKEN', 'That email already has an account. Try signing in instead.', {
    action: 'sign_in',
  });

/**
 * No parked signup for this address, and no account either — the user is asking
 * for a signup code without having started a signup, or the parked attempt
 * lapsed. Both mean the same thing to them: begin again.
 */
export const registrationNotStarted = () =>
  build(
    404,
    'REGISTRATION_NOT_STARTED',
    'No signup in progress for that email. Please sign up first.',
    { action: 'restart_signup' }
  );

export const registrationExpired = () =>
  build(410, 'REGISTRATION_EXPIRED', 'Your signup timed out. Please sign up again.', {
    action: 'restart_signup',
  });

// --- sign in ----------------------------------------------------------------

/**
 * One message for "no such account" and "wrong password" both. Two different
 * messages would let anyone check which addresses are registered by watching
 * which error comes back.
 */
export const invalidCredentials = () =>
  build(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.', { action: 'retry' });

export const accountUsesSocialLogin = (provider) =>
  build(
    400,
    'ACCOUNT_USES_SOCIAL_LOGIN',
    `This account signs in with ${provider}. Use the ${provider} button instead.`,
    { provider, action: 'use_social_login' }
  );

/**
 * A Google-only account has no password, so there is nothing for a reset to
 * change. Sending a code anyway would let the user complete a flow that cannot
 * possibly help them.
 */
export const noPasswordToReset = (provider) =>
  build(
    400,
    'ACCOUNT_HAS_NO_PASSWORD',
    `This account signs in with ${provider}, so it has no password to reset. Use the ${provider} button instead.`,
    { provider, action: 'use_social_login' }
  );

export const accountDisabled = () =>
  build(403, 'ACCOUNT_DISABLED', 'This account has been disabled. Please contact support.', {
    action: 'contact_support',
  });

export const accountNotFound = () =>
  build(401, 'ACCOUNT_NOT_FOUND', "We couldn't find that account. Please sign up.", {
    action: 'restart_signup',
  });

/**
 * Same fact as accountNotFound, but 404 rather than 401 — nothing was
 * authenticated here, the address simply has no account. Used by the code and
 * password-reset endpoints, where being vague was making the screen unusable.
 */
export const noAccountForEmail = () =>
  build(404, 'ACCOUNT_NOT_FOUND', 'No account found for that email. Please sign up first.', {
    action: 'restart_signup',
  });

// --- tokens -----------------------------------------------------------------

export const sessionExpired = () =>
  build(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.', {
    action: 'sign_in',
  });

export const accessTokenExpired = () =>
  build(401, 'ACCESS_TOKEN_EXPIRED', 'Your session has expired. Please sign in again.', {
    action: 'refresh_or_sign_in',
  });

export const accessTokenInvalid = () =>
  build(401, 'ACCESS_TOKEN_INVALID', 'Please sign in again.', { action: 'sign_in' });

export const authHeaderMissing = () =>
  build(401, 'AUTH_REQUIRED', 'Please sign in to continue.', { action: 'sign_in' });

export const resetTokenInvalid = () =>
  build(
    401,
    'RESET_TOKEN_INVALID',
    'This password reset link is no longer valid. Start again from Forgot Password.',
    { action: 'restart_password_reset' }
  );

// --- passwords --------------------------------------------------------------

export const passwordSameAsCurrent = () =>
  build(
    400,
    'PASSWORD_SAME_AS_CURRENT',
    'That is already your current password. Choose a different one.',
    { field: 'newPassword', action: 'retry' }
  );

/**
 * The new password matches the one before the current one. Checked on change
 * AND reset — the Change password screen promises "Different from your last
 * password", and a promise that Forgot Password quietly skips is not one.
 */
export const passwordReused = () =>
  build(
    400,
    'PASSWORD_REUSED',
    "You've used that password before. Choose one you haven't used here.",
    { field: 'newPassword', action: 'retry' }
  );

export const passwordMatchesIdentity = () =>
  build(
    400,
    'PASSWORD_MATCHES_IDENTITY',
    "Your password can't be your email or username. Choose something else.",
    { field: 'newPassword', action: 'retry' }
  );

/**
 * 400, not 401. A 401 from an authenticated route means "your session is bad"
 * to every client here — they refresh or sign out on it — and the session is
 * fine: the user simply mistyped the old password.
 */
export const currentPasswordIncorrect = (attemptsRemaining) => {
  const left =
    attemptsRemaining === 1 ? ' 1 try left.' : attemptsRemaining > 1 ? ` ${attemptsRemaining} tries left.` : '';
  return build(400, 'CURRENT_PASSWORD_INCORRECT', `Your current password isn't right.${left || ' Try again.'}`, {
    field: 'currentPassword',
    ...(attemptsRemaining !== undefined ? { attemptsRemaining } : {}),
    action: 'retry',
  });
};

/**
 * Too many wrong "current password" guesses on Change password. 429 rather than
 * 400 so it reads as a cooldown; `retryAfterSeconds` also becomes a Retry-After
 * header. Forgot password stays open — it proves the inbox, not the password.
 */
export const passwordChangeLocked = (retryAfterSeconds) => {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = minutes <= 1 ? 'a minute' : `${minutes} minutes`;
  return build(
    429,
    'PASSWORD_CHANGE_LOCKED',
    `Too many wrong tries. Try again in ${wait}, or use Forgot password.`,
    { field: 'currentPassword', attemptsRemaining: 0, retryAfterSeconds, action: 'wait' }
  );
};

/**
 * Same code as noPasswordToReset — the fact is the same, the account signs in
 * with a provider — but 409 and different copy: here the user is signed in and
 * asking to change something that does not exist.
 */
export const noPasswordToChange = (provider) =>
  build(
    409,
    'ACCOUNT_HAS_NO_PASSWORD',
    `This account signs in with ${provider}, so it has no password to change.`,
    { provider, action: 'use_social_login' }
  );

// --- email change -----------------------------------------------------------

export const emailSameAsCurrent = () =>
  build(400, 'EMAIL_SAME_AS_CURRENT', "That's already your email. Enter a different address.", {
    field: 'newEmail',
    action: 'retry',
  });

/**
 * Same code as the signup clash so clients need one branch, but copy that fits
 * a signed-in user — "try signing in instead" makes no sense here.
 */
export const newEmailTaken = () =>
  build(409, 'EMAIL_TAKEN', 'That email is already used by another account. Try a different one.', {
    field: 'newEmail',
    action: 'retry',
  });

export const emailChangeNotPending = () =>
  build(
    404,
    'EMAIL_CHANGE_NOT_PENDING',
    'There is no email change waiting to be confirmed. Enter your new address again.',
    { action: 'restart_email_change' }
  );

// --- admin and social -------------------------------------------------------

export const adminSetupRefused = () =>
  build(
    403,
    'ADMIN_SETUP_REFUSED',
    'Not allowed. An admin token or a valid setup key is required.',
    { action: 'contact_support' }
  );

export const alreadyAdmin = () =>
  build(409, 'ALREADY_ADMIN', 'That account is already an admin.', { action: 'none' });

/**
 * Only ever thrown after the password has already been checked, which is what
 * makes naming the reason safe: the caller has proved the account is theirs, so
 * being told it lacks the admin role reveals nothing they could not learn by
 * signing in at POST /auth/login instead.
 *
 * Before that point the generic invalidCredentials() answers, so this endpoint
 * cannot be used to test which addresses are admins.
 */
export const notAnAdmin = () =>
  build(403, 'NOT_AN_ADMIN', 'This account is not an administrator.', {
    action: 'contact_support',
  });

export const googleNotConfigured = () =>
  build(503, 'GOOGLE_NOT_CONFIGURED', 'Google sign-in is unavailable right now.', {
    action: 'use_password',
  });

export const googleTokenInvalid = () =>
  build(401, 'GOOGLE_TOKEN_INVALID', "Google sign-in didn't complete. Please try again.", {
    action: 'retry',
  });

export const appleNotImplemented = () =>
  build(501, 'APPLE_NOT_IMPLEMENTED', 'Apple sign-in is not available yet.', {
    action: 'use_password',
  });

// --- terms & consent --------------------------------------------------------

/**
 * The app showed an older Terms / Privacy than the one in force. 409 so the
 * client re-reads GET /auth/me and shows the current documents.
 */
export const consentVersionOutdated = (termsVersion, privacyVersion) =>
  build(
    409,
    'CONSENT_VERSION_OUTDATED',
    'Our Terms or Privacy Policy were just updated. Please review them again.',
    { termsVersion, privacyVersion, action: 'reload' }
  );

// --- two-step verification --------------------------------------------------

export const twoStepAlreadyOn = () =>
  build(409, 'TWO_STEP_ALREADY_ON', 'Two-step verification is already on.', { action: 'none' });

export const twoStepNotOn = () =>
  build(409, 'TWO_STEP_NOT_ON', 'Two-step verification is off.', { action: 'none' });

export const twoStepSetupNotStarted = () =>
  build(
    404,
    'TWO_STEP_SETUP_NOT_STARTED',
    'This setup has timed out. Start again to get a new key.',
    { action: 'restart_setup' }
  );

export const twoStepCodeIncorrect = (attemptsRemaining) =>
  build(
    400,
    'TWO_STEP_CODE_INCORRECT',
    attemptsRemaining === undefined
      ? "That code isn't right. Check your authenticator app and try again."
      : `That code isn't right. ${attemptsRemaining} ${attemptsRemaining === 1 ? 'try' : 'tries'} left.`,
    { field: 'code', ...(attemptsRemaining !== undefined ? { attemptsRemaining } : {}), action: 'retry' }
  );

export const twoStepLocked = (retryAfterSeconds) => {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = minutes <= 1 ? 'a minute' : `${minutes} minutes`;
  return build(429, 'TWO_STEP_LOCKED', `Too many wrong codes. Try again in ${wait}.`, {
    attemptsRemaining: 0,
    retryAfterSeconds,
    action: 'wait',
  });
};

/**
 * The challenge token from sign-in is missing, expired or not a challenge.
 * The user simply signs in again — the password step is quick.
 */
export const twoStepChallengeInvalid = () =>
  build(
    401,
    'TWO_STEP_CHALLENGE_INVALID',
    'This sign-in took too long. Please sign in again.',
    { action: 'sign_in' }
  );

// --- phone ------------------------------------------------------------------

export const phoneVerificationUnavailable = () =>
  build(
    503,
    'PHONE_VERIFICATION_UNAVAILABLE',
    'Adding a phone number is not available yet.',
    { action: 'none' }
  );

export const phoneTokenInvalid = () =>
  build(401, 'PHONE_TOKEN_INVALID', "We couldn't confirm that number. Please try again.", {
    action: 'retry',
  });

export const phoneSameAsCurrent = () =>
  build(400, 'PHONE_SAME_AS_CURRENT', "That's already your phone number.", { action: 'none' });

export const phoneTaken = () =>
  build(409, 'PHONE_TAKEN', 'That number is already used by another account.', {
    action: 'retry',
  });

export const phoneNotSet = () =>
  build(404, 'PHONE_NOT_SET', 'There is no phone number on this account.', { action: 'none' });

// --- generic ----------------------------------------------------------------

export const validationFailed = (message, fields) =>
  build(400, 'VALIDATION_FAILED', message, { fields, action: 'retry' });
