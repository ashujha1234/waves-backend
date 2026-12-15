import { env } from '../config/env.js';
import { getConnectionIds, getPrivacy, setPresence } from '../services/userService.client.js';
import { logger } from '../utils/logger.js';

/**
 * `presence.update` — the live half of the green dot.
 *
 * The dot a row opens with comes from user-service (`peer.isOnline`, from
 * `presence.lastSeenAt`). This service keeps that stamp fresh itself, so an
 * open socket is all the app needs to show as online — no heartbeat call:
 * - a socket opening stamps the person online;
 * - every `presenceRefreshSeconds` everyone with a socket is stamped again,
 *   well inside user-service's 5 min window;
 * - the last socket closing clears the stamp, so the next list read says
 *   offline at once instead of up to 5 min later.
 *
 * This event moves the dot while a screen is open: a person's first socket
 * opening sends `isOnline: true`, their last one closing sends `false`.
 *
 * Same rules as the dot itself (13 Oct):
 * - only to the person's accepted connections, never to anyone else;
 * - nothing at all while their "Show online status" is off.
 *
 * The connection list is read once, when the socket opens, with that socket's
 * own token, and kept on the socket — by the time it closes the token may have
 * expired. A connection made mid-session sees the dot on its next list read.
 */

export const loadPresenceAudience = async (socket) => {
  try {
    socket.data.connectionIds = await getConnectionIds(socket.data.accessToken);
  } catch (error) {
    logger.warn(`Connections lookup for ${socket.data.user.id} failed, presence not sent:`, error.message);
    socket.data.connectionIds = [];
  }
};

export const broadcastPresence = async ({ io, userRoom, userId, connectionIds, isOnline }) => {
  if (!connectionIds?.length) return;

  try {
    const privacy = await getPrivacy(userId);
    if (privacy.shareStatus === false) return;
  } catch (error) {
    // Unknown setting: do not reveal anything.
    logger.warn(`Privacy lookup for ${userId} failed, presence not sent:`, error.message);
    return;
  }

  io.to(connectionIds.map(userRoom)).emit('presence.update', {
    userId: String(userId),
    isOnline,
    at: new Date().toISOString(),
  });
};

/**
 * Writes the stamp behind `isOnline` in user-service. Never throws: a missed
 * write only means the dot is wrong until the next refresh, which is no reason
 * to fail a socket.
 */
export const recordPresence = async (userIds, online, at = new Date()) => {
  if (!userIds.length) return;
  try {
    await setPresence(userIds, online, at);
  } catch (error) {
    logger.warn(`Presence write (${online ? 'online' : 'offline'}) for ${userIds.length} user(s) failed:`, error.message);
  }
};

let refreshTimer = null;

/** Re-stamps everyone with an open socket, 1000 ids per call. */
export const startPresenceRefresh = (io) => {
  stopPresenceRefresh();
  refreshTimer = setInterval(async () => {
    const userIds = [...io.of('/').adapter.rooms.keys()]
      .filter((room) => room.startsWith('user:'))
      .map((room) => room.slice('user:'.length));
    for (let i = 0; i < userIds.length; i += 1000) await recordPresence(userIds.slice(i, i + 1000), true);
  }, env.socket.presenceRefreshSeconds * 1000);
  refreshTimer.unref();
};

export const stopPresenceRefresh = () => {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
};
