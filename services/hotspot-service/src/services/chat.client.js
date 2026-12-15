import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Outbound calls to chat-service (chat slice 8): every hotspot has a group
 * chat whose members are the host and everyone with a `going` seat.
 *
 * This service never tells chat *who* changed — only "this hotspot changed,
 * look again" (`hotspotChanged`). chat-service then reads the members and the
 * hotspot back through GET /internal/hotspots/{id}/chat and settles its group
 * to match. One shape for every seat path (approve, pay, promote, leave,
 * refund, expire…), and a missed call is put right by the next one.
 *
 * Fire and forget, like notification.client.js: a seat must change even
 * when chat-service is down.
 */
const post = (path, body) => {
  if (!env.chatService?.url || !env.internalApiKey) return Promise.resolve({ ok: false, reason: 'not_configured' });
  return fetch(`${env.chatService.url}${env.apiPrefix}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(env.chatService.timeoutMs),
  })
    .then((response) => {
      if (!response.ok) logger.warn(`chat-service returned ${response.status} for ${path}`);
      return { ok: response.ok };
    })
    .catch((error) => {
      logger.warn(`Could not reach chat-service (${path}):`, error.message);
      return { ok: false, reason: error.message };
    });
};

/** A seat, the hotspot's details or its status changed. `reason` is for logs only. */
export const hotspotChanged = (hotspotId, reason) => {
  if (!hotspotId) return Promise.resolve({ ok: false });
  return post('/internal/hotspot-chat/sync', { hotspotId: String(hotspotId), reason });
};

/** A host announcement: also a message from the host in the hotspot group. */
export const hostAnnounced = ({ hotspotId, hostUserId, text, host }) =>
  post('/internal/hotspot-chat/announcements', { hotspotId: String(hotspotId), hostUserId: String(hostUserId), text, host });

/**
 * A hotspot went live — make its group now, with only the host in it.
 *
 * `hotspotChanged` only makes the group once somebody holds a seat, which left
 * a host with no chat for their own hotspot until the first approval. Sent from
 * create, publish and a published duplicate.
 */
export const hotspotPublished = (hotspotId) => {
  if (!hotspotId) return Promise.resolve({ ok: false });
  return post('/internal/hotspot-chat/sync', { hotspotId: String(hotspotId), reason: 'published', create: true });
};

/**
 * The person's chat groups with member ids — the Groups tab of Invite people.
 *
 * Unlike the calls above this one is awaited, because the screen shows its
 * answer. Null when chat-service is not configured or not reachable, so the
 * caller can say the tab is unavailable rather than show an empty list.
 */
export const listUserGroups = async (userId) => {
  if (!env.chatService?.url || !env.internalApiKey || !userId) return null;
  try {
    const response = await fetch(
      `${env.chatService.url}${env.apiPrefix}/internal/users/${encodeURIComponent(String(userId))}/groups`,
      { headers: { 'x-internal-key': env.internalApiKey }, signal: AbortSignal.timeout(env.chatService.timeoutMs) }
    );
    if (!response.ok) {
      logger.warn(`chat-service returned ${response.status} for user groups`);
      return null;
    }
    const body = await response.json();
    return Array.isArray(body?.data) ? body.data : null;
  } catch (error) {
    logger.warn('Could not reach chat-service (user groups):', error.message);
    return null;
  }
};
