import mongoose from 'mongoose';

import { Member } from '../models/member.model.js';
import { getRelationship } from '../services/userService.client.js';

/**
 * `typing.start` / `typing.stop` — the app sends them, the server relays them
 * to the other members of that conversation. The same event drives the
 * "typing…" under the thread header and on the inbox row.
 *
 * Nothing is stored. The app sends `typing.stop` when the field empties or a
 * message goes; if the socket drops mid-word, the server sends the stop for it.
 *
 * Not relayed into an unaccepted request or across a block: typing dots are
 * presence, and a request is not yet a chat.
 */
const CACHE_MS = 30_000;
const audiences = new Map();

const othersFor = async (conversationId, userId) => {
  if (!mongoose.isValidObjectId(conversationId)) return null;
  const key = `${conversationId}:${userId}`;
  const hit = audiences.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.others;

  const members = await Member.find({ conversationId, leftAt: null }).select('userId kind requestState').lean();
  let others = null;
  if (members.some((m) => m.userId === String(userId))) {
    const rest = members.filter((m) => m.userId !== String(userId));
    const direct = members[0]?.kind === 'direct';
    if (direct && (members.some((m) => m.requestState !== 'accepted') || rest.length !== 1)) others = [];
    else if (direct && (await getRelationship(userId, rest[0].userId)).blocked) others = [];
    else others = rest.map((m) => m.userId);
  }
  audiences.set(key, { others, expiresAt: Date.now() + CACHE_MS });
  return others;
};

export const attachTyping = (socket, { io, userRoom, emitError }) => {
  const { id: userId } = socket.data.user;
  // Conversations this socket is typing in, so a drop can send the stops.
  const typingIn = new Map();

  const relay = (event) => async (payload = {}) => {
    const conversationId = String(payload.conversationId ?? '');
    const topicId = payload.topicId ? String(payload.topicId) : null;
    const others = await othersFor(conversationId, userId).catch(() => null);
    if (others === null) return emitError(socket, 'CONVERSATION_NOT_FOUND', `Not a member of ${conversationId}`);
    if (event === 'typing.start') typingIn.set(conversationId, topicId);
    else typingIn.delete(conversationId);
    if (others.length) io.to(others.map(userRoom)).emit(event, { conversationId, topicId, userId: String(userId) });
  };

  socket.on('typing.start', relay('typing.start'));
  socket.on('typing.stop', relay('typing.stop'));

  socket.on('disconnect', async () => {
    for (const [conversationId, topicId] of typingIn) {
      const others = await othersFor(conversationId, userId).catch(() => []);
      if (others?.length) io.to(others.map(userRoom)).emit('typing.stop', { conversationId, topicId, userId: String(userId) });
    }
  });
};
