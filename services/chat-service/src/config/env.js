import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 4006),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_chat',
    // Chat is the busiest service: one send is ~10 queries, and a group burst
    // queued behind a pool of 10 took seconds (14 Oct real-time test).
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 50),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    // Verify only. auth-service signs; this service never does.
    accessSecret: process.env.JWT_ACCESS_SECRET,
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  // Profiles, connections, blocks and privacy settings belong to user-service.
  // This service reads them over HTTP and never opens waves_user.
  userService: {
    url: process.env.USER_SERVICE_URL || 'http://127.0.0.1:4002',
    timeoutMs: toInt(process.env.USER_SERVICE_TIMEOUT_MS, 5000),
    // Short: a block or a privacy change has to take effect within seconds.
    lookupCacheSeconds: toInt(process.env.USER_LOOKUP_CACHE_SECONDS, 30),
  },
  // notification-service. Fire-and-forget: a failed push must never fail the
  // message that caused it — see services/notification.client.js.
  notificationService: {
    url: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
    timeoutMs: toInt(process.env.NOTIFICATION_SERVICE_TIMEOUT_MS, 3000),
  },
  // Shared secret for service-to-service calls, in both directions.
  internalApiKey: process.env.INTERNAL_API_KEY,
  socket: {
    // Its own path rather than socket.io's default /socket.io, so the gateway
    // can route it by prefix like every other service's paths.
    path: process.env.SOCKET_PATH || '/chat-socket',
    // How often everyone with an open socket is re-stamped online in
    // user-service. Must stay well under its 5 min ONLINE_WINDOW_MS.
    presenceRefreshSeconds: toInt(process.env.PRESENCE_REFRESH_SECONDS, 120),
  },
  storage: {
    root: process.env.UPLOAD_ROOT || 'uploads',
    // local (default) or azure. See src/utils/blobStore.js.
    driver: (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase(),
    azure: {
      connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
      publicContainer: process.env.AZURE_PUBLIC_CONTAINER || 'chat-media',
      privateContainer: process.env.AZURE_PRIVATE_CONTAINER || '',
      // Optional CDN or custom domain in front of the public container.
      publicUrl: process.env.AZURE_PUBLIC_URL || '',
    },
    publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://localhost:3000',
  },
  chat: {
    pageSize: toInt(process.env.CHAT_PAGE_SIZE, 20),
    maxPageSize: toInt(process.env.CHAT_MAX_PAGE_SIZE, 50),
    // The app caps a message at 5 photos (chat_message_model.dart:146).
    maxPhotos: toInt(process.env.CHAT_MAX_PHOTOS, 5),
    maxImageBytes: toInt(process.env.CHAT_IMAGE_MAX_BYTES, 10 * 1024 * 1024),
    maxVideoBytes: toInt(process.env.CHAT_VIDEO_MAX_BYTES, 50 * 1024 * 1024),
    maxDocBytes: toInt(process.env.CHAT_DOC_MAX_BYTES, 25 * 1024 * 1024),
    maxVoiceBytes: toInt(process.env.CHAT_VOICE_MAX_BYTES, 10 * 1024 * 1024),
    // Slice 6b: an upload no message claims is removed after this long.
    unclaimedUploadHours: toInt(process.env.CHAT_UNCLAIMED_UPLOAD_HOURS, 24),
    // Slice 7: how often the worker looks for scheduled messages that are due.
    schedulerTickMs: toInt(process.env.CHAT_SCHEDULER_TICK_MS, 10_000),
    // Slice 7: broadcast limits (plan: 100 recipients, 10 an hour, 500 characters).
    broadcastMaxRecipients: toInt(process.env.CHAT_BROADCAST_MAX_RECIPIENTS, 100),
    broadcastPerHour: toInt(process.env.CHAT_BROADCAST_PER_HOUR, 10),
    // #65: how long after sending the sender may edit a message (product: 15 min, 10 Dec).
    editWindowMinutes: toInt(process.env.CHAT_EDIT_WINDOW_MINUTES, 15),
    // Slice 8: group invite links, and the app's deep link. Slice 10: the
    // default is the gateway's own /g page (PUBLIC_BASE_URL), so every share
    // link lives on one host that serves it; CHAT_INVITE_LINK_BASE still wins.
    inviteLinkBase:
      process.env.CHAT_INVITE_LINK_BASE || `${(process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')}/g/`,
    deepLinkScheme: process.env.DEEP_LINK_SCHEME || 'chum',
  },
  // Slice 6b: video frames and durations. Optional — see utils/media.js.
  media: {
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  },
  // Slice 6b: titles for Shared Media → Links.
  links: {
    fetchTitles: process.env.CHAT_LINK_TITLES !== 'false',
    timeoutMs: toInt(process.env.CHAT_LINK_TIMEOUT_MS, 4000),
  },
  // Slice 8: hotspot groups read the hotspot and its members from here.
  hotspotService: {
    url: process.env.HOTSPOT_SERVICE_URL || 'http://127.0.0.1:4003',
    timeoutMs: toInt(process.env.HOTSPOT_SERVICE_TIMEOUT_MS, 5000),
  },
  feedService: {
    url: process.env.FEED_SERVICE_URL || 'http://127.0.0.1:4004',
    timeoutMs: toInt(process.env.FEED_SERVICE_TIMEOUT_MS, 5000),
  },
  // Slice 9: voice and video calls over Agora (22 Oct decision #22). This
  // service only signals and hands out tokens; audio and video go phone to
  // Agora. The certificate never leaves the server.
  calls: {
    agoraAppId: process.env.AGORA_APP_ID || '',
    agoraAppCertificate: process.env.AGORA_APP_CERTIFICATE || '',
    // How long a token lets someone stay in the channel; the app renews it
    // with POST /calls/{id}/token when Agora says it is about to expire.
    tokenTtlSeconds: toInt(process.env.CALL_TOKEN_TTL_SECONDS, 2 * 3600),
    // The app rings for 30 s (incoming_call_screen.dart:35).
    ringSeconds: toInt(process.env.CALL_RING_SECONDS, 30),
    // 13 Oct decision #6: everyone rings, the first 8 in (you included).
    maxParticipants: toInt(process.env.CALL_MAX_PARTICIPANTS, 8),
    // Backstop for ring timeouts and reminders after a restart; live calls
    // also get an exact timer.
    sweepMs: toInt(process.env.CALL_SWEEP_MS, 5000),
    // While in a call the app sends a heartbeat this often; someone silent
    // for CALL_STALE_SECONDS is taken out (crash, dead network).
    heartbeatSeconds: toInt(process.env.CALL_HEARTBEAT_SECONDS, 20),
    staleSeconds: toInt(process.env.CALL_STALE_SECONDS, 60),
    // "Remind me" on the incoming screen: 1 hour (incoming_call_screen.dart:113).
    remindMinutes: toInt(process.env.CALL_REMIND_MINUTES, 60),
  },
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
        '(must match user-service and notification-service; without it privacy, ' +
        'block checks and message push all fail)'
    );
  }
};
