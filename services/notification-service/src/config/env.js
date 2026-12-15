import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

// The notification-service folder. A relative key path in .env
// ("./secrets/fcm.json") is read from here, not from wherever the process
// happened to be started, so the same .env works on every machine.
const serviceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fromServiceRoot = (file) => (file ? path.resolve(serviceRoot, file) : '');

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 4005),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_notification',
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 10),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    // Verify only. auth-service signs; this service never does.
    accessSecret: process.env.JWT_ACCESS_SECRET,
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  /**
   * Shared secret for the ingest endpoint.
   *
   * Every notification is written by another service, never by a client — a user
   * must not be able to fabricate a notification for someone else. So ingest is
   * guarded by this key rather than a bearer token, and the route is deliberately
   * not exposed through the public gateway.
   */
  internalApiKey: process.env.INTERNAL_API_KEY,
  notification: {
    // Notifications are not an archive. Old ones expire so the collection stays
    // proportional to recent activity rather than to all history.
    ttlDays: toInt(process.env.NOTIFICATION_TTL_DAYS, 60),
    pageSize: toInt(process.env.NOTIFICATION_PAGE_SIZE, 20),
    maxPageSize: toInt(process.env.NOTIFICATION_MAX_PAGE_SIZE, 50),
    // How many names to keep for "Rahul, Priya and 3 others".
    maxGroupActors: toInt(process.env.NOTIFICATION_MAX_GROUP_ACTORS, 3),
    // Above this the badge shows "99+" rather than a real number, which is also
    // the point past which counting exactly stops being worth the query.
    badgeCap: toInt(process.env.NOTIFICATION_BADGE_CAP, 99),
  },
  /**
   * Phone push (chat slice 9: ringing a phone whose app is closed). Both
   * providers are optional: without their keys a push is skipped and logged,
   * and everything else keeps working.
   *
   * - FCM (Android, and iOS alerts): a Firebase service account, as a file
   *   path or as the JSON itself (raw or base64).
   * - APNs VoIP (iOS incoming-call screen through CallKit): an Apple .p8 key,
   *   as a file path or its text, with its key id, the team id and the app's
   *   bundle id. VoIP pushes go to "<bundle id>.voip".
   */
  push: {
    fcmServiceAccountFile: fromServiceRoot(process.env.FCM_SERVICE_ACCOUNT_FILE),
    fcmServiceAccountJson: process.env.FCM_SERVICE_ACCOUNT_JSON || '',
    apnsKeyFile: fromServiceRoot(process.env.APNS_KEY_FILE),
    apnsKey: process.env.APNS_KEY || '',
    apnsKeyId: process.env.APNS_KEY_ID || '',
    apnsTeamId: process.env.APNS_TEAM_ID || '',
    apnsBundleId: process.env.APNS_BUNDLE_ID || '',
    apnsProduction: process.env.APNS_PRODUCTION === 'true',
    timeoutMs: toInt(process.env.PUSH_TIMEOUT_MS, 5000),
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
        '(must match the other services; without it nothing could write a notification)'
    );
  }
};
