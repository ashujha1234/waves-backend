import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const toBool = (value, fallback) => {
  if (value === undefined) return fallback;
  return value === 'true' || value === '1';
};

const nodeEnv = process.env.NODE_ENV || 'production'; // unset = production; local .env says development

export const env = {
  nodeEnv,
  port: toInt(process.env.PORT, 4001),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_auth',
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 10),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET,
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    // Reset tokens get their own secret so a leaked reset token can never be
    // replayed as an access token, and vice versa.
    resetSecret: process.env.JWT_RESET_SECRET,
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
    resetExpiresIn: process.env.JWT_RESET_EXPIRES_IN || '10m',
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  bcryptRounds: toInt(process.env.BCRYPT_ROUNDS, 10),
  otp: {
    length: toInt(process.env.OTP_LENGTH, 4),
    ttlSeconds: toInt(process.env.OTP_TTL_SECONDS, 60),
    maxAttempts: toInt(process.env.OTP_MAX_ATTEMPTS, 5),
    // Throttle window for how many codes one address may request.
    requestWindowSeconds: toInt(process.env.OTP_REQUEST_WINDOW_SECONDS, 900),
    maxRequestsPerWindow: toInt(process.env.OTP_MAX_REQUESTS_PER_WINDOW, 3),
    // Echoes the issued code back in the API response so the flow is testable
    // without opening a mailbox. Forced off in production regardless of the
    // variable: a code handed to its own caller is not a second factor, and the
    // field only appears for registered addresses, which would undo the
    // enumeration resistance the endpoint is built for.
    exposeInResponse: nodeEnv !== 'production' && toBool(process.env.OTP_DEBUG_EXPOSE, false),
  },
  // Settings → Change password: wrong "current password" guesses allowed in a
  // row before the screen locks for lockSeconds.
  passwordChange: {
    maxAttempts: toInt(process.env.PASSWORD_CHANGE_MAX_ATTEMPTS, 5),
    lockSeconds: toInt(process.env.PASSWORD_CHANGE_LOCK_SECONDS, 900),
  },
  // How long a submitted-but-unverified registration is kept before it lapses.
  // Long enough to fetch a code from a slow inbox, short enough that an
  // abandoned signup does not hold an email address indefinitely.
  pendingRegistration: {
    ttlSeconds: toInt(process.env.PENDING_REGISTRATION_TTL_SECONDS, 900),
  },
  // The only service auth-service talks to, and only to report onboarding
  // progress on a sign-in response. A failure here never fails the sign-in —
  // see services/userService.client.js.
  userService: {
    url: process.env.USER_SERVICE_URL || 'http://127.0.0.1:4002',
    timeoutMs: toInt(process.env.USER_SERVICE_TIMEOUT_MS, 3000),
  },
  mail: {
    // 'console' prints the mail to stdout — the default in development so the
    // full OTP flow is testable without any SMTP account.
    driver: process.env.MAIL_DRIVER || 'console',
    from: process.env.MAIL_FROM || 'Chum <no-reply@chum.app>',
    smtp: {
      host: process.env.SMTP_HOST,
      port: toInt(process.env.SMTP_PORT, 587),
      secure: toBool(process.env.SMTP_SECURE, false),
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  },
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID,
  },
  // Terms & Consent screen. Bump a version when the document changes and every
  // account answers `consent.required: true` until it agrees again.
  consent: {
    termsVersion: process.env.TERMS_VERSION || '2026-10-01',
    privacyVersion: process.env.PRIVACY_VERSION || '2026-10-01',
  },
  // Two-step verification with an authenticator app. No SMS, no provider.
  twoStep: {
    issuer: process.env.TWO_STEP_ISSUER || 'Chum',
    // Encrypts the stored authenticator secrets. Falls back to the access
    // secret so development needs no extra variable; set its own in production.
    encryptionKey: process.env.TWO_STEP_ENCRYPTION_KEY || process.env.JWT_ACCESS_SECRET,
    // The token between "password right" and "code right". Falls back to the
    // reset secret; the `type` claim keeps the two from being swapped.
    challengeSecret: process.env.JWT_TWO_STEP_SECRET || process.env.JWT_RESET_SECRET,
    challengeExpiresIn: process.env.TWO_STEP_CHALLENGE_EXPIRES_IN || '10m',
    // A started-but-unconfirmed setup is thrown away after this long.
    setupTtlSeconds: toInt(process.env.TWO_STEP_SETUP_TTL_SECONDS, 900),
    backupCodeCount: toInt(process.env.TWO_STEP_BACKUP_CODES, 10),
    // Wrong codes in a row before the account's code checks lock.
    maxAttempts: toInt(process.env.TWO_STEP_MAX_ATTEMPTS, 5),
    lockSeconds: toInt(process.env.TWO_STEP_LOCK_SECONDS, 900),
  },
  // Phone number on the account, proven with Firebase Phone Auth: the app gets
  // the SMS code from Firebase and sends us the Firebase ID token. Left blank,
  // the phone routes answer 503 and GET /auth/me says `phoneVerification.available: false`.
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID,
    // Development only: accept "dev:+919999900001" as a token, so the phone
    // routes can be tested before a Firebase project exists. Never in production.
    phoneDevBypass: nodeEnv === 'development' && toBool(process.env.PHONE_DEV_BYPASS, false),
  },
  // Bootstrap key for creating the very first admin. Once an admin exists they
  // can create more with their own token and this key should be removed.
  adminSetupKey: process.env.ADMIN_SETUP_KEY,
  // Admin console (AD-1): where invite links point, and how long they last.
  adminConsole: {
    url: (process.env.ADMIN_CONSOLE_URL || 'http://localhost:5173').replace(/\/+$/, ''),
    inviteTtlDays: toInt(process.env.ADMIN_INVITE_TTL_DAYS, 7),
  },
  // Shared secret for service-to-service calls that carry no user token —
  // user-service telling us an account was deleted, and reading the contact
  // email for a support ticket. Must match every other service's value.
  internalApiKey: process.env.INTERNAL_API_KEY,
  // Security alerts (password changed, email changed). Fire-and-forget — see
  // services/notification.client.js.
  notificationService: {
    url: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
    timeoutMs: Number.parseInt(process.env.NOTIFICATION_SERVICE_TIMEOUT_MS, 10) || 3000,
  },
};

export const isProduction = env.nodeEnv === 'production';

/**
 * Fail at boot rather than at first login: a missing secret would otherwise make
 * jsonwebtoken throw per-request, or worse, sign tokens nobody can verify.
 */
export const assertRequiredEnv = () => {
  const missing = [];
  if (!env.jwt.accessSecret) missing.push('JWT_ACCESS_SECRET');
  if (!env.jwt.refreshSecret) missing.push('JWT_REFRESH_SECRET');
  if (!env.jwt.resetSecret) missing.push('JWT_RESET_SECRET');
  // Without it /internal would either be open to anyone or refuse everyone —
  // and account deletion would silently leave the login alive.
  if (!env.internalApiKey) missing.push('INTERNAL_API_KEY');

  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  if (env.mail.driver === 'smtp' && !env.mail.smtp.host) {
    throw new Error('MAIL_DRIVER=smtp requires SMTP_HOST');
  }
};
