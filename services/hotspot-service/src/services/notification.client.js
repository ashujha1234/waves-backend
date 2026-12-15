import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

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
/**
 * notification-service caps `subject.preview` at 160 characters and answers 400
 * to anything longer. The cancel notification sends the host's whole apology as
 * its preview, so every `hotspot_cancelled` was being dropped — guests were never
 * told their hotspot was off. Shortened here, on a word boundary, for every type.
 */
const PREVIEW_MAX = 160;
const clampPreview = (subject) => {
  const preview = subject?.preview;
  if (typeof preview !== 'string' || preview.length <= PREVIEW_MAX) return subject;
  const cut = preview.slice(0, PREVIEW_MAX - 1);
  const atWord = cut.lastIndexOf(' ') > PREVIEW_MAX * 0.6 ? cut.slice(0, cut.lastIndexOf(' ')) : cut;
  return { ...subject, preview: `${atWord.trimEnd()}…` };
};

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
    body: JSON.stringify({ userId, type, actor, subject: clampPreview(subject), deepLink, groupKey, meta }),
    signal: AbortSignal.timeout(env.notificationService.timeoutMs),
  })
    .then(async (response) => {
      if (!response.ok) {
        /**
         * A 400 here is never the network having a bad day — notification-service
         * refused the body: an unknown `type`, or a field it rejects (a preview
         * over 160 characters was the cause for `hotspot_cancelled`). Its own
         * message says which, so it is logged rather than guessed at.
         */
        const level = response.status === 400 ? 'error' : 'warn';
        const reason = response.status === 400 ? (await response.json().catch(() => ({})))?.message : null;
        logger[level](
          response.status === 400
            ? `notification-service rejected a "${type}" notification (${reason ?? 'no reason given'}) — every one like it is being dropped`
            : `notification-service returned ${response.status} for ${type}`
        );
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
