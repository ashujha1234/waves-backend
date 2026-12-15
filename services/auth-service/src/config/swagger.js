import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// glob patterns must use forward slashes, otherwise nothing matches on Windows
const srcDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

const OTP_EXAMPLE = '0'.repeat(Math.max(env.otp.length - 2, 1)) + '42';

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Chum Auth Service',
      version: '1.1.0',
      description: [
        'Owns accounts and credentials for Chum. Issues access and refresh tokens; other',
        'services verify access tokens with the shared JWT_ACCESS_SECRET and never read this',
        'database directly.',
        '',
        '### Errors carry a code',
        '',
        'Every failure answers with a stable `code`, a `message` that can be shown to the user',
        'as-is, and `details` the client can act on:',
        '',
        '```json',
        '{ "success": false,',
        '  "code": "OTP_INCORRECT",',
        '  "message": "That code isn\'t right. 4 tries left.",',
        '  "details": { "attemptsRemaining": 4, "canResend": true, "action": "retry" } }',
        '```',
        '',
        '**Switch on `code`, never on `message`.** Wording is meant to be improved and translated;',
        'a client matching on message text breaks the first time someone fixes a typo. `code` is the',
        'contract.',
        '',
        '`details.action` says what the UI should do: `retry` (stay on the field), `resend` (enable',
        'the Resend button), `wait` (run a cooldown from `retryAfterSeconds`), `sign_in`,',
        '`restart_signup`, `restart_password_reset`, `use_social_login`, `use_password`,',
        '`contact_support`, `refresh_or_sign_in` (try the refresh token first, then fall back to the',
        'sign-in screen), `none`.',
        '',
        '| code | status | shown to the user |',
        '| --- | --- | --- |',
        '| `VALIDATION_FAILED` | 400 | the offending field\'s own message, plus `details.fields` |',
        '| `OTP_INCORRECT` | 400 | "That code isn\'t right. 4 tries left." |',
        '| `OTP_EXPIRED` | 400 | "This code has expired. Tap Resend to get a new one." |',
        '| `OTP_ATTEMPTS_EXHAUSTED` | 400 / 429 | "Too many wrong tries. Tap Resend to get a new code." |',
        '| `OTP_RATE_LIMITED` | 429 | "Too many codes requested. Try again in 15 minutes." |',
        '| `EMAIL_TAKEN` | 409 | "That email already has an account. Try signing in instead." |',
        '| `REGISTRATION_EXPIRED` | 410 | "Your signup timed out. Please sign up again." |',
        '| `REGISTRATION_NOT_STARTED` | 404 | "No signup in progress for that email. Please sign up first." |',
        '| `ACCOUNT_HAS_NO_PASSWORD` | 400 | "This account signs in with google, so it has no password to reset…" |',
        '| `INVALID_CREDENTIALS` | 401 | "Email or password is incorrect." |',
        '| `ACCOUNT_USES_SOCIAL_LOGIN` | 400 | "This account signs in with google. Use the google button instead." |',
        '| `ACCOUNT_DISABLED` | 403 | "This account has been disabled. Please contact support." |',
        '| `ACCOUNT_NOT_FOUND` | 401 | "We couldn\'t find that account. Please sign up." |',
        '| `AUTH_REQUIRED` | 401 | "Please sign in to continue." |',
        '| `ACCESS_TOKEN_EXPIRED` | 401 | "Your session has expired. Please sign in again." |',
        '| `ACCESS_TOKEN_INVALID` | 401 | "Please sign in again." |',
        '| `SESSION_EXPIRED` | 401 | "Your session has expired. Please sign in again." |',
        '| `RESET_TOKEN_INVALID` | 401 | "This password reset link is no longer valid…" |',
        '| `PASSWORD_SAME_AS_CURRENT` | 400 | "That is already your current password. Choose a different one." |',
        '| `PASSWORD_REUSED` | 400 | "You\'ve used that password before. Choose one you haven\'t used here." |',
        '| `PASSWORD_MATCHES_IDENTITY` | 400 | "Your password can\'t be your email or username. Choose something else." |',
        '| `CURRENT_PASSWORD_INCORRECT` | 400 | "Your current password isn\'t right. 4 tries left." |',
        '| `PASSWORD_CHANGE_LOCKED` | 429 | "Too many wrong tries. Try again in 15 minutes, or use Forgot password." |',
        '| `ACCOUNT_HAS_NO_PASSWORD` | 409 | (POST /auth/password/change) "This account signs in with google, so it has no password to change." |',
        '| `EMAIL_SAME_AS_CURRENT` | 400 | "That\'s already your email. Enter a different address." |',
        '| `EMAIL_TAKEN` | 409 | (email change) "That email is already used by another account. Try a different one." |',
        '| `EMAIL_CHANGE_NOT_PENDING` | 404 | "There is no email change waiting to be confirmed. Enter your new address again." |',
        '| `ADMIN_SETUP_REFUSED` | 403 | "Not allowed. An admin token or a valid setup key is required." |',
        '| `ALREADY_ADMIN` | 409 | "That account is already an admin." |',
        '| `GOOGLE_NOT_CONFIGURED` | 503 | "Google sign-in is unavailable right now." |',
        '| `GOOGLE_TOKEN_INVALID` | 401 | "Google sign-in didn\'t complete. Please try again." |',
        '| `APPLE_NOT_IMPLEMENTED` | 501 | "Apple sign-in is not available yet." |',
        '| `INTERNAL_ERROR` | 500 | "Something went wrong on our side. Please try again." |',
        '| `INVALID_JSON` | 400 | The request body is not valid JSON. |',
        '',
        'Every error body carries a `code` — in this service and every other. An error with no',
        'reason of its own gets one from its status: `BAD_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`,',
        '`NOT_FOUND` (e.g. an unknown route), `CONFLICT`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`.',
        '',
        'Two pairs are deliberately **not** distinguished:',
        '',
        '- `INVALID_CREDENTIALS` covers both "no such account" and "wrong password". Two messages',
        '  would let anyone check which addresses are registered.',
        '- `OTP_EXPIRED` covers "no code was requested", "already used" and "aged out". The user',
        '  cannot tell them apart and the next step is identical in all three; splitting them would',
        '  also reveal whether a code is currently pending for an address.',
        '',
        '`ACCESS_TOKEN_EXPIRED` and `ACCESS_TOKEN_INVALID` *are* separated, because they need',
        'opposite handling: refresh silently on the first, send the user to sign in on the second.',
        '',
        '### Registration is two steps',
        '',
        '`POST /auth/register` creates **nothing**. It parks the email and a bcrypt hash of the',
        'password in a staging collection, emails a code, and answers 202. The account is created by',
        '`POST /auth/otp/verify` with `purpose=register`, which returns the same',
        '`{user, accessToken, refreshToken}` payload registration used to return directly.',
        '',
        'Until that code is verified the address has no account: it cannot log in, cannot be found,',
        'cannot be sent a password reset. An address nobody has proven they own should not become an',
        'account.',
        '',
        `Staged rows lapse after ${env.pendingRegistration.ttlSeconds} seconds`,
        '(`PENDING_REGISTRATION_TTL_SECONDS`) so an abandoned signup does not hold an address.',
        '',
        '### Sign-in routes',
        '',
        '- **Password** — `/auth/register` then `/auth/otp/verify` with `purpose=register`, then',
        '  `/auth/login`',
        '- **One-time code** — `/auth/otp/request` then `/auth/otp/verify`',
        '- **Password reset** — `/auth/password/forgot`, verify the code with',
        '  `purpose=password_reset`, then `/auth/password/reset`',
        '- **Social** — `/auth/social/google` (Apple returns 501 pending credentials)',
        '',
        '### OTP rules',
        '',
        `- ${env.otp.length} digits, valid for ${env.otp.ttlSeconds} seconds`,
        `- ${env.otp.maxAttempts} wrong attempts burn the code`,
        `- ${env.otp.maxRequestsPerWindow} codes per address per ${Math.round(env.otp.requestWindowSeconds / 60)} minutes`,
        '- Stored only as a bcrypt hash, single use',
        '- Requesting a code always answers 200, registered or not, so the endpoint cannot',
        '  be used to discover which emails have accounts',
        '',
        '### Settings (signed in)',
        '',
        '- **Change password** — `POST /auth/password/change`; returns a fresh token pair for this',
        '  device and signs every other device out',
        '- **Change email** — `POST /auth/email/change` (code to the new address) →',
        '  `POST /auth/email/change/verify`; `/resend` and `DELETE /auth/email/change` around it',
        '- **Account screen** — `GET /auth/me`',
        '',
        '### Deleted accounts',
        '',
        'After user-service deletes an account (`POST /internal/users/{id}/account-deleted`), every',
        'sign-in path answers as if it never existed: `INVALID_CREDENTIALS` for password sign-in,',
        '`ACCOUNT_NOT_FOUND` for codes, `SESSION_EXPIRED` for refresh.',
      ].join('\n'),
      license: { name: 'ISC' },
    },
    servers: [
      { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
      { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
    ],
    tags: [
      { name: 'Auth', description: 'Registration, password sign-in, token lifecycle' },
      { name: 'OTP', description: 'One-time code issue and verification' },
      { name: 'Password', description: 'Forgot and reset password' },
      { name: 'Social', description: 'Google and Apple sign-in' },
      { name: 'Email change', description: 'Settings → Email: move the account to a new address' },
      { name: 'Consent', description: 'Terms & Consent screen and the marketing opt-in' },
      { name: 'Two-step', description: 'Authenticator-app two-step verification and its sign-in step' },
      { name: 'Phone', description: 'Phone number on the account, proven with Firebase Phone Auth' },
      { name: 'Admin', description: 'Admin account provisioning' },
      { name: 'Internal', description: 'Service-to-service, not for clients (X-Internal-Key)' },
      { name: 'Health', description: 'Service health probes' },
    ],
    components: {
      /**
       * Two schemes rather than one, purely so Swagger UI's Authorize dialog
       * shows two boxes. Both send `Authorization: Bearer <token>` — the split
       * exists so you can paste a normal token and an admin token once each and
       * stop re-authorising between every call.
       */
      parameters: {
        InternalUserId: {
          in: 'path',
          name: 'userId',
          required: true,
          schema: { type: 'string', example: '66b1f0c2e1a4f2a1b8c9d0e1' },
          description: 'Account id — the same id every other service uses as userId',
        },
        InternalKey: {
          in: 'header',
          name: 'X-Internal-Key',
          required: true,
          schema: { type: 'string' },
          description: 'INTERNAL_API_KEY, shared by every service',
        },
      },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Any signed-in account. Paste the accessToken from POST /auth/login.',
        },
        adminAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'An account with role "admin". Only POST /auth/admin uses it here, and only to create further admins — the setupKey in the body is the alternative.',
        },
      },
      schemas: {
        RegistrationPendingResponse: {
          type: 'object',
          description:
            'No account exists yet. Verify the code with POST /auth/otp/verify and purpose=register to create it.',
          properties: {
            success: { type: 'boolean', example: true },
            message: {
              type: 'string',
              example: 'Verify the code sent to your email to finish signing up.',
            },
            data: {
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email' },
                verificationRequired: { type: 'boolean', example: true },
                purpose: { type: 'string', example: 'register' },
                expiresInSeconds: {
                  type: 'integer',
                  example: env.otp.ttlSeconds,
                  description: 'Lifetime of the code — drives the on-screen countdown',
                },
                registrationExpiresInSeconds: {
                  type: 'integer',
                  example: env.pendingRegistration.ttlSeconds,
                  description:
                    'How long the parked signup lasts. After this, register again from scratch.',
                },
                devCode: {
                  type: 'string',
                  example: OTP_EXAMPLE,
                  description:
                    'TESTING ONLY. Present only when the server runs with OTP_DEBUG_EXPOSE=true outside production.',
                },
              },
            },
          },
        },
        RegisterRequest: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', example: 'you@example.com' },
            password: { type: 'string', format: 'password', minLength: 8, example: 'sup3rsecret' },
            acceptedTerms: {
              type: 'boolean',
              example: true,
              description:
                'The terms box on the register screen. When true, the agreement is recorded as the account is created (same as POST /auth/me/consents), so the verify response has consent.required false. Optional.',
            },
            termsVersion: {
              type: 'string',
              example: '2026-10-01',
              description: 'Optional. Left out means the version in force. A stale version is ignored, not an error; the account then sees the Terms & Consent screen.',
            },
            privacyVersion: { type: 'string', example: '2026-10-01', description: 'Optional, same rule as termsVersion.' },
            marketingOptIn: { type: 'boolean', example: false, description: 'Optional, default false. Only used with acceptedTerms true.' },
          },
        },
        LoginRequest: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', example: 'you@example.com' },
            password: { type: 'string', format: 'password', example: 'sup3rsecret' },
          },
        },
        OtpRequest: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', example: 'you@example.com' },
            purpose: {
              type: 'string',
              enum: ['login', 'password_reset'],
              default: 'login',
              description: 'A code issued for one purpose is rejected for the other.',
            },
          },
        },
        OtpVerifyRequest: {
          type: 'object',
          required: ['email', 'code'],
          properties: {
            email: { type: 'string', format: 'email', example: 'you@example.com' },
            code: {
              type: 'string',
              example: OTP_EXAMPLE,
              description: `${env.otp.length} digits, as typed into the boxes on the verify screen`,
            },
            purpose: { type: 'string', enum: ['login', 'password_reset'], default: 'login' },
          },
        },
        OtpSentResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: {
              type: 'string',
              example: `Code sent to you@example.com. It expires in ${env.otp.ttlSeconds} seconds.`,
              description: 'Safe to show as-is — names the address and the lifetime',
            },
            data: {
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email' },
                purpose: {
                  type: 'string',
                  enum: ['login', 'register', 'password_reset', 'email_change'],
                },
                sent: { type: 'boolean', example: true },
                reason: {
                  type: 'string',
                  example: 'to sign in',
                  description: 'What the code is for, in words, for the verify screen',
                },
                resendAfterSeconds: {
                  type: 'integer',
                  example: env.otp.ttlSeconds,
                  description: 'How long to keep the Resend button disabled',
                },
                expiresInSeconds: {
                  type: 'integer',
                  example: env.otp.ttlSeconds,
                  description: 'Drives the on-screen countdown',
                },
                devCode: {
                  type: 'string',
                  example: OTP_EXAMPLE,
                  description: [
                    'TESTING ONLY. Present only when the server runs with',
                    'OTP_DEBUG_EXPOSE=true outside production, and only when the address',
                    'is registered. Never rely on it from a client — in production the',
                    'field is absent and the code exists only in the email.',
                  ].join(' '),
                },
              },
            },
          },
        },
        ForgotPasswordRequest: {
          type: 'object',
          required: ['email'],
          properties: {
            email: { type: 'string', format: 'email', example: 'you@example.com' },
          },
        },
        ResetPasswordRequest: {
          type: 'object',
          required: ['resetToken', 'newPassword', 'confirmPassword'],
          properties: {
            resetToken: {
              type: 'string',
              description: 'Returned by /auth/otp/verify with purpose=password_reset',
            },
            newPassword: { type: 'string', format: 'password', minLength: 8 },
            confirmPassword: { type: 'string', format: 'password', minLength: 8 },
          },
        },
        ResetTokenResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                resetToken: { type: 'string' },
                expiresIn: { type: 'string', example: env.jwt.resetExpiresIn },
              },
            },
          },
        },
        CreateAdminRequest: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', example: 'admin@chum.app' },
            password: { type: 'string', format: 'password', minLength: 8 },
            setupKey: {
              type: 'string',
              description:
                'ADMIN_SETUP_KEY value. Required unless the request carries an existing admin bearer token.',
            },
          },
        },
        GoogleSignInRequest: {
          type: 'object',
          required: ['idToken'],
          properties: {
            idToken: {
              type: 'string',
              description: 'ID token from the Google sign-in SDK, not an access token',
            },
          },
        },
        AppleSignInRequest: {
          type: 'object',
          required: ['identityToken'],
          properties: {
            identityToken: { type: 'string', description: 'identityToken from Sign in with Apple' },
          },
        },
        RefreshRequest: {
          type: 'object',
          required: ['refreshToken'],
          properties: {
            refreshToken: { type: 'string', example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...' },
          },
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'string', example: '66b1f0c2e1a4f2a1b8c9d0e1' },
            email: { type: 'string', format: 'email' },
            name: {
              type: 'string',
              nullable: true,
              description: 'Set later by the profile creation wizard, absent right after register',
            },
            role: { type: 'string', enum: ['user', 'admin'] },
            providers: {
              type: 'array',
              items: { type: 'string', enum: ['local', 'google', 'apple'] },
              example: ['local'],
            },
            emailVerifiedAt: { type: 'string', format: 'date-time', nullable: true },
            isActive: { type: 'boolean' },
            lastLoginAt: { type: 'string', format: 'date-time', nullable: true },
            pendingEmail: {
              type: 'string',
              format: 'email',
              nullable: true,
              description: 'An email change waiting for its code. Absent/null when none.',
            },
            passwordChangedAt: { type: 'string', format: 'date-time', nullable: true },
            emailChangedAt: { type: 'string', format: 'date-time', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        Account: {
          description: 'GET /auth/me — the User fields plus what Settings → Account and Email need.',
          allOf: [
            { $ref: '#/components/schemas/User' },
            {
              type: 'object',
              properties: {
                emailVerifiedAt: { type: 'string', format: 'date-time', nullable: true },
                emailAddedAt: {
                  type: 'string',
                  format: 'date-time',
                  description: '"Added 12 Mar 2026" — emailChangedAt if the email was ever changed, else createdAt',
                },
                pendingEmail: { type: 'string', format: 'email', nullable: true },
                phone: {
                  type: 'string',
                  nullable: true,
                  example: null,
                  description: 'Always null — no phone number is stored (phone change is not built)',
                },
                hasPassword: {
                  type: 'boolean',
                  description: 'false for a Google-only account; Change password answers 409 for it',
                },
                passwordChangedAt: { type: 'string', format: 'date-time', nullable: true },
                twoStepEnabled: {
                  type: 'boolean',
                  example: false,
                  description: 'Always false — two-step verification is not built',
                },
              },
            },
          ],
        },
        AccountEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { $ref: '#/components/schemas/Account' },
          },
        },
        ChangePasswordRequest: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          properties: {
            currentPassword: { type: 'string', format: 'password', example: 'sup3rsecret' },
            newPassword: {
              type: 'string',
              format: 'password',
              minLength: 8,
              maxLength: 128,
              example: 'Monsoon@2026',
              description:
                'At least 8 characters with a number or symbol; not the current or last password; not the email, its local part, or the username',
            },
            confirmPassword: {
              type: 'string',
              format: 'password',
              example: 'Monsoon@2026',
              description: 'Optional. When sent it must equal newPassword.',
            },
          },
        },
        ChangePasswordResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Password updated. Other devices have been signed out.' },
            data: {
              type: 'object',
              properties: {
                accessToken: { type: 'string', description: 'Store it — replaces this device\'s token' },
                refreshToken: {
                  type: 'string',
                  description: 'Store it — the previous refresh token was revoked with all the others',
                },
                passwordChangedAt: { type: 'string', format: 'date-time' },
                sessionsRevoked: {
                  type: 'integer',
                  example: 3,
                  description: 'Refresh tokens revoked, including the one this device held before',
                },
              },
            },
          },
        },
        EmailChangeRequest: {
          type: 'object',
          required: ['newEmail'],
          properties: {
            newEmail: { type: 'string', format: 'email', example: 'aayushi.sharma@gmail.com' },
          },
        },
        EmailChangeVerifyRequest: {
          type: 'object',
          required: ['code'],
          properties: {
            code: {
              type: 'string',
              example: OTP_EXAMPLE,
              description: `${env.otp.length} digits, from the mail sent to the new address`,
            },
          },
        },
        EmailChangeVerifiedResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Email updated. Your new address is verified and in use.' },
            data: {
              type: 'object',
              properties: {
                oldEmail: { type: 'string', format: 'email', example: 'aayushi@gmail.com' },
                newEmail: { type: 'string', format: 'email', example: 'aayushi.sharma@gmail.com' },
                verified: { type: 'boolean', example: true },
                emailVerifiedAt: { type: 'string', format: 'date-time' },
                accessToken: {
                  type: 'string',
                  description: 'Fresh access token carrying the new email claim. Refresh token unchanged.',
                },
              },
            },
          },
        },
        EmailChangeCancelResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Email change cancelled.' },
            data: {
              type: 'object',
              properties: {
                cancelled: { type: 'boolean', description: 'false when nothing was pending' },
                email: { type: 'string', format: 'email', description: 'The unchanged current email' },
                pendingEmail: { type: 'string', nullable: true, example: null },
              },
            },
          },
        },
        InternalAccountDeletedResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: { deleted: { type: 'boolean', example: true } },
            },
          },
        },
        InternalContactResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                email: { type: 'string', format: 'email' },
                emailVerifiedAt: { type: 'string', format: 'date-time', nullable: true },
              },
            },
          },
        },
        UserEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { $ref: '#/components/schemas/User' },
          },
        },
        OnboardingStatus: {
          type: 'object',
          nullable: true,
          description: [
            'Where the profile wizard stands, so a client can route straight to the app or back',
            'into onboarding without a second call.',
            '',
            'When isComplete is true only isComplete and completenessScore are present. When it is',
            'false the block carries the same fields as GET /users/me/onboarding.',
            '',
            'null means user-service was unreachable — the sign-in still succeeded, so fall back to',
            'calling GET /users/me/onboarding.',
          ].join(' '),
          properties: {
            isComplete: { type: 'boolean', example: false },
            currentStep: { type: 'integer', example: 3, description: 'Resume here' },
            completedSteps: { type: 'array', items: { type: 'integer' }, example: [1, 2] },
            skippedSteps: { type: 'array', items: { type: 'integer' }, example: [] },
            completenessScore: { type: 'integer', example: 45 },
            missing: {
              type: 'array',
              items: { type: 'string' },
              example: ['professional', 'identity', 'interests'],
            },
            totalSteps: { type: 'integer', example: 5 },
          },
        },
        AuthResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Signed in.' },
            data: {
              type: 'object',
              properties: {
                user: { $ref: '#/components/schemas/User' },
                accessToken: { type: 'string' },
                refreshToken: { type: 'string' },
                profile: { $ref: '#/components/schemas/OnboardingStatus' },
              },
            },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'auth-service' },
            uptime: { type: 'number' },
            timestamp: { type: 'string', format: 'date-time' },
            environment: { type: 'string' },
            database: {
              type: 'object',
              properties: {
                state: { type: 'string', example: 'connected' },
                reachable: { type: 'boolean' },
              },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['success', 'code', 'message'],
          properties: {
            success: { type: 'boolean', example: false },
            code: {
              type: 'string',
              example: 'OTP_INCORRECT',
              description:
                'Stable identifier — switch on this, never on message. See the list in the description above.',
            },
            message: {
              type: 'string',
              example: "That code isn't right. 4 tries left.",
              description: 'Safe to display to the user as-is. Wording may change; code will not.',
            },
            details: {
              type: 'object',
              nullable: true,
              properties: {
                action: {
                  type: 'string',
                  enum: [
                    'retry',
                    'resend',
                    'wait',
                    'sign_in',
                    'refresh_or_sign_in',
                    'restart_signup',
                    'restart_password_reset',
                    'use_social_login',
                    'use_password',
                    'contact_support',
                    'restart_email_change',
                    'none',
                  ],
                  description: 'What the UI should do next',
                },
                attemptsRemaining: {
                  type: 'integer',
                  description: 'OTP_INCORRECT only — how many tries are left',
                },
                canResend: { type: 'boolean', description: 'Whether the Resend button should be enabled' },
                retryAfterSeconds: {
                  type: 'integer',
                  description:
                    'OTP_RATE_LIMITED only — cooldown length, also sent as the Retry-After header',
                },
                fields: {
                  type: 'object',
                  description: 'VALIDATION_FAILED only — per-field messages, for marking inputs red',
                  additionalProperties: { type: 'string' },
                },
                field: {
                  type: 'string',
                  example: 'newPassword',
                  description: 'Which single input to mark, when the error concerns exactly one',
                },
              },
            },
          },
        },
      },
    },
  },
  apis: [`${srcDir}/routes/*.js`],
});

export const mountSwagger = (app) => {
  app.get('/docs.json', (req, res) => res.json(swaggerSpec));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      explorer: true,
      customSiteTitle: 'Chum Auth Service Docs',
      // Keeps the Authorize token across reloads.
      swaggerOptions: { persistAuthorization: true },
    })
  );
};
