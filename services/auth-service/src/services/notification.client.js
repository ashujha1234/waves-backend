import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Sends security alerts to notification-service.
 *
 * Fire and forget, the same contract as user-service's client: a password that
 * changed must not report failure because the bell could not be written. The
 * types sent from here (`security.*`) are in notification-service's critical
 * set, so "Pause all notifications" never silences them — the Settings screen
 * promises "You'll always get critical security alerts, even when notifications
 * are paused".
 *
 * Carries INTERNAL_API_KEY, not a user token: the service is reporting an event
 * it just recorded.
 */
export const notify = ({ userId, type, preview, deepLink }) => {
  if (!env.notificationService?.url || !env.internalApiKey) {
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }

  return fetch(`${env.notificationService.url}${env.apiPrefix}/internal/notifications`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-key': env.internalApiKey,
    },
    body: JSON.stringify({
      userId: String(userId),
      type,
      subject: preview ? { preview } : null,
      deepLink: deepLink ?? null,
    }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then((response) => {
      if (!response.ok) {
        logger.warn(`notification-service returned ${response.status} for ${type}`);
        return { ok: false, reason: `status_${response.status}` };
      }
      return { ok: true };
    })
    .catch((error) => {
      logger.warn(`Could not send ${type} notification:`, error.message);
      return { ok: false, reason: error.message };
    });
};
