import { Server } from 'socket.io';

import { env } from '../config/env.js';
import { verifyAccessToken } from '../middlewares/authenticate.js';
import { logger } from '../utils/logger.js';
import { heartbeat as callHeartbeat } from '../services/calls.js';
import { markDeliveredOnConnect } from '../services/messages.js';
import {
  broadcastPresence,
  loadPresenceAudience,
  recordPresence,
  startPresenceRefresh,
  stopPresenceRefresh,
} from './presence.js';
import { attachTyping } from './typing.js';

/**
 * The one real-time channel the app keeps open for its whole session.
 *
 * - **Where:** on this service, at `SOCKET_PATH` (/chat-socket). The gateway
 *   forwards that path, upgrades included, so the app only ever knows port 3000.
 * - **Auth:** the same access token as REST, sent as `auth: { token }` in the
 *   handshake (or an `Authorization: Bearer` header). A bad token never
 *   connects: the client gets `connect_error` with `data.code` set to
 *   AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED or ACCESS_TOKEN_INVALID — the same codes
 *   REST answers with — and should refresh and reconnect on the expired one.
 * - **Rooms:** every socket joins `user:<id>`. Server code never addresses a
 *   socket, only a user, so one person on two phones gets every event on both.
 *   Conversation-level fan-out is a loop over members (slice 2), which keeps
 *   membership in one place — the database — instead of mirrored in rooms.
 * - **After a reconnect** the app re-fetches from its last cursor. Events missed
 *   while offline are not replayed; the REST lists are the source of truth.
 *
 * One process only. A second instance of this service would need the Redis
 * adapter so `user:<id>` spans both; nothing else here changes.
 */

let io = null;

const tokenFrom = (handshake) => {
  const fromAuth = handshake.auth?.token;
  if (typeof fromAuth === 'string' && fromAuth) return fromAuth.replace(/^Bearer\s+/i, '');
  const header = handshake.headers?.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
};

const authError = (message, code) => {
  const error = new Error(message);
  error.data = { code };
  return error;
};

export const userRoom = (userId) => `user:${userId}`;

export const attachSocket = (httpServer) => {
  io = new Server(httpServer, {
    path: env.socket.path,
    cors: { origin: env.corsOrigin },
  });

  io.use((socket, next) => {
    const token = tokenFrom(socket.handshake);
    if (!token) return next(authError('Missing access token', 'AUTH_REQUIRED'));

    try {
      socket.data.user = verifyAccessToken(token);
      socket.data.accessToken = token;
      return next();
    } catch (error) {
      const expired = error.name === 'TokenExpiredError';
      return next(
        authError(expired ? 'Access token expired' : 'Invalid token', expired ? 'ACCESS_TOKEN_EXPIRED' : 'ACCESS_TOKEN_INVALID')
      );
    }
  });

  io.on('connection', async (socket) => {
    const { id: userId } = socket.data.user;
    socket.join(userRoom(userId));

    // Tells the app the session is live and who the server thinks it is, so a
    // token mix-up shows up at once instead of as missing messages later.
    socket.emit('connected', { userId, socketId: socket.id, serverTime: new Date().toISOString() });

    socket.on('disconnect', async (reason) => {
      const closedAt = new Date();
      if (!env.nodeEnv.startsWith('prod')) logger.info(`socket ${socket.id} (${userId}) closed: ${reason}`);
      // Offline only when the last of this person's sockets has gone.
      if (await isConnected(userId)) return;
      await Promise.all([
        recordPresence([userId], false, closedAt),
        broadcastPresence({ io, userRoom, userId, connectionIds: socket.data.connectionIds, isOnline: false }),
      ]);
    });

    attachTyping(socket, { io, userRoom, emitError });

    // Slice 9: "still on the call" — the same as POST /calls/{id}/heartbeat.
    // The ack (if the app passes one) gets { status, myState, endReason }.
    socket.on('call.heartbeat', async (payload, ack) => {
      try {
        const state = await callHeartbeat({ callId: payload?.callId, viewerId: userId });
        if (typeof ack === 'function') ack(state);
      } catch (error) {
        emitError(socket, error.code ?? 'CALL_NOT_FOUND', error.message);
      }
    });

    // The phone is online: whatever was waiting for it is delivered now.
    markDeliveredOnConnect(userId).catch((error) => logger.warn('Delivered-on-connect failed:', error.message));
    // And online for every `isOnline` user-service hands out — no app heartbeat.
    recordPresence([userId], true);

    await loadPresenceAudience(socket);
    // Online only on the first socket: a second phone opening changes nothing.
    const sockets = await io.in(userRoom(userId)).fetchSockets();
    if (sockets.length === 1 && socket.connected) {
      await broadcastPresence({ io, userRoom, userId, connectionIds: socket.data.connectionIds, isOnline: true });
    }
  });

  startPresenceRefresh(io);

  logger.info(`Socket ready at path ${env.socket.path}`);
  return io;
};

/**
 * Sends one event to every open socket a user has. A no-op before the socket
 * is attached, so REST handlers can call it unconditionally.
 */
export const emitToUser = (userId, event, payload) => {
  if (!io || !userId) return;
  io.to(userRoom(String(userId))).emit(event, payload);
};

export const emitToUsers = (userIds, event, payload) => {
  if (!io) return;
  const rooms = [...new Set(userIds.map(String))].map(userRoom);
  if (rooms.length) io.to(rooms).emit(event, payload);
};

/**
 * A recoverable problem with something the client sent over the socket (a
 * typing event for a chat it is not in, say). Same `{ code, message }` shape
 * as a REST error body.
 */
export const emitError = (socket, code, message) => socket.emit('error', { code, message });

/** Whether a user has any socket open right now. */
export const isConnected = async (userId) => {
  if (!io) return false;
  const sockets = await io.in(userRoom(String(userId))).fetchSockets();
  return sockets.length > 0;
};

export const closeSocket = () =>
  new Promise((resolve) => {
    stopPresenceRefresh();
    if (!io) return resolve();
    return io.close(() => resolve());
  });
