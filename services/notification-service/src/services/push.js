import fs from 'node:fs';
import http2 from 'node:http2';

import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { Device } from '../models/device.model.js';
import { logger } from '../utils/logger.js';

/**
 * Phone push: FCM HTTP v1 and APNs VoIP, with no SDK — a signed JWT and one
 * HTTPS request each.
 *
 * Three kinds of payload (`kind`), chosen by the caller:
 * - `call`: rings a phone. Android: a high-priority data-only FCM message the
 *   app turns into its full-screen incoming-call notification. iOS: a VoIP push
 *   (PushKit → CallKit) to the phone's apns_voip token; without one, a FCM
 *   alert so the person at least sees it.
 * - `alert`: a normal visible notification (`data.title` / `data.body`).
 * - `data`: silent data for the app.
 *
 * Tokens the provider says are dead are removed. A provider without keys is
 * skipped (`not_configured`), never an error.
 */

// --- keys ---------------------------------------------------------------------

const readMaybeFile = (file, inline) => {
  if (file) return fs.readFileSync(file, 'utf8');
  return inline || '';
};

let serviceAccount;
const fcmAccount = () => {
  if (serviceAccount !== undefined) return serviceAccount;
  try {
    let raw = readMaybeFile(env.push.fcmServiceAccountFile, env.push.fcmServiceAccountJson).trim();
    if (raw && !raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
    serviceAccount = raw ? JSON.parse(raw) : null;
  } catch (error) {
    logger.warn('FCM service account could not be read, FCM push off:', error.message);
    serviceAccount = null;
  }
  return serviceAccount;
};

let apnsKey;
const apnsSigningKey = () => {
  if (apnsKey !== undefined) return apnsKey;
  try {
    const key = readMaybeFile(env.push.apnsKeyFile, env.push.apnsKey).replace(/\\n/g, '\n').trim();
    apnsKey = key && env.push.apnsKeyId && env.push.apnsTeamId && env.push.apnsBundleId ? key : null;
  } catch (error) {
    logger.warn('APNs key could not be read, VoIP push off:', error.message);
    apnsKey = null;
  }
  return apnsKey;
};

export const pushConfigured = () => ({ fcm: Boolean(fcmAccount()), apnsVoip: Boolean(apnsSigningKey()) });

// --- FCM ----------------------------------------------------------------------

let googleToken = { value: null, expiresAt: 0 };

const fcmAccessToken = async () => {
  if (googleToken.value && googleToken.expiresAt > Date.now() + 60_000) return googleToken.value;
  const account = fcmAccount();
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    {
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    account.private_key,
    { algorithm: 'RS256' }
  );
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(env.push.timeoutMs),
  });
  if (!response.ok) throw new Error(`Google token exchange returned ${response.status}`);
  const body = await response.json();
  googleToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return googleToken.value;
};

const fcmMessage = (device, { data, kind, ttlSeconds, collapseKey }) => {
  const ttl = `${ttlSeconds}s`;
  const expiration = String(Math.floor(Date.now() / 1000) + ttlSeconds);
  const visible = kind === 'alert' || (kind === 'call' && device.platform === 'ios' && data.type === 'call.ringing');
  const title = kind === 'call' ? data.callerName ?? 'Incoming call' : data.title;
  const body = kind === 'call' ? (data.media ? `Incoming ${data.media} call` : 'Incoming call') : data.body;
  return {
    message: {
      token: device.token,
      data,
      ...(visible ? { notification: { title: title ?? '', body: body ?? '' } } : {}),
      android: { priority: kind === 'data' ? 'NORMAL' : 'HIGH', ttl, ...(collapseKey ? { collapse_key: collapseKey } : {}) },
      apns: {
        headers: {
          'apns-priority': visible ? '10' : '5',
          'apns-expiration': expiration,
          'apns-push-type': visible ? 'alert' : 'background',
          ...(collapseKey ? { 'apns-collapse-id': collapseKey.slice(0, 64) } : {}),
        },
        payload: { aps: visible ? { sound: 'default' } : { 'content-available': 1 } },
      },
    },
  };
};

/**
 * FCM asks for a retry with backoff on 429 and 5xx (honouring Retry-After), and
 * a timeout or dropped connection is worth one too. Two retries, and never a
 * wait longer than the message's own TTL — a call that stopped ringing is not
 * worth delivering late.
 */
const FCM_RETRIES = 2;
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const backoffMs = (attempt, retryAfter) => {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
};

/** `{ ok, dead }` — `dead` when FCM says the token no longer exists. */
const sendFcm = async (device, payload) => {
  const account = fcmAccount();
  const deadline = Date.now() + payload.ttlSeconds * 1000;
  for (let attempt = 0; ; attempt += 1) {
    let status = 0;
    let text = '';
    let retryAfter = null;
    try {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await fcmAccessToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify(fcmMessage(device, payload)),
        signal: AbortSignal.timeout(env.push.timeoutMs),
      });
      if (response.ok) return { ok: true };
      status = response.status;
      text = await response.text();
      retryAfter = response.headers.get('retry-after');
    } catch (error) {
      text = error.message; // timeout, network, or the Google token exchange
    }

    const wait = backoffMs(attempt, retryAfter);
    if ((status === 0 || RETRYABLE.has(status)) && attempt < FCM_RETRIES && Date.now() + wait < deadline) {
      await sleep(wait);
      continue;
    }
    const dead = status === 404 || /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT.*token/i.test(text);
    logger.warn(`FCM push failed (${status || 'network'}) for ${device.userId}:`, text.slice(0, 200));
    return { ok: false, dead };
  }
};

// --- APNs VoIP ---------------------------------------------------------------------

let appleToken = { value: null, issuedAt: 0 };

const apnsJwt = () => {
  // Apple accepts a token for an hour and refuses a new one more often than every 20 min.
  if (appleToken.value && Date.now() - appleToken.issuedAt < 45 * 60 * 1000) return appleToken.value;
  const value = jwt.sign({ iss: env.push.apnsTeamId, iat: Math.floor(Date.now() / 1000) }, apnsSigningKey(), {
    algorithm: 'ES256',
    header: { alg: 'ES256', kid: env.push.apnsKeyId },
  });
  appleToken = { value, issuedAt: Date.now() };
  return value;
};

let apnsSession = null;
const apnsClient = () => {
  if (apnsSession && !apnsSession.closed && !apnsSession.destroyed) return apnsSession;
  const host = env.push.apnsProduction ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
  apnsSession = http2.connect(host);
  apnsSession.on('error', (error) => logger.warn('APNs connection error:', error.message));
  apnsSession.unref();
  return apnsSession;
};

const sendVoip = (device, { data, ttlSeconds }) =>
  new Promise((resolve) => {
    const request = apnsClient().request({
      ':method': 'POST',
      ':path': `/3/device/${device.token}`,
      authorization: `bearer ${apnsJwt()}`,
      'apns-topic': `${env.push.apnsBundleId}.voip`,
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + ttlSeconds),
    });
    let status = 0;
    let body = '';
    request.setTimeout(env.push.timeoutMs, () => request.close(http2.constants.NGHTTP2_CANCEL));
    request.on('response', (headers) => {
      status = headers[':status'];
    });
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      if (status === 200) return resolve({ ok: true });
      logger.warn(`APNs VoIP push failed (${status}) for ${device.userId}:`, body.slice(0, 200));
      resolve({ ok: false, dead: status === 410 || /BadDeviceToken|Unregistered|DeviceTokenNotForTopic/.test(body) });
    });
    request.on('error', (error) => {
      logger.warn('APNs request error:', error.message);
      resolve({ ok: false, dead: false });
    });
    request.end(JSON.stringify({ aps: {}, ...data }));
  });

// --- fan-out -------------------------------------------------------------------

const PUSH_CONCURRENCY = 25;

/**
 * Pushes to every registered phone of these people. Returns counts; dead
 * tokens are deleted on the way.
 */
export const pushToUsers = async ({ userIds, data, kind = 'data', ttlSeconds = 60, collapseKey = null }) => {
  const devices = await Device.find({ userId: { $in: userIds.map(String) } }).lean();
  const { fcm, apnsVoip } = pushConfigured();
  const result = { devices: devices.length, sent: 0, failed: 0, removed: 0, skipped: 0 };
  const payload = { data, kind, ttlSeconds, collapseKey };

  // iOS calls ring through VoIP when the phone has a VoIP token; its FCM token is then left out.
  const voipUsers = new Set(devices.filter((d) => d.provider === 'apns_voip').map((d) => d.userId));
  const targets = devices.filter((d) => {
    if (d.provider === 'apns_voip') return kind === 'call';
    if (kind === 'call' && d.platform === 'ios' && voipUsers.has(d.userId) && apnsVoip) return false;
    return true;
  });

  const sendOne = async (device) => {
    const usable = device.provider === 'apns_voip' ? apnsVoip : fcm;
    if (!usable) {
      result.skipped += 1;
      return;
    }
    try {
      const sent = device.provider === 'apns_voip' ? await sendVoip(device, payload) : await sendFcm(device, payload);
      if (sent.ok) result.sent += 1;
      else {
        result.failed += 1;
        if (sent.dead) {
          await Device.deleteOne({ _id: device._id });
          result.removed += 1;
        }
      }
    } catch (error) {
      result.failed += 1;
      logger.warn(`Push to ${device.userId} failed:`, error.message);
    }
  };

  // A few at a time, so a push to a whole hotspot does not open hundreds of
  // requests at once.
  for (let i = 0; i < targets.length; i += PUSH_CONCURRENCY) {
    await Promise.all(targets.slice(i, i + PUSH_CONCURRENCY).map(sendOne));
  }
  return result;
};
