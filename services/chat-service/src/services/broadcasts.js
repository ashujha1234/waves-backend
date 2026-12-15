import { env } from '../config/env.js';
import { Broadcast } from '../models/broadcast.model.js';
import { ApiError } from '../utils/ApiError.js';
import { openDirect } from './directChat.js';
import { sendMessage } from './messages.js';
import { getConnectionIds } from './userService.client.js';

/**
 * Slice 7: broadcast — the same text to many people, each as an ordinary 1:1
 * message (13 Oct decision #9), opening the chat where there is none.
 * Recipients are your accepted connections only; anyone who cannot get it
 * (not connected, blocked, "nobody" in who-can-message-me, …) is skipped and
 * listed with the code a normal send to them would get. Recipients never see
 * that it was a broadcast.
 *
 * Limits: 100 recipients, 500 characters (new_broadcast_screen.dart:49), 10
 * broadcasts an hour per person.
 */

export const BROADCAST_TEXT_MAX = 500;
const CONCURRENCY = 5;

const toView = (b) => ({
  id: String(b._id),
  text: b.text,
  sent: b.sent,
  skipped: b.skipped,
  results: b.results.map((r) => ({ userId: r.userId, conversationId: r.conversationId, status: r.status, code: r.code, messageId: r.messageId })),
  createdAt: b.createdAt,
});

export const sendBroadcast = async ({ viewerId, token, body }) => {
  if (body.clientBroadcastId) {
    const existing = await Broadcast.findOne({ senderId: String(viewerId), clientBroadcastId: body.clientBroadcastId }).lean();
    if (existing) return { view: toView(existing), created: false };
  }

  const since = new Date(Date.now() - 3600 * 1000);
  const recent = await Broadcast.find({ senderId: String(viewerId), createdAt: { $gte: since } }).sort({ createdAt: 1 }).select('createdAt').lean();
  if (recent.length >= env.chat.broadcastPerHour) {
    const retryAfterSeconds = Math.max(1, Math.ceil((new Date(recent[0].createdAt).getTime() + 3600 * 1000 - Date.now()) / 1000));
    throw new ApiError(
      429,
      `You can send up to ${env.chat.broadcastPerHour} broadcasts an hour`,
      { max: env.chat.broadcastPerHour, retryAfterSeconds },
      'BROADCAST_LIMIT'
    );
  }

  const recipients = [...new Set(body.recipientIds.map(String))];
  const connections = new Set(await getConnectionIds(token));
  // Saved first so a retry during the sends finds it and does not send twice.
  const doc = await Broadcast.create({ senderId: String(viewerId), text: body.text, recipientIds: recipients, results: [], clientBroadcastId: body.clientBroadcastId });
  // Several sent at the same moment all pass the hourly count: past the limit, this one goes back.
  const hour = (await Broadcast.find({ senderId: String(viewerId), createdAt: { $gte: since } }).sort({ createdAt: 1, _id: 1 }).select('_id').lean()).map((b) => String(b._id));
  if (hour.indexOf(String(doc._id)) >= env.chat.broadcastPerHour) {
    await Broadcast.deleteOne({ _id: doc._id });
    throw new ApiError(429, `You can send up to ${env.chat.broadcastPerHour} broadcasts an hour`, { max: env.chat.broadcastPerHour, retryAfterSeconds: 60 }, 'BROADCAST_LIMIT');
  }

  const one = async (userId) => {
    if (userId === String(viewerId)) return { userId, conversationId: null, status: 'skipped', code: 'CANNOT_MESSAGE_SELF' };
    if (!connections.has(userId)) return { userId, conversationId: null, status: 'skipped', code: 'NOT_CONNECTED' };
    let conversationId = null;
    try {
      const { member } = await openDirect({ viewerId, otherId: userId, token });
      conversationId = String(member.conversationId);
      const { view } = await sendMessage({
        conversationId,
        viewerId,
        token,
        body: { text: body.text, clientMessageId: `bc:${doc._id}:${userId}` },
      });
      return { userId, conversationId, status: 'sent', code: null, messageId: view.id };
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode >= 500) throw error;
      return { userId, conversationId, status: 'skipped', code: error.code ?? 'REFUSED' };
    }
  };

  const results = [];
  for (let i = 0; i < recipients.length; i += CONCURRENCY) {
    results.push(...(await Promise.all(recipients.slice(i, i + CONCURRENCY).map(one))));
  }
  const sent = results.filter((r) => r.status === 'sent').length;
  const saved = await Broadcast.findOneAndUpdate({ _id: doc._id }, { $set: { results, sent, skipped: results.length - sent } }, { new: true }).lean();
  return { view: toView(saved), created: true };
};

/** Your recent broadcasts, newest first (who each reached). */
export const listBroadcasts = async ({ viewerId, limit }) =>
  (await Broadcast.find({ senderId: String(viewerId) }).sort({ createdAt: -1 }).limit(limit).lean()).map(toView);
