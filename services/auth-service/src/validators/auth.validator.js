import { z } from 'zod';

import { env } from '../config/env.js';
import { PUBLIC_OTP_PURPOSES } from '../models/otpCode.model.js';

const email = z.string().trim().toLowerCase().email('Enter a valid email address.');
const password = z
  .string()
  .min(8, 'Password must be at least 8 characters.')
  .max(128, 'Password is too long.');

// The register screen collects email + password and the terms box. Name is
// captured later, in the profile creation wizard owned by user-service.
//
// The consent fields are optional. `acceptedTerms: true` records agreement when
// the account is created, like POST /auth/me/consents; versions left out mean
// the ones in force. Stale versions or no `acceptedTerms` never fail signup —
// the account just sees the Terms & Consent screen.
export const registerSchema = z.object({
  email,
  password,
  acceptedTerms: z.boolean().optional(),
  termsVersion: z.string().trim().min(1).optional(),
  privacyVersion: z.string().trim().min(1).optional(),
  marketingOptIn: z.boolean().optional(),
});

export const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Enter your password.'),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'Your session could not be read. Please sign in again.'),
});

// Public purposes only — `email_change` codes are spent at
// /auth/email/change/verify and must never be accepted by /auth/otp/verify.
const purpose = z.enum(PUBLIC_OTP_PURPOSES);

const otpCode = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${env.otp.length}}$`), `Enter all ${env.otp.length} digits.`);

export const otpRequestSchema = z.object({
  email,
  purpose: purpose.default('login'),
});

export const otpVerifySchema = z.object({
  email,
  // 'register' completes a signup parked by POST /auth/register and returns the
  // same payload registration used to return directly.
  purpose: purpose.default('login'),
  code: otpCode,
});

export const forgotPasswordSchema = z.object({ email });

export const resetPasswordSchema = z
  .object({
    resetToken: z.string().min(1, 'This password reset link is incomplete. Start again from Forgot Password.'),
    newPassword: password,
    confirmPassword: z.string().min(1, 'Re-enter your new password.'),
  })
  .refine((value) => value.newPassword === value.confirmPassword, {
    message: 'Both passwords must match.',
    path: ['confirmPassword'],
  });

export const createAdminSchema = z.object({
  email,
  password,
  setupKey: z.string().optional(),
  // AD-1: console role. Left out: owner when no owner exists yet, else moderator.
  role: z.enum(['owner', 'safety_lead', 'moderator', 'support', 'finance']).optional(),
});

export const googleSignInSchema = z.object({
  idToken: z.string().min(1, 'idToken is required'),
});

export const appleSignInSchema = z.object({
  identityToken: z.string().min(1, 'identityToken is required'),
});

/**
 * Change password (Settings → Account → Change password).
 *
 * The "number or symbol" rule lives here, not on the shared `password` above:
 * the screen lists it as a must-have, but tightening register/reset as a side
 * effect would reject signups the app currently accepts. Anything that is not
 * an ASCII letter counts as "a number or symbol".
 *
 * The rules that need the account — different from the current and the last
 * password, not the email or username — are checked in the controller.
 *
 * `confirmPassword` is optional: the screen already shows "Both entries match"
 * client-side, but when it is sent it must agree.
 */
export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password.'),
    newPassword: password.refine((value) => /[^A-Za-z]/.test(value), {
      message: 'Include at least one number or symbol.',
    }),
    confirmPassword: z.string().optional(),
  })
  .refine(
    (value) => value.confirmPassword === undefined || value.newPassword === value.confirmPassword,
    { message: 'Both passwords must match.', path: ['confirmPassword'] }
  );

export const emailChangeSchema = z.object({ newEmail: email });

export const emailChangeVerifySchema = z.object({ code: otpCode });

/**
 * Terms & Consent → "Agree and continue". `acceptedTerms` must be literally
 * true — the box is required. The versions are optional; when sent they must be
 * the ones in force (a stale screen gets 409 CONSENT_VERSION_OUTDATED).
 */
export const consentAcceptSchema = z.object({
  acceptedTerms: z.literal(true, {
    errorMap: () => ({ message: 'Agree to the Terms of Service and Privacy Policy to continue.' }),
  }),
  termsVersion: z.string().trim().min(1).optional(),
  privacyVersion: z.string().trim().min(1).optional(),
  marketingOptIn: z.boolean().default(false),
});

export const consentMarketingSchema = z.object({
  marketingOptIn: z.boolean({ required_error: 'marketingOptIn is required.' }),
});

const twoStepCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app.');

export const twoStepEnableSchema = z.object({ code: twoStepCode });

/**
 * Turning two-step off or making new backup codes: a current authenticator
 * code, or one of the backup codes (letters and digits, dash optional).
 */
export const twoStepCodeOrBackupSchema = z.object({
  code: z.string().trim().min(6, 'Enter the code.').max(20),
});

export const twoStepVerifySchema = z.object({
  challengeToken: z.string().min(1, 'Please sign in again.'),
  code: z.string().trim().min(4, 'Enter the code.').max(20),
  // totp: 6 digits from the app · backup_code: one of the saved codes ·
  // email: the code sent by POST /auth/2fa/email
  method: z.enum(['totp', 'backup_code', 'email']).default('totp'),
});

export const twoStepEmailSchema = z.object({
  challengeToken: z.string().min(1, 'Please sign in again.'),
});

export const phoneSetSchema = z.object({
  // Firebase ID token from the app after Firebase Phone Auth succeeds.
  idToken: z.string().min(1, 'idToken is required'),
});

// --- Admin console (AD-1) ----------------------------------------------------

const consoleRole = z.enum(['safety_lead', 'moderator', 'support', 'finance'], {
  errorMap: () => ({ message: 'Pick a role: safety_lead, moderator, support or finance.' }),
});
const challengeToken = z.string().min(1, 'Sign in again.');

export const adminChallengeSchema = z.object({ challengeToken });
export const adminCodeSchema = z.object({
  challengeToken,
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app.'),
});
/** Console sign-in step 2: the 6 digits, or one of the backup codes shown at setup (XXXXX-XXXXX). */
export const adminVerifySchema = z.object({
  challengeToken,
  code: z
    .string()
    .trim()
    .regex(/^(\d{6}|[A-Za-z0-9]{5}[ -]?[A-Za-z0-9]{5})$/, 'Enter the 6-digit code from your authenticator app, or a backup code.'),
});
export const adminInviteSchema = z.object({ email, role: consoleRole });
export const adminRoleChangeSchema = z.object({ role: consoleRole });
export const adminAcceptInviteSchema = z.object({
  name: z.string().trim().min(2, 'Enter your name.').max(120),
  password,
});
export const adminExportLogSchema = z.object({
  area: z.string().trim().min(1).max(60),
  rows: z.number().int().min(0).max(1000000),
  filters: z.record(z.any()).optional(),
});
