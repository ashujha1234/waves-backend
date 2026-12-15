import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Message push, through notification-service.
 *
 * **Fire and forget, on purpose.** A message that was saved must not report
 * failure because its notification could not be written — the push is a side
 * effect, not part of the send. If notification-service is down, chat keeps
 * working and the only loss is a quiet bell.
 *
 * The three chat types and their toggles already live in notification-service
 * (config/notificationCatalog.js): `chat_new_message` → New messages,
 * `chat_group_activity` → Group activity, `chat_message_request` → Message
 * requests. That service drops a type its owner switched off, so this one does
 * not ask. What it *does* own is the per-conversation mute: a muted chat is
 * skipped by the caller before `notify` is reached.
 *
 * `groupKey` collapses a burst from one conversation into one bell row instead
 * of fifty.
 */
export const CHAT_NOTIFICATION_TYPES = Object.freeze({
  newMessage: 'chat_new_message',
  groupActivity: 'chat_group_activity',
  messageRequest: 'chat_message_request',
  // Slice 9: a bell row for a call nobody picked up, and for "Remind me".
  missedCall: 'chat_missed_call',
  callReminder: 'chat_call_reminder',
  // 24 Nov 2026: group invites, join requests and their outcome, each with its
  // own deep link and toggle (they used to ride on groupActivity, off by default).
  groupInvite: 'chat_group_invite',
  groupJoinRequest: 'chat_group_join_request',
  groupRequestDecided: 'chat_group_request_decided',
});

export const notify = ({ userId, type, actor, subject, deepLink, groupKey, meta }) => {
  if (!env.notificationService.url || !env.internalApiKey) {
    return Promise.resolve({ ok: false, reason: 'not_configured' });
  }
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

/**
 * One push per recipient of a message. `preview` is cut to the 160 characters
 * notification-service accepts; a photo or voice note sends its label instead
 * of text ("📷 Photo"), decided by the caller.
 */
export const notifyMessage = ({ recipientIds, type, sender, conversationId, preview }) =>
  Promise.all(
    recipientIds.map((userId) =>
      notify({
        userId,
        type,
        actor: sender,
        subject: { kind: 'conversation', id: String(conversationId), preview: String(preview ?? '').slice(0, 160) },
        deepLink: `/chat/${conversationId}`,
        groupKey: `${type}:${conversationId}`,
      })
    )
  );

/**
 * Takes back a bell row whose event was undone (24 Nov 2026: an admin cancelled
 * a group invite). Matches recipient + type + subject id (the conversation).
 * Fire and forget, like notify().
 */
export const retractNotification = ({ userId, type, subjectId }) => {
  if (!env.notificationService.url || !env.internalApiKey) {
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
 * Marks a bell row whose event was settled (24 Nov 2026): meta.state becomes
 * accepted (invite) or approved / declined (join request), so the app shows the
 * outcome instead of Accept / Decline buttons. Fire and forget.
 */
export const resolveNotification = ({ userId, type, subjectId, state }) => {
  if (!env.notificationService.url || !env.internalApiKey) {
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
