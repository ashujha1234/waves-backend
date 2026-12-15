import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 4004),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_feed',
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 10),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    // Verify only. auth-service signs; this service never does.
    accessSecret: process.env.JWT_ACCESS_SECRET,
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  // Profiles, the connection graph and the interest catalog belong to
  // user-service. This service reads them over HTTP and never opens waves_user.
  userService: {
    url: process.env.USER_SERVICE_URL || 'http://127.0.0.1:4002',
    timeoutMs: toInt(process.env.USER_SERVICE_TIMEOUT_MS, 5000),
    catalogCacheSeconds: toInt(process.env.CATALOG_CACHE_SECONDS, 300),
    // The connection list is read on nearly every feed request, so it is cached
    // briefly. Short, because accepting a request should show up promptly.
    connectionCacheSeconds: toInt(process.env.CONNECTION_CACHE_SECONDS, 30),
  },
  // Shared secret for service-to-service calls that carry no user token — the
  // only one today is user-service telling us a profile flipped to private.
  internalApiKey: process.env.INTERNAL_API_KEY,
  storage: {
    root: process.env.UPLOAD_ROOT || 'uploads',
    // local (default) or azure. See src/utils/blobStore.js.
    driver: (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase(),
    azure: {
      connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
      publicContainer: process.env.AZURE_PUBLIC_CONTAINER || 'feed-media',
      privateContainer: process.env.AZURE_PRIVATE_CONTAINER || '',
      // Optional CDN or custom domain in front of the public container.
      publicUrl: process.env.AZURE_PUBLIC_URL || '',
    },
    publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://localhost:3000',
  },
  post: {
    bodyMaxChars: toInt(process.env.POST_BODY_MAX_CHARS, 2000),
    maxMedia: toInt(process.env.POST_MAX_MEDIA, 10),
    maxImageBytes: toInt(process.env.POST_IMAGE_MAX_BYTES, 10 * 1024 * 1024),
    maxVideoBytes: toInt(process.env.POST_VIDEO_MAX_BYTES, 50 * 1024 * 1024),
    // 15 seconds by default, tunable without a code change.
    maxVideoSeconds: toInt(process.env.POST_VIDEO_MAX_SECONDS, 15),
    // Where in the clip the poster frame is grabbed from.
    posterAtSecond: Number(process.env.POST_POSTER_AT_SECOND ?? 1),
    // Explore only ranks recent posts. Without a window, a post that went
    // viral months ago would sit at the top of "trending" indefinitely.
    trendingWindowDays: toInt(process.env.FEED_TRENDING_WINDOW_DAYS, 14),
    pageSize: toInt(process.env.FEED_PAGE_SIZE, 20),
    maxPageSize: toInt(process.env.FEED_MAX_PAGE_SIZE, 50),
  },
  story: {
    // Stories are connections-only by design — there is no visibility setting
    // here, and no public case. See models/story.model.js.
    ttlHours: toInt(process.env.STORY_TTL_HOURS, 24),
    videoMaxSeconds: toInt(process.env.STORY_VIDEO_MAX_SECONDS, 15),
    maxBytes: toInt(process.env.STORY_MAX_BYTES, 50 * 1024 * 1024),
    // How often expired stories and their files are swept. A TTL index deletes
    // rows but knows nothing about disk, so this is what stops the media piling
    // up forever — see services/storyCleanup.js.
    sweepIntervalMinutes: toInt(process.env.STORY_SWEEP_INTERVAL_MINUTES, 15),
  },
  // Public web origin used to build the share link handed to the native share
  // sheet. Points at the web app, not this API.
  shareBaseUrl: process.env.SHARE_BASE_URL || 'http://localhost:3000/p',
};


// notification-service. Emitting is fire-and-forget: a failure here must never
// fail the operation that triggered it — see services/notification.client.js.
env.notificationService = {
  url: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
  timeoutMs: Number.parseInt(process.env.NOTIFICATION_SERVICE_TIMEOUT_MS, 10) || 3000,
};

// chat-service: a story like also lands as "liked your story" in the 1:1
// (chat slice 6b). Fire-and-forget, like the bell — see services/chatService.client.js.
env.chatService = {
  url: process.env.CHAT_SERVICE_URL || 'http://127.0.0.1:4006',
  timeoutMs: Number.parseInt(process.env.CHAT_SERVICE_TIMEOUT_MS, 10) || 3000,
};

export const isProduction = env.nodeEnv === 'production';

export const assertRequiredEnv = () => {
  if (!env.jwt.accessSecret) {
    throw new Error(
      'Missing required environment variable: JWT_ACCESS_SECRET ' +
        '(must be identical to the value set in auth-service)'
    );
  }
  if (!env.internalApiKey) {
    throw new Error(
      'Missing required environment variable: INTERNAL_API_KEY ' +
        '(must match the value set in user-service; without it a profile flipped ' +
        'to private could not be propagated to existing posts)'
    );
  }
};
