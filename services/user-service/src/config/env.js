import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 4002),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_user',
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 10),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    // Verify only. This service never signs tokens — auth-service owns that.
    accessSecret: process.env.JWT_ACCESS_SECRET,
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  storage: {
    // Local disk for now, behind an S3-shaped interface. Everything under
    // public/ is served statically; private/ never is.
    root: process.env.UPLOAD_ROOT || 'uploads',
    // local (default) or azure. See src/utils/blobStore.js.
    driver: (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase(),
    azure: {
      connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
      publicContainer: process.env.AZURE_PUBLIC_CONTAINER || 'user-public',
      privateContainer: process.env.AZURE_PRIVATE_CONTAINER || 'user-private',
      // Optional CDN or custom domain in front of the public container.
      publicUrl: process.env.AZURE_PUBLIC_URL || '',
    },
    publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://localhost:${toInt(process.env.PORT, 4002)}`,
    maxImageBytes: toInt(process.env.MAX_IMAGE_BYTES, 5 * 1024 * 1024),
    // The upload screen states "JPG, PNG or PDF · Max 10MB".
    maxDocumentBytes: toInt(process.env.MAX_DOCUMENT_BYTES, 10 * 1024 * 1024),
    // QR file share ("Share a document / photo"): the upload screen says "Max 25MB".
    maxShareFileBytes: toInt(process.env.MAX_SHARE_FILE_BYTES, 25 * 1024 * 1024),
    // Signs the short-lived links that expose KYC scans to reviewers.
    signingSecret: process.env.FILE_SIGNING_SECRET,
    signedUrlTtlSeconds: toInt(process.env.SIGNED_URL_TTL_SECONDS, 300),
  },
};

// feed-service holds a copy of each profile's visibility on every post, so a
// change here has to be propagated. See services/feedService.client.js.
env.feedService = {
  url: process.env.FEED_SERVICE_URL || 'http://127.0.0.1:4004',
  timeoutMs: Number.parseInt(process.env.FEED_SERVICE_TIMEOUT_MS, 10) || 5000,
};
env.internalApiKey = process.env.INTERNAL_API_KEY;

// "People You Might Know". Mutual connections outweigh everything else, because
// a shared friend is the strongest signal there is — see services/suggestions.js.
env.suggestions = {
  radiusKm: Number(process.env.SUGGESTIONS_RADIUS_KM ?? 50),
  defaultLimit: Number(process.env.SUGGESTIONS_LIMIT ?? 10),
  // How many candidates each source contributes before scoring. Fixed rather
  // than derived from `limit`, so every page is cut from the same ranked pool —
  // a pool that grew with the page size would reorder between pages. The
  // cursor walks this pool; `nextCursor: null` means it is used up.
  poolSize: Number(process.env.SUGGESTIONS_POOL_SIZE ?? 200),
  weights: {
    mutual: Number(process.env.SUGGESTIONS_WEIGHT_MUTUAL ?? 10),
    interest: Number(process.env.SUGGESTIONS_WEIGHT_INTEREST ?? 3),
    proximity: Number(process.env.SUGGESTIONS_WEIGHT_PROXIMITY ?? 1),
  },
};


/**
 * hotspot-service, read only, and only for the profile stats bar.
 *
 * This service does not otherwise know hotspots exist — the dependency runs the
 * other way, with hotspot-service reading profiles from here. The stats bar is
 * the one screen that needs a number from each service at once, and the
 * alternative is the client making three requests to draw one row.
 */
env.hotspotService = {
  url: process.env.HOTSPOT_SERVICE_URL || 'http://127.0.0.1:4003',
  timeoutMs: Number.parseInt(process.env.HOTSPOT_SERVICE_TIMEOUT_MS, 10) || 5000,
};

/**
 * Reverse geocoding for the "Auto-detected" chip under Location.
 *
 * Off unless a provider URL is configured. Turning coordinates into "Mumbai,
 * India" needs a third party, and there is no sensible fallback that invents one
 * — so with nothing configured the endpoint says so plainly rather than guessing
 * a city.
 *
 * The URL is a template with {lat} and {lng} placeholders, which keeps the choice
 * of provider a deployment decision instead of a code one.
 */
env.geocoding = {
  reverseUrl: process.env.REVERSE_GEOCODE_URL || null,
  apiKey: process.env.REVERSE_GEOCODE_API_KEY || null,
  timeoutMs: Number.parseInt(process.env.REVERSE_GEOCODE_TIMEOUT_MS, 10) || 4000,
};

// chat-service. Told when a block is made or lifted, so a chat between the
// two stops (or resumes) at once instead of after its cache expires.
// Fire-and-forget like notifications — see services/chatService.client.js.
env.chatService = {
  url: process.env.CHAT_SERVICE_URL || 'http://127.0.0.1:4006',
  timeoutMs: Number.parseInt(process.env.CHAT_SERVICE_TIMEOUT_MS, 10) || 3000,
};

// notification-service. Emitting is fire-and-forget: a failure here must never
// fail the operation that triggered it — see services/notification.client.js.
env.notificationService = {
  url: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
  timeoutMs: Number.parseInt(process.env.NOTIFICATION_SERVICE_TIMEOUT_MS, 10) || 3000,
};

/**
 * auth-service, internal only. Two calls: the locked "Reply to" address on a
 * support ticket (`GET /internal/users/:userId/contact`) and the very last step
 * of account deletion (`POST /internal/users/:userId/account-deleted`), which
 * disables the login. Both carry INTERNAL_API_KEY, never a user token.
 */
env.authService = {
  url: process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:4001',
  timeoutMs: Number.parseInt(process.env.AUTH_SERVICE_TIMEOUT_MS, 10) || 5000,
};

/**
 * Delete account.
 *
 * The cleanup calls to other services do real work — hotspot-service releases
 * seats and starts refunds, feed-service removes every post — so they get a
 * longer timeout than the read-only fan-outs above. A timeout is not fatal: the
 * step is simply retried on the next attempt, because every step is idempotent.
 *
 * `lockSeconds` is how long one attempt holds the per-account lock. Long enough
 * to cover five sequential calls at the timeout above; short enough that a
 * crashed attempt does not stop the user retrying for long.
 */
env.accountDeletion = {
  timeoutMs: Number.parseInt(process.env.ACCOUNT_DELETION_TIMEOUT_MS, 10) || 15000,
  lockSeconds: Number.parseInt(process.env.ACCOUNT_DELETION_LOCK_SECONDS, 10) || 120,
};

/**
 * Email Us / Report a Problem. The reply promise is printed on both screens
 * ("We reply within 2-3 working days"), so it comes from config rather than
 * being hard-coded in two clients.
 */
env.support = {
  expectedReply: process.env.SUPPORT_EXPECTED_REPLY || '2-3 working days',
  refPrefix: process.env.SUPPORT_REF_PREFIX || 'SP',
};

/**
 * Strike rule (admin console AD-5). When a user's strikes in the window reach
 * autoSuspendAt, hosting is paused automatically.
 *   STRIKE_AUTO_SUSPEND_AT  3   (0 = off: admins suspend by hand)
 *   STRIKE_SUSPEND_DAYS     30  (0 = until an admin reviews and restores)
 *   STRIKE_WINDOW_DAYS      90  (0 = count every strike ever)
 */
env.strikes = {
  autoSuspendAt: Math.max(0, toInt(process.env.STRIKE_AUTO_SUSPEND_AT, 3)),
  suspendDays: Math.max(0, toInt(process.env.STRIKE_SUSPEND_DAYS, 30)),
  windowDays: Math.max(0, toInt(process.env.STRIKE_WINDOW_DAYS, 90)),
};

export const isProduction = env.nodeEnv === 'production';

export const assertRequiredEnv = () => {
  if (!env.jwt.accessSecret) {
    throw new Error(
      'Missing required environment variable: JWT_ACCESS_SECRET ' +
        '(must be identical to the value set in auth-service)'
    );
  }

  if (!env.storage.signingSecret) {
    throw new Error(
      'Missing required environment variable: FILE_SIGNING_SECRET ' +
        '(signs the short-lived links that expose KYC documents to reviewers)'
    );
  }
};
