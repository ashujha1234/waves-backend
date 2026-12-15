import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 3000),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  /**
   * The origin the gateway is reachable on from outside this machine — a dev
   * tunnel in development, the real domain later.
   *
   * Only the docs use it: it becomes a second entry in Swagger's server dropdown
   * so an app developer can "Try it out" against the same stack from another
   * network. Empty means there is no such origin, and the dropdown shows
   * localhost alone.
   */
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  proxyTimeoutMs: toInt(process.env.PROXY_TIMEOUT_MS, 10000),
  rateLimit: {
    windowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    max: toInt(process.env.RATE_LIMIT_MAX, 2000),
  },
  /**
   * The share pages (/h, /u, /g) read hidden-from-the-app previews over each
   * service's /internal routes, which take this key, not a user token. Same
   * value as every other service. Unset = those pages always say "not available".
   */
  internalApiKey: process.env.INTERNAL_API_KEY,
  /**
   * App links (slice 10): what /.well-known/assetlinks.json and
   * apple-app-site-association vouch for, so a tapped share link opens the app
   * instead of the browser. Fingerprints are the SHA-256 of each signing key
   * (debug, upload, Play app signing), comma-separated. Empty = valid but empty
   * files, and the links simply open the web page.
   */
  appLinks: {
    androidPackage: process.env.ANDROID_PACKAGE_NAME || 'com.techverse.chum',
    androidFingerprints: (process.env.ANDROID_SHA256_FINGERPRINTS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    appleTeamId: (process.env.APPLE_TEAM_ID || '').trim(),
    iosBundleId: process.env.IOS_BUNDLE_ID || 'com.techverse.chum',
  },
  services: {
    auth: process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:4001',
    user: process.env.USER_SERVICE_URL || 'http://127.0.0.1:4002',
    hotspot: process.env.HOTSPOT_SERVICE_URL || 'http://127.0.0.1:4003',
    feed: process.env.FEED_SERVICE_URL || 'http://127.0.0.1:4004',
    notification: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
    chat: process.env.CHAT_SERVICE_URL || 'http://127.0.0.1:4006',
  },
};

export const isProduction = env.nodeEnv === 'production';
