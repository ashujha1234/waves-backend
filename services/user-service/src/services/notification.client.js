import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { callInternal } from './internalHttp.js';

/**
 * Sends notifications to notification-service.
 *
 * **Fire and forget, on purpose.** Nothing here is awaited by the operation that
 * triggered it, and every failure is swallowed after a log line. A like that
 * succeeded must not report failure because a notification could not be written —
 * the notification is a side effect, not part of the transaction.
 *
 * That decision is what keeps this service's availability independent: if
 * notification-service is down, likes and joins and comments all keep working and
 * the only loss is a bell that stays quiet.
 *
 * Carries the shared INTERNAL_API_KEY rather than a user token, because the
 * caller is a service acting on an event it just recorded, not a user asking for
 * something. A user token would also be wrong: the notification is written *for*
 * a different account than the one that acted.
 */
export const notify = ({ userId, type, actor, subject, deepLink, groupKey, meta }) => {
  if (!env.notificationService?.url || !env.internalApiKey) {
    // Not configured is a normal state in a dev environment running one service.
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }

  // Nothing to do if there is nobody to tell, or if the actor is the recipient —
  // notification-service checks that too, but skipping the round trip is free.
  if (!userId) return Promise.resolve({ ok: false, reason: 'no_recipient' });
  if (actor?.userId && String(actor.userId) === String(userId)) {
    return Promise.resolve({ ok: false, reason: 'self' });
  }

  return fetch(`${env.notificationService.url}${env.apiPrefix}/internal/notifications`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-key': env.internalApiKey,
    },
    body: JSON.stringify({ userId, type, actor, subject, deepLink, groupKey, meta }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then(async (response) => {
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

/**
 * Takes back a notification whose event was undone — the "wants to connect" row
 * after the request is withdrawn or declined. Fire and forget, like `notify`.
 */
export const retractNotification = ({ userId, type, subjectId }) => {
  if (!env.notificationService?.url || !env.internalApiKey) {
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }

  return fetch(`${env.notificationService.url}${env.apiPrefix}/internal/notifications/retract`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-key': env.internalApiKey,
    },
    body: JSON.stringify({ userId, type, subjectId }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then((response) => {
      if (!response.ok) logger.warn(`notification-service returned ${response.status} retracting ${type}`);
      return { ok: response.ok };
    })
    .catch((error) => {
      logger.warn(`Could not retract ${type} notification:`, error.message);
      return { ok: false, reason: error.message };
    });
};

/**
 * Marks a notification whose event was settled — the "wants to connect" row
 * after the request is accepted — so the app stops offering Accept on it. The
 * row stays as history. Fire and forget, like `notify`.
 */
export const resolveNotification = ({ userId, type, subjectId, state }) => {
  if (!env.notificationService?.url || !env.internalApiKey) {
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }

  return fetch(`${env.notificationService.url}${env.apiPrefix}/internal/notifications/resolve`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-internal-key': env.internalApiKey,
    },
    body: JSON.stringify({ userId, type, subjectId, state }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then((response) => {
      if (!response.ok) logger.warn(`notification-service returned ${response.status} resolving ${type}`);
      return { ok: response.ok };
    })
    .catch((error) => {
      logger.warn(`Could not resolve ${type} notification:`, error.message);
      return { ok: false, reason: error.message };
    });
};

/**
 * Removes every notification for a deleted account.
 *
 * Unlike `notify`, this one is worth awaiting — it is part of tidying up after a
 * deletion rather than a side effect of an ordinary action.
 */
export const purgeNotifications = async (userId) => {
  if (!env.notificationService?.url || !env.internalApiKey) return { ok: false };

  try {
    const response = await fetch(
      `${env.notificationService.url}${env.apiPrefix}/internal/users/${userId}/notifications`,
      {
        method: 'DELETE',
        headers: { 'x-internal-key': env.internalApiKey },
        signal: AbortSignal.timeout(env.notificationService.timeoutMs),
      }
    );
    return { ok: response.ok };
  } catch (error) {
    logger.warn('Could not purge notifications:', error.message);
    return { ok: false };
  }
};

/**
 * Delete account, step 3. The same call as `purgeNotifications`, through the
 * shared internal client so the deletion log gets a status and a reason rather
 * than a bare boolean. `purgeNotifications` stays for anything already using it.
 */
export const deleteUserNotifications = (userId) =>
  callInternal({
    service: 'notification-service',
    baseUrl: env.notificationService?.url,
    method: 'DELETE',
    path: `/internal/users/${encodeURIComponent(userId)}/notifications`,
    timeoutMs: env.accountDeletion.timeoutMs,
  });
