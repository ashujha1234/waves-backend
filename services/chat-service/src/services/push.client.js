import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Phone push (FCM, and Apple VoIP for iOS calls), through notification-service
 * `POST /internal/push`, which owns the device tokens and the provider keys.
 *
 * Slice 9 uses it to ring a phone whose app is closed. Fire and forget, like
 * notify(): a ring that could not be pushed still rings every open socket, and
 * a call must never fail because a push did.
 *
 * `data` is the whole payload (string values): the app builds its incoming-call
 * screen from it. `kind: 'call'` makes notification-service send it as a
 * high-priority data message (Android) / VoIP push (iOS) that lives `ttlSeconds`.
 */
export const pushToUsers = ({ userIds, data, kind = 'call', ttlSeconds = 30, collapseKey = null }) => {
  if (!env.notificationService.url || !env.internalApiKey || !userIds?.length) {
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }
  const strings = Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)])
  );
  return fetch(`${env.notificationService.url}${env.apiPrefix}/internal/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey },
    body: JSON.stringify({ userIds: userIds.map(String), data: strings, kind, ttlSeconds, collapseKey }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then(async (response) => {
      if (!response.ok) {
        logger.warn(`notification-service push returned ${response.status} for ${data.type}`);
        return { ok: false, reason: `status_${response.status}` };
      }
      return { ok: true, ...((await response.json()).data ?? {}) };
    })
    .catch((error) => {
      logger.warn(`Could not push ${data.type}:`, error.message);
      return { ok: false, reason: error.message };
    });
};
