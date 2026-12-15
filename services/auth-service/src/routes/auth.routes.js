import { Router } from 'express';

import {
  appleSignIn,
  cancelEmailChange,
  changePassword,
  createAdmin,
  devToken,
  forgotPassword,
  googleSignIn,
  login,
  logout,
  me,
  refresh,
  register,
  requestEmailChange,
  requestOtp,
  resendEmailChange,
  resendOtp,
  resetPassword,
  verifyEmailChange,
  verifyOtpCode,
} from '../controllers/auth.controller.js';
import {
  acceptConsent,
  removePhone,
  setPhone,
  updateMarketingConsent,
} from '../controllers/account.controller.js';
import {
  disableTwoStep,
  emailTwoStepCode,
  enableTwoStep,
  getTwoStep,
  regenerateBackupCodes,
  setupTwoStep,
  verifyTwoStep,
} from '../controllers/twoStep.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import adminConsoleRoutes from './adminConsole.routes.js';
import { optionalAuthenticate } from '../middlewares/optionalAuthenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  appleSignInSchema,
  changePasswordSchema,
  createAdminSchema,
  emailChangeSchema,
  emailChangeVerifySchema,
  forgotPasswordSchema,
  googleSignInSchema,
  loginSchema,
  otpRequestSchema,
  otpVerifySchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
  consentAcceptSchema,
  consentMarketingSchema,
  phoneSetSchema,
  twoStepCodeOrBackupSchema,
  twoStepEmailSchema,
  twoStepEnableSchema,
  twoStepVerifySchema,
} from '../validators/auth.validator.js';

const router = Router();

/**
 * @openapi
 * /auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Start a signup — sends a code, creates nothing yet
 *     description: >
 *       Drives the "Register now" screen. Collects email and password only —
 *       name, username and the rest are gathered afterwards by the profile
 *       creation wizard in user-service.
 *
 *
 *       **This does not create an account.** The details are parked in a
 *       short-lived staging collection and a code is emailed. The account is
 *       created only when that code comes back to `POST /auth/otp/verify` with
 *       `purpose=register`, which is what returns the tokens this endpoint used
 *       to return.
 *
 *
 *       Until then the address cannot log in, cannot be found, and cannot be sent
 *       a password reset — there is nothing to find. An address nobody has proven
 *       they own should not become an account.
 *
 *
 *       The password is bcrypt-hashed before it is parked, never held in the
 *       clear. The staged row lapses after
 *       `PENDING_REGISTRATION_TTL_SECONDS`, so an abandoned signup does not hold
 *       an address indefinitely. Calling this again with the same address
 *       replaces the parked attempt and reissues the code.
 *
 *
 *       **Terms box.** Send `acceptedTerms: true` (and `marketingOptIn`) when the
 *       box is ticked. The agreement is parked with the signup and recorded when
 *       the account is created, exactly as `POST /auth/me/consents` would, so
 *       the verify response comes back with `consent.required: false` and the
 *       app skips the Terms & Consent screen. `termsVersion` / `privacyVersion`
 *       are optional; left out they mean the versions in force. Versions that are
 *       stale by the time the code is verified are dropped quietly rather than
 *       failing signup, and the account sees the consent screen instead. Without
 *       `acceptedTerms` nothing is recorded, as before.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RegisterRequest'
 *     responses:
 *       202:
 *         description: Code sent — verify it to finish signing up
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RegistrationPendingResponse'
 *       400:
 *         description: Validation failed
 *       409:
 *         description: Email already registered
 *       429:
 *         description: Too many codes requested for this address
 */
router.post('/register', validate(registerSchema), register);

/**
 * @openapi
 * /auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Sign in with email and password
 *     description: >
 *       Drives the "Sign in" screen. An account created through Google gets a
 *       400 naming the provider rather than a misleading "invalid password".
 *
 *
 *       The response carries a **`profile`** block so the client can decide
 *       where to send the user without a second call. When the wizard is
 *       finished it is `{isComplete: true}`; when it is not, it carries the same
 *       fields as GET /users/me/onboarding — `currentStep`, `completedSteps`,
 *       `skippedSteps`, `completenessScore`, `missing`, `totalSteps` — so the app
 *       can resume at the right step.
 *
 *
 *       `profile: null` means user-service could not be reached. **Sign-in still
 *       succeeded**; fall back to calling GET /users/me/onboarding. Sign-in is
 *       deliberately never blocked by another service being down.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/LoginRequest'
 *     responses:
 *       200:
 *         description: Authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       400:
 *         description: Account has no password — use the linked social provider
 *       401:
 *         description: Invalid email or password
 *       403:
 *         description: Account disabled
 */
router.post('/login', validate(loginSchema), login);

/**
 * @openapi
 * /auth/otp/request:
 *   post:
 *     tags: [OTP]
 *     summary: Email a one-time code
 *     description: >
 *       Drives "Login using Otp" and the "Edit" link on the verify screen.
 *
 *
 *       **Every case answers distinctly**, so the screen can tell the user what
 *       actually happened:
 *
 *
 *       | `purpose` | Situation | Answer |
 *
 *       | --- | --- | --- |
 *
 *       | `login` | active account | **200** code sent |
 *
 *       | `login` | no account | **404** `ACCOUNT_NOT_FOUND` — sign up first |
 *
 *       | `login` | disabled account | **403** `ACCOUNT_DISABLED` |
 *
 *       | `register` | signup parked | **200** code sent |
 *
 *       | `register` | already an account | **409** `EMAIL_TAKEN` — sign in instead |
 *
 *       | `register` | nothing started | **404** `REGISTRATION_NOT_STARTED` |
 *
 *       | `password_reset` | password account | **200** code sent |
 *
 *       | `password_reset` | Google-only account | **400** `ACCOUNT_HAS_NO_PASSWORD` |
 *
 *       | any | throttled | **429** `OTP_RATE_LIMITED` with `retryAfterSeconds` |
 *
 *
 *       This used to answer 200 for everything with "If that email is
 *       registered…", to stop anyone testing which addresses have accounts. That
 *       protection was worth almost nothing here: `POST /auth/register` already
 *       answers 409 for a taken address — as every signup form must — so the same
 *       fact was discoverable one endpoint over, while this screen could not tell
 *       a user the one thing they needed to know. What actually protects these
 *       endpoints is unchanged: codes are hashed, single-use, expire in
 *       60 seconds, allow five attempts, and are throttled per address.
 *
 *
 *       Any code previously issued for the same email and purpose is burned, so
 *       only the newest code in the inbox works.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/OtpRequest'
 *     responses:
 *       200:
 *         description: Code sent
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OtpSentResponse'
 *       400:
 *         description: '`ACCOUNT_HAS_NO_PASSWORD` — social-only account, nothing to reset'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *       404:
 *         description: '`ACCOUNT_NOT_FOUND` or `REGISTRATION_NOT_STARTED`'
 *       409:
 *         description: '`EMAIL_TAKEN` — that address already has an account'
 *       429:
 *         description: '`OTP_RATE_LIMITED` — carries retryAfterSeconds and a Retry-After header'
 */
router.post('/otp/request', validate(otpRequestSchema), requestOtp);

/**
 * @openapi
 * /auth/otp/resend:
 *   post:
 *     tags: [OTP]
 *     summary: Re-send a one-time code
 *     description: >
 *       Called when the on-screen countdown reaches 00:00. Identical behaviour
 *       and identical set of answers as /auth/otp/request — see that endpoint for
 *       the full table.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/OtpRequest'
 *     responses:
 *       200:
 *         description: Code re-sent
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *       404:
 *         description: '`ACCOUNT_NOT_FOUND` or `REGISTRATION_NOT_STARTED`'
 *       409:
 *         description: '`EMAIL_TAKEN`'
 *       429:
 *         description: '`OTP_RATE_LIMITED`'
 */
router.post('/otp/resend', validate(otpRequestSchema), resendOtp);

/**
 * @openapi
 * /auth/otp/verify:
 *   post:
 *     tags: [OTP]
 *     summary: Verify a one-time code
 *     description: >
 *       Drives the 4-box "Verify your OTP" screen. What comes back depends on
 *       `purpose`:
 *
 *
 *       - `login` — a normal token pair
 *
 *       - `register` — **the account is created here** and the response is the
 *         same `{user, accessToken, refreshToken}` payload registration used to
 *         return directly, with status 201. If the terms box was ticked at
 *         `POST /auth/register` (and the versions are still in force) the
 *         agreement is recorded now and `consent.required` is false
 *
 *       - `password_reset` — a short-lived `resetToken` instead
 *
 *
 *       A code minted for one purpose is never spendable on another, so a login
 *       code cannot complete a signup and a signup code cannot reset a password.
 *       Five wrong attempts burn the code.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/OtpVerifyRequest'
 *     responses:
 *       200:
 *         description: Code accepted — tokens for login, resetToken for password_reset
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - $ref: '#/components/schemas/AuthResponse'
 *                 - $ref: '#/components/schemas/ResetTokenResponse'
 *       201:
 *         description: purpose=register — account created, tokens issued
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       400:
 *         description: Code wrong, expired, or none outstanding
 *       401:
 *         description: Account unavailable
 *       410:
 *         description: purpose=register and the staged signup has lapsed — start again
 *       429:
 *         description: Attempt limit reached, request a new code
 */
router.post('/otp/verify', validate(otpVerifySchema), verifyOtpCode);

/**
 * @openapi
 * /auth/password/forgot:
 *   post:
 *     tags: [Password]
 *     summary: Start the password reset flow
 *     description: >
 *       Drives "Forgot Password?". Mails a code with purpose=password_reset.
 *       Verify it at /auth/otp/verify to obtain the resetToken.
 *
 *
 *       Answers explicitly, like /auth/otp/request: **404** when no account has
 *       that address, **403** when it is disabled, and **400
 *       `ACCOUNT_HAS_NO_PASSWORD`** for a Google-only account, which has no
 *       password for a reset to change. Sending a code in that last case would
 *       walk the user through a flow that could not possibly help them.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ForgotPasswordRequest'
 *     responses:
 *       200:
 *         description: Code sent
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OtpSentResponse'
 *       400:
 *         description: '`ACCOUNT_HAS_NO_PASSWORD`'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *       404:
 *         description: '`ACCOUNT_NOT_FOUND`'
 *       429:
 *         description: '`OTP_RATE_LIMITED`'
 */
router.post('/password/forgot', validate(forgotPasswordSchema), forgotPassword);

/**
 * @openapi
 * /auth/password/reset:
 *   post:
 *     tags: [Password]
 *     summary: Set a new password
 *     description: >
 *       Drives the "Reset password" screen. Requires the resetToken returned by
 *       /auth/otp/verify. Rejects a password identical to the current one
 *       (`PASSWORD_SAME_AS_CURRENT`) **or to the one before it**
 *       (`PASSWORD_REUSED`) — the same "different from your last password"
 *       promise Change password makes, so Forgot Password is not a way round it.
 *       Stamps `passwordChangedAt` and revokes every existing refresh token on
 *       success.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ResetPasswordRequest'
 *     responses:
 *       200:
 *         description: Password updated, all sessions revoked
 *       400:
 *         description: '`VALIDATION_FAILED` (passwords do not match / too short), `PASSWORD_SAME_AS_CURRENT`, `PASSWORD_REUSED`'
 *       401:
 *         description: resetToken invalid or expired
 */
router.post('/password/reset', validate(resetPasswordSchema), resetPassword);

/**
 * @openapi
 * /auth/social/google:
 *   post:
 *     tags: [Social]
 *     summary: Sign in with Google
 *     description: >
 *       Drives the Google button. Send the ID token from the Google SDK. The
 *       token's signature, expiry, issuer and audience are all verified server
 *       side. An existing local account with the same verified email is linked
 *       rather than duplicated.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/GoogleSignInRequest'
 *     responses:
 *       200:
 *         description: Authenticated, account created or linked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       401:
 *         description: Google token invalid or email unverified
 *       503:
 *         description: GOOGLE_CLIENT_ID not configured on this server
 */
router.post('/social/google', validate(googleSignInSchema), googleSignIn);

/**
 * @openapi
 * /auth/social/apple:
 *   post:
 *     tags: [Social]
 *     summary: Sign in with Apple (not implemented)
 *     description: >
 *       Contract is fixed so the client can wire the Apple button now. Returns
 *       501 until an Apple Developer Team ID, Key ID, Service ID and .p8 key
 *       are supplied.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AppleSignInRequest'
 *     responses:
 *       501:
 *         description: Not implemented yet
 */
router.post('/social/apple', validate(appleSignInSchema), appleSignIn);

/**
 * @openapi
 * /auth/refresh:
 *   post:
 *     tags: [Auth]
 *     summary: Rotate a refresh token for a new token pair
 *     description: The presented refresh token is revoked as part of the exchange.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RefreshRequest'
 *     responses:
 *       200:
 *         description: New token pair issued
 *       401:
 *         description: Refresh token invalid, expired or revoked
 */
router.post('/refresh', validate(refreshSchema), refresh);

/**
 * @openapi
 * /auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Revoke a refresh token
 *     description: >
 *       No bearer needed. Always 200 when a token is sent — unknown, expired or
 *       already revoked included — so the app just drops both tokens afterwards.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RefreshRequest'
 *     responses:
 *       200:
 *         description: Token revoked (or there was nothing to revoke). No `data`.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Logged out }
 *       400:
 *         description: VALIDATION_FAILED — `refreshToken` missing or empty (`details.fields.refreshToken`)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/logout', validate(refreshSchema), logout);

/**
 * @openapi
 * /auth/admin:
 *   post:
 *     tags: [Admin]
 *     summary: Create an admin account
 *     description: >
 *       Multiple admins are allowed. This endpoint accepts either an existing
 *       admin's bearer token in the Authorization header, or `setupKey` in the
 *       request body matching ADMIN_SETUP_KEY, to bootstrap the first one. With
 *       neither, it refuses — an open "make me an admin" route would be a full
 *       account takeover. If the email already has a normal account it is
 *       promoted rather than rejected, so setup never dead-ends.
 *
 *
 *       NOTE: `setupKey` is not a token and works nowhere else. It only creates
 *       the account. To call any admin route you must then POST /auth/login with
 *       that account and send the returned accessToken as a Bearer token.
 *       Putting the setupKey in the Authorization header yields "Invalid token".
 *     security:
 *       - adminAuth: []
 *       - {}
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateAdminRequest'
 *     responses:
 *       201:
 *         description: Admin account created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UserEnvelope'
 *       200:
 *         description: Existing account promoted to admin
 *       403:
 *         description: Not an admin and setupKey missing or wrong
 *       409:
 *         description: That account is already an admin
 */
router.post('/admin', optionalAuthenticate, validate(createAdminSchema), createAdmin);

// Admin console: sign-in with authenticator, me, Team & roles, invites (AD-1).
router.use('/admin', adminConsoleRoutes);

/**
 * @openapi
 * /auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Current account for the bearer token
 *     description: >
 *       Also drives **Settings → Account** (Contact and Security rows) and the
 *       **Email** screen. On top of the account fields it carries
 *       `emailAddedAt` ("Added 12 Mar 2026" — the last email change, else
 *       signup), `pendingEmail` (a change waiting for its code — reopen the
 *       Verify screen), `phone` (always null: no phone is stored), `hasPassword`
 *       (false for Google-only accounts — Change password answers 409 for
 *       them), `passwordChangedAt`, and `twoStepEnabled` (always false — not
 *       built). Name and username are not here; they come from
 *       GET /users/me in user-service.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Account details
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountEnvelope'
 *       401:
 *         description: Missing, invalid or expired token; or `ACCOUNT_NOT_FOUND` (deleted since the token was issued)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me', authenticate, me);

/**
 * @openapi
 * /auth/password/change:
 *   post:
 *     tags: [Password]
 *     summary: Change password while signed in
 *     description: >
 *       Drives **Settings → Account → Change password**. The four "Must have"
 *       rules on the screen, all enforced here:
 *
 *
 *       - at least 8 characters — `VALIDATION_FAILED` on `newPassword`
 *
 *       - a number or symbol (anything that is not a letter) — `VALIDATION_FAILED`
 *
 *       - different from your last password — `PASSWORD_SAME_AS_CURRENT` if it
 *         is the current one, `PASSWORD_REUSED` if it is the one before
 *
 *       - not your email or username (case-insensitive; the email's part before
 *         the @ counts too) — `PASSWORD_MATCHES_IDENTITY`. The username is read
 *         from user-service; if that is unreachable the username comparison is
 *         skipped and logged, never blocking the change.
 *
 *
 *       A wrong `currentPassword` answers **400** `CURRENT_PASSWORD_INCORRECT`
 *       (not 401, which clients treat as a dead session), with
 *       `details.attemptsRemaining`.
 *
 *
 *       **5 wrong tries in a row lock the screen for 15 minutes**
 *       (PASSWORD_CHANGE_MAX_ATTEMPTS / PASSWORD_CHANGE_LOCK_SECONDS): the 5th
 *       miss and every call during the lock answer **429**
 *       `PASSWORD_CHANGE_LOCKED` with `details.retryAfterSeconds` (also a
 *       `Retry-After` header) — even with the right password. A right guess
 *       resets the count; so does any new password, including Forgot password,
 *       which stays open during the lock.
 *
 *
 *       **"You'll stay signed in on this phone. Other devices sign out."**
 *       Every refresh token of the account is revoked and a **fresh token pair
 *       is returned** — the calling device must store it and carry on with it.
 *       Every other device fails its next `POST /auth/refresh` with
 *       `SESSION_EXPIRED`. No session identifier is needed in the request: the
 *       caller is whoever receives the new pair. (Access tokens already issued
 *       elsewhere live until they expire, as with password reset.)
 *
 *
 *       A Google-only account has no password: **409** `ACCOUNT_HAS_NO_PASSWORD`.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ChangePasswordRequest'
 *     responses:
 *       200:
 *         description: Password updated; new token pair for this device, other devices signed out
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ChangePasswordResponse'
 *       400:
 *         description: '`VALIDATION_FAILED`, `CURRENT_PASSWORD_INCORRECT`, `PASSWORD_SAME_AS_CURRENT`, `PASSWORD_REUSED`, `PASSWORD_MATCHES_IDENTITY`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing/invalid/expired token, or `ACCOUNT_NOT_FOUND`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: '`ACCOUNT_HAS_NO_PASSWORD` — Google-only account'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: '`PASSWORD_CHANGE_LOCKED` — 5 wrong current passwords; wait `details.retryAfterSeconds`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/password/change', authenticate, validate(changePasswordSchema), changePassword);

/**
 * @openapi
 * /auth/email/change:
 *   post:
 *     tags: [Email change]
 *     summary: Start an email change — sends a code to the NEW address
 *     description: >
 *       Drives **Settings → Account → Email → Send code**. The new address is
 *       parked as `pendingEmail` and a code is mailed to it. **The current
 *       email keeps working** — sign-in, receipts and alerts — until the code
 *       is verified at `POST /auth/email/change/verify`.
 *
 *
 *       Calling this again with another address **replaces** the pending one;
 *       that is all "Wrong address? Change it" needs. Codes sent to the earlier
 *       address stop working.
 *
 *
 *       Same "code sent" body as `/auth/otp/request` (`purpose: email_change`,
 *       `resendAfterSeconds`, and `devCode` when OTP_DEBUG_EXPOSE is on), and
 *       the same per-address throttle.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmailChangeRequest'
 *     responses:
 *       200:
 *         description: Code sent to the new address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OtpSentResponse'
 *       400:
 *         description: '`VALIDATION_FAILED` (not an email), `EMAIL_SAME_AS_CURRENT`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing/invalid/expired token, or `ACCOUNT_NOT_FOUND`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: '`EMAIL_TAKEN` — another account already uses that address'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: '`OTP_RATE_LIMITED` — carries retryAfterSeconds and a Retry-After header'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Email change]
 *     summary: Cancel a pending email change
 *     description: >
 *       "Cancel" on the Email / Verify screens. Clears `pendingEmail`; the
 *       current address is untouched. Idempotent — 200 with `cancelled: false`
 *       when nothing was pending.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: No change pending any more
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmailChangeCancelResponse'
 *       401:
 *         description: Missing/invalid/expired token, or `ACCOUNT_NOT_FOUND`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/email/change', authenticate, validate(emailChangeSchema), requestEmailChange);
router.delete('/email/change', authenticate, cancelEmailChange);

/**
 * @openapi
 * /auth/email/change/resend:
 *   post:
 *     tags: [Email change]
 *     summary: Re-send the code to the pending address
 *     description: >
 *       "Resend in 00:42" reaching zero. No body — the address is the account's
 *       `pendingEmail`. Same per-address throttle as every other code.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Code re-sent
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OtpSentResponse'
 *       401:
 *         description: Missing/invalid/expired token, or `ACCOUNT_NOT_FOUND`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: '`EMAIL_CHANGE_NOT_PENDING` — start again with POST /auth/email/change'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: '`EMAIL_TAKEN` — the address was claimed by another account meanwhile'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: '`OTP_RATE_LIMITED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/email/change/resend', authenticate, resendEmailChange);

/**
 * @openapi
 * /auth/email/change/verify:
 *   post:
 *     tags: [Email change]
 *     summary: Verify the code and switch to the new email
 *     description: >
 *       Drives the 4-box **Verify email** screen; success is the **Email
 *       updated** screen (old struck through → new, "Verified"). The account's
 *       email becomes the pending one, `emailVerifiedAt` and `emailChangedAt`
 *       are stamped, `pendingEmail` is cleared.
 *
 *
 *       A fresh `accessToken` is returned because the current one carries the
 *       old address in its `email` claim. Refresh tokens are untouched — no
 *       device is signed out by an email change.
 *
 *
 *       The **old** address gets an alert mail ("Your Chum email was changed
 *       to aa***@gmail.com") alongside the in-app `security.email_changed`
 *       notification. Sent after the swap, fire-and-forget — a mail failure
 *       never fails this call.
 *
 *
 *       Code errors are the usual ones: `OTP_INCORRECT` (with
 *       attemptsRemaining), `OTP_EXPIRED`, `OTP_ATTEMPTS_EXHAUSTED`.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EmailChangeVerifyRequest'
 *     responses:
 *       200:
 *         description: Email switched
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EmailChangeVerifiedResponse'
 *       400:
 *         description: '`VALIDATION_FAILED`, `OTP_INCORRECT`, `OTP_EXPIRED`, `OTP_ATTEMPTS_EXHAUSTED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing/invalid/expired token, or `ACCOUNT_NOT_FOUND`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: '`ACCOUNT_DISABLED`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: '`EMAIL_CHANGE_NOT_PENDING`'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: '`EMAIL_TAKEN` — claimed by another account since the code was sent; the pending change is cleared'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: '`OTP_ATTEMPTS_EXHAUSTED` — attempt limit reached, tap Resend'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post(
  '/email/change/verify',
  authenticate,
  validate(emailChangeVerifySchema),
  verifyEmailChange
);

/**
 * @openapi
 * /auth/dev/token:
 *   post:
 *     tags: [Auth]
 *     summary: "Development only: a token for any account, without a password"
 *     description: >
 *       Testing this API means being two people at once — a host approves, a
 *       joiner pays, the host checks them in. This hands you a token for any
 *       existing account so a second actor costs one call instead of another
 *       register → OTP → verify.
 *
 *
 *       **Answers 404 unless `NODE_ENV=development`.** It is a complete
 *       authentication bypass by design, so outside development it does not
 *       exist — and it answers 404 rather than 403 because a 403 would confirm
 *       the route is there to anyone probing a misconfigured deployment.
 *
 *
 *       Paste the `accessToken` into **Authorize** at the top of this page. With
 *       `persistAuthorization` on it survives a refresh; open a second browser
 *       profile or an incognito window to hold two actors at once.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId]
 *             properties:
 *               userId:
 *                 type: string
 *                 description: An existing account id. `npm run seed:demo` prints the fixture ids.
 *           example:
 *             userId: 6a8d451e37f8e007838d33b7
 *     responses:
 *       200:
 *         description: A signed access token
 *       400: { description: userId missing }
 *       404: { description: No such account — or the server is not in development }
 */
router.post('/dev/token', devToken);

// --- Terms & Consent --------------------------------------------------------

/**
 * @openapi
 * /auth/me/consents:
 *   post:
 *     tags: [Consent]
 *     summary: Agree to Terms & Privacy ("Agree and continue")
 *     description: >
 *       Drives the **Terms & Consent** screen. Every sign-in response and
 *       GET /auth/me carry a `consent` block; show the screen while
 *       `consent.required` is true. `acceptedTerms` must be `true`.
 *       `marketingOptIn` is the optional "Send me updates about hotspots near
 *       me" box (default false). Send back the `termsVersion` /
 *       `privacyVersion` you showed — if they are no longer current the answer
 *       is 409 `CONSENT_VERSION_OUTDATED` and the screen should reload.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [acceptedTerms]
 *             properties:
 *               acceptedTerms: { type: boolean, example: true }
 *               termsVersion: { type: string, example: '2026-10-01' }
 *               privacyVersion: { type: string, example: '2026-10-01' }
 *               marketingOptIn: { type: boolean, example: false }
 *     responses:
 *       200:
 *         description: 'Recorded. `data` is the consent block, now with required false.'
 *       400: { description: '`VALIDATION_FAILED` — acceptedTerms missing or false' }
 *       409: { description: '`CONSENT_VERSION_OUTDATED`' }
 *   patch:
 *     tags: [Consent]
 *     summary: Change the marketing opt-in later
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [marketingOptIn]
 *             properties:
 *               marketingOptIn: { type: boolean }
 *     responses:
 *       200: { description: The consent block }
 */
router.post('/me/consents', authenticate, validate(consentAcceptSchema), acceptConsent);
router.patch('/me/consents', authenticate, validate(consentMarketingSchema), updateMarketingConsent);

// --- Two-step verification --------------------------------------------------

/**
 * @openapi
 * /auth/2fa:
 *   get:
 *     tags: [Two-step]
 *     summary: Is two-step on?
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: '`{ enabled, enabledAt, backupCodesRemaining }`'
 * /auth/2fa/setup:
 *   post:
 *     tags: [Two-step]
 *     summary: Start turning it on — a new authenticator key
 *     description: >
 *       Returns `otpauthUrl` (open it with url_launcher to add the account to
 *       the authenticator app on this phone, or render it as a QR for another
 *       device), `secret` / `secretGrouped` for typing by hand. Nothing is on
 *       until a code from it comes back to /auth/2fa/enable within
 *       `expiresInSeconds`. Calling again replaces the key.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: '`{ secret, secretGrouped, otpauthUrl, issuer, accountName, digits, period, expiresInSeconds }`' }
 *       409: { description: '`TWO_STEP_ALREADY_ON`' }
 * /auth/2fa/enable:
 *   post:
 *     tags: [Two-step]
 *     summary: Confirm with the first code — turns two-step on
 *     description: >
 *       Answers with `backupCodes` (10, shown **once** — only hashes are
 *       kept). From now on every sign-in answers with a challenge instead of
 *       tokens; see /auth/2fa/verify.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code: { type: string, example: '123456' }
 *     responses:
 *       200: { description: '`{ enabled: true, enabledAt, backupCodes[], backupCodesRemaining }`' }
 *       400: { description: '`TWO_STEP_CODE_INCORRECT`' }
 *       404: { description: '`TWO_STEP_SETUP_NOT_STARTED` — no key, or it timed out' }
 *       409: { description: '`TWO_STEP_ALREADY_ON`' }
 * /auth/2fa/disable:
 *   post:
 *     tags: [Two-step]
 *     summary: Turn it off — needs a current code or a backup code
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code: { type: string, example: '123456' }
 *     responses:
 *       200: { description: '`{ enabled: false }`' }
 *       400: { description: '`TWO_STEP_CODE_INCORRECT` (with attemptsRemaining)' }
 *       409: { description: '`TWO_STEP_NOT_ON`' }
 *       429: { description: '`TWO_STEP_LOCKED` — 5 wrong codes, 15 min' }
 * /auth/2fa/backup-codes:
 *   post:
 *     tags: [Two-step]
 *     summary: New backup codes (old ones stop working)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code: { type: string, example: '123456' }
 *     responses:
 *       200: { description: '`{ backupCodes[], backupCodesRemaining }`' }
 * /auth/2fa/verify:
 *   post:
 *     tags: [Two-step]
 *     summary: Sign-in step 2 — the code after the password / email code / Google
 *     description: >
 *       When two-step is on, POST /auth/login, POST /auth/otp/verify (login)
 *       and POST /auth/social/google answer 200 with
 *       `{ twoStepRequired: true, challengeToken, expiresIn, methods, email }`
 *       and **no tokens**. Send the challenge here with a code. `method`:
 *       `totp` (6 digits from the app, default), `backup_code`, or `email`
 *       (the code from POST /auth/2fa/email). Success is the normal sign-in
 *       payload plus `twoStep: { method, backupCodesRemaining }`.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [challengeToken, code]
 *             properties:
 *               challengeToken: { type: string }
 *               code: { type: string, example: '123456' }
 *               method: { type: string, enum: [totp, backup_code, email], default: totp }
 *     responses:
 *       200: { description: Signed in }
 *       400: { description: '`TWO_STEP_CODE_INCORRECT`, or OTP_* for method email' }
 *       401: { description: '`TWO_STEP_CHALLENGE_INVALID` — expired (10 min); sign in again' }
 *       429: { description: '`TWO_STEP_LOCKED`' }
 * /auth/2fa/email:
 *   post:
 *     tags: [Two-step]
 *     summary: '"Email me a code instead" on the two-step screen'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [challengeToken]
 *             properties:
 *               challengeToken: { type: string }
 *     responses:
 *       200: { description: Code sent (devCode in development with OTP_DEBUG_EXPOSE) }
 *       429: { description: '`OTP_RATE_LIMITED`' }
 */
router.get('/2fa', authenticate, getTwoStep);
router.post('/2fa/setup', authenticate, setupTwoStep);
router.post('/2fa/enable', authenticate, validate(twoStepEnableSchema), enableTwoStep);
router.post('/2fa/disable', authenticate, validate(twoStepCodeOrBackupSchema), disableTwoStep);
router.post('/2fa/backup-codes', authenticate, validate(twoStepCodeOrBackupSchema), regenerateBackupCodes);
router.post('/2fa/verify', validate(twoStepVerifySchema), verifyTwoStep);
router.post('/2fa/email', validate(twoStepEmailSchema), emailTwoStepCode);

// --- Phone ------------------------------------------------------------------

/**
 * @openapi
 * /auth/phone:
 *   post:
 *     tags: [Phone]
 *     summary: Add or change the phone number (Firebase Phone Auth)
 *     description: >
 *       The app proves the number with the Firebase SDK (`verifyPhoneNumber` →
 *       SMS code → `signInWithCredential`) and sends the Firebase **ID token**
 *       here. The number is read from the token. Google sends the SMS — no SMS
 *       provider on our side. Needs FIREBASE_PROJECT_ID; without it the answer
 *       is 503 and GET /auth/me says `phoneVerification.available: false`.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [idToken]
 *             properties:
 *               idToken: { type: string }
 *     responses:
 *       200: { description: '`{ phone, phoneVerifiedAt }`' }
 *       400: { description: '`PHONE_SAME_AS_CURRENT`' }
 *       401: { description: '`PHONE_TOKEN_INVALID`' }
 *       409: { description: '`PHONE_TAKEN`' }
 *       503: { description: '`PHONE_VERIFICATION_UNAVAILABLE`' }
 *   delete:
 *     tags: [Phone]
 *     summary: Remove the phone number
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: '`{ phone: null }`' }
 *       404: { description: '`PHONE_NOT_SET`' }
 */
router.post('/phone', authenticate, validate(phoneSetSchema), setPhone);
router.delete('/phone', authenticate, removePhone);

export default router;
