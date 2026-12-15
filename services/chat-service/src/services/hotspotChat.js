import { env } from '../config/env.js';
import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { GENERAL_TOPIC_NAME, MAX_PINS_PER_TOPIC, Topic } from '../models/topic.model.js';
import { emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { HOTSPOT_GRACE_MS, isReadOnly } from '../utils/readOnly.js';
import { conversationUpdated } from './events.js';
import { hotspotView } from './hotspotView.js';
import { toRows } from './inbox.js';
import { sendMessage, toMessageView } from './messages.js';
import { getProfiles } from './userService.client.js';

/**
 * Slice 8b: the group chat behind each hotspot.
 *
 * Members are the host (role `host`) and everyone with a `going` seat (14 Oct
 * decision #18). hotspot-service owns that truth; whenever something changes
 * there it says "look again" (POST /internal/hotspot-chat/sync) and this file
 * reads the hotspot and its members back (GET /internal/hotspots/{id}/chat)
 * and settles the group to match — add who is new, remove who left, follow
 * the name / time / place, pin a "Meet here" line, go read-only on cancel.
 * A missed call is corrected by the next one, and opening the chat (the
 * host's entry point) settles it too.
 *
 * The group is made the first time it has someone in it, or the host opens
 * it. New members see the history (the host's earlier instructions matter at
 * an event). Once read-only (cancelled, removed by the host, or 24 h after
 * the end — decision #19) members are no longer removed: refunds after a
 * cancel must not empty the chat people look back at.
 */

const hotspotNotFound = () => new ApiError(404, 'Hotspot not found', undefined, 'HOTSPOT_NOT_FOUND');

/** hotspot-service's view of one hotspot, or null when it does not exist. */
export const fetchHotspotChat = async (hotspotId) => {
  if (!/^[a-f\d]{24}$/i.test(String(hotspotId))) return null;
  let response;
  try {
    response = await fetch(`${env.hotspotService.url}${env.apiPrefix}/internal/hotspots/${hotspotId}/chat`, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(env.hotspotService.timeoutMs),
    });
  } catch (error) {
    throw new ApiError(502, `hotspot-service unreachable: ${error.message}`, undefined, 'UPSTREAM_UNAVAILABLE');
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new ApiError(502, `hotspot-service returned ${response.status}`, undefined, 'UPSTREAM_UNAVAILABLE');
  return (await response.json()).data;
};

const systemLine = async (conversationId, topicId, type, data, memberIds) => {
  const message = (
    await Message.create({ conversationId, topicId, senderId: null, kind: 'system', text: '', system: { type, data } })
  ).toObject();
  emitToUsers(memberIds, 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null) });
  return message;
};

/** Pins the new "Meet here" line first in General, in place of the old one. */
const pinInfo = async (conversation, general, info, memberIds) => {
  const pins = [...(general.pins ?? [])];
  const old = conversation.hotspot?.infoMessageId ? String(conversation.hotspot.infoMessageId) : null;
  const entry = { messageId: info._id, pinnedBy: conversation.hotspot?.hostUserId ?? 'system', pinnedAt: new Date() };
  const at = old ? pins.findIndex((p) => String(p.messageId) === old) : -1;
  const removed = [];
  if (at >= 0) removed.push(...pins.splice(at, 1, entry));
  else {
    pins.unshift(entry);
    if (pins.length > MAX_PINS_PER_TOPIC) removed.push(...pins.splice(MAX_PINS_PER_TOPIC));
  }
  await Topic.updateOne({ _id: general._id }, { $set: { pins } });
  const ids = pins.map((p) => String(p.messageId));
  for (const [messageId, change] of [[String(info._id), 'pinned'], ...removed.map((p) => [String(p.messageId), 'unpinned'])]) {
    emitToUsers(memberIds, 'message.updated', {
      conversationId: String(conversation._id),
      topicId: String(general._id),
      messageId,
      change,
      pinned: change === 'pinned',
      pins: ids,
    });
  }
  return String(info._id);
};

const factsOf = (h) => ({
  name: h.name,
  hostUserId: h.hostUserId,
  status: h.status,
  startsAt: h.startsAt ? new Date(h.startsAt) : null,
  endsAt: h.endsAt ? new Date(h.endsAt) : null,
  place: h.place ?? null,
  city: h.city ?? null,
  coverUrl: h.coverUrl ?? null,
  cancelledAt: h.cancellation?.cancelledAt ? new Date(h.cancellation.cancelledAt) : null,
  cancelMessage: h.cancellation?.message ?? null,
  archived: Boolean(h.archived),
});

const sameTime = (a, b) => (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/**
 * One sync at a time per hotspot. A single seat change can arrive as two
 * calls (the seat, then the waitlist fill) at the same moment; run side by
 * side they would both remove — or both pin — the same thing. chat-service is
 * one process (slice 0), so an in-memory queue per hotspot is enough.
 */
const queues = new Map();
const oneAtATime = (key, task) => {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  queues.set(key, next);
  next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
  return next;
};

/**
 * Settles the hotspot's group to hotspot-service's truth. `create`: make the
 * group even with nobody but the host (the host opening it). Returns the
 * conversation, or null when there is no hotspot / nothing to make yet.
 */
export const syncHotspot = (hotspotId, options = {}) => oneAtATime(String(hotspotId), () => syncHotspotNow(hotspotId, options));

const syncHotspotNow = async (hotspotId, { create = false } = {}) => {
  const snapshot = await fetchHotspotChat(hotspotId);
  if (!snapshot) return null;
  const facts = factsOf(snapshot.hotspot);
  const want = new Map([[facts.hostUserId, 'host'], ...snapshot.memberIds.filter((id) => id !== facts.hostUserId).map((id) => [id, 'member'])]);

  let conversation = await Conversation.findOne({ hotspotId: String(hotspotId), kind: 'hotspot' }).lean();
  let created = false;
  if (!conversation) {
    if (!create && !snapshot.memberIds.length) return null;
    try {
      const doc = await Conversation.create({
        kind: 'hotspot',
        hotspotId: String(hotspotId),
        title: facts.name,
        createdBy: facts.hostUserId,
        category: snapshot.hotspot.category?.id
          ? { id: String(snapshot.hotspot.category.id), slug: snapshot.hotspot.category.slug, label: snapshot.hotspot.category.label }
          : null,
        memberCount: 0,
        lastMessageAt: new Date(),
        hotspot: { ...facts, infoMessageId: null, readOnlyReason: null },
      });
      await Topic.create({ conversationId: doc._id, name: GENERAL_TOPIC_NAME, isGeneral: true, order: 0, createdBy: facts.hostUserId });
      conversation = doc.toObject();
      created = true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      conversation = await Conversation.findOne({ hotspotId: String(hotspotId), kind: 'hotspot' }).lean();
    }
  }
  const conversationId = conversation._id;
  const general = await Topic.findOne({ conversationId, isGeneral: true }).lean();
  const wasReadOnly = isReadOnly(conversation);

  // --- members ---
  const current = await Member.find({ conversationId, leftAt: null }).lean();
  const currentIds = new Set(current.map((m) => m.userId));
  const adds = [...want.keys()].filter((id) => !currentIds.has(id));
  const removes = wasReadOnly ? [] : current.filter((m) => !want.has(m.userId)).map((m) => m.userId);
  const now = new Date();
  for (const userId of adds) {
    await Member.updateOne(
      { conversationId, userId },
      {
        $set: {
          leftAt: null,
          role: want.get(userId),
          kind: 'hotspot',
          joinedAt: now,
          category: conversation.category ?? null,
          lastMessageAt: conversation.lastMessageAt ?? now,
          hidden: false,
        },
        $setOnInsert: { conversationId, userId },
      },
      { upsert: true }
    );
  }
  if (removes.length) await Member.updateMany({ conversationId, userId: { $in: removes } }, { $set: { leftAt: now, pinned: false } });
  const stay = [...currentIds].filter((id) => !removes.includes(id));
  const everyone = [...new Set([...stay, ...adds])];

  // --- header, time, place, status ---
  const before = conversation.hotspot ?? {};
  const infoChanged = created || !sameTime(before.startsAt, facts.startsAt) || !sameTime(before.endsAt, facts.endsAt) || before.place !== facts.place;
  const headerChanged = created || infoChanged || before.name !== facts.name || before.coverUrl !== facts.coverUrl || before.status !== facts.status;
  const set = {
    title: facts.name,
    memberCount: everyone.length,
    'hotspot.name': facts.name,
    'hotspot.hostUserId': facts.hostUserId,
    'hotspot.status': facts.status,
    'hotspot.startsAt': facts.startsAt,
    'hotspot.endsAt': facts.endsAt,
    'hotspot.place': facts.place,
    'hotspot.city': facts.city,
    'hotspot.coverUrl': facts.coverUrl,
    'hotspot.cancelledAt': facts.cancelledAt,
    'hotspot.cancelMessage': facts.cancelMessage,
    'hotspot.archived': facts.archived,
  };

  if (adds.length && !created) {
    await systemLine(conversationId, general._id, 'member_joined', { users: adds.map((userId) => ({ userId })), via: 'hotspot_seat' }, everyone);
  }
  if (removes.length) {
    await systemLine(conversationId, general._id, 'member_left', { users: removes.map((userId) => ({ userId })), reason: 'seat_released' }, everyone);
    emitToUsers([...everyone, ...removes], 'member.removed', { conversationId: String(conversationId), userIds: removes, userId: removes[0], reason: 'seat_released', by: null });
    conversationUpdated(removes, conversationId, 'removed');
  }
  if (infoChanged && !wasReadOnly && facts.status !== 'cancelled') {
    const info = await systemLine(
      conversationId,
      general._id,
      'hotspot_info',
      { place: facts.place, city: facts.city, startsAt: facts.startsAt, endsAt: facts.endsAt, changed: !created },
      everyone
    );
    set['hotspot.infoMessageId'] = await pinInfo(conversation, general, info, everyone);
  }

  let closing = null;
  if (!conversation.readOnly) {
    if (facts.status === 'cancelled') closing = 'cancelled';
    else if (facts.archived) closing = 'archived';
  }
  if (closing) {
    set.readOnly = true;
    set['hotspot.readOnlyReason'] = closing;
    await systemLine(conversationId, general._id, closing === 'cancelled' ? 'hotspot_cancelled' : 'hotspot_closed', { message: facts.cancelMessage, reason: closing }, everyone);
  }

  const updated = await Conversation.findOneAndUpdate({ _id: conversationId }, { $set: set }, { new: true }).lean();

  if (adds.length) emitToUsers(everyone, 'member.added', { conversationId: String(conversationId), userIds: adds, by: null, via: 'hotspot_seat' });
  if (headerChanged || closing) emitToUsers(everyone, 'hotspot.updated', { conversationId: String(conversationId), hotspot: hotspotView(updated) });
  if (adds.length || removes.length || headerChanged || closing) {
    conversationUpdated(everyone, conversationId, closing ?? (adds.length || removes.length ? 'members' : 'settings'));
  }
  return updated;
};

/** POST /internal/hotspot-chat/sync — hotspot-service says "look again". */
export const onHotspotChanged = async ({ hotspotId, create = false }) => {
  const conversation = await syncHotspot(hotspotId, { create });
  return { conversationId: conversation ? String(conversation._id) : null, memberCount: conversation?.memberCount ?? 0 };
};

/**
 * GET /chat/hotspots/{hotspotId} — open a hotspot's group (the host's entry
 * point too). Makes and settles it first; only members get the row.
 */
export const openHotspotChat = async ({ hotspotId, viewerId, token }) => {
  const conversation = await syncHotspot(hotspotId, { create: true });
  if (!conversation) throw hotspotNotFound();
  const member = await Member.findOne({ conversationId: conversation._id, userId: String(viewerId), leftAt: null }).lean();
  if (!member) {
    throw new ApiError(403, 'Only the host and people with a confirmed seat are in this chat', { hotspotId: String(hotspotId) }, 'NOT_A_HOTSPOT_MEMBER');
  }
  const [row] = await toRows([member], { viewerId, token });
  if (!row) return row;
  // Header: "Host: <name>" and "M online". Same rule as GET /conversations/{id}:
  // only members the viewer may see online count (user-service applies it).
  const hostId = row.hotspot?.hostUserId;
  const others = await Member.find({ conversationId: conversation._id, leftAt: null, userId: { $ne: String(viewerId) } })
    .select('userId')
    .lean();
  const profiles = await getProfiles(token, [...others.map((m) => m.userId), ...(hostId ? [hostId] : [])]);
  row.onlineCount = others.filter((m) => profiles.get(m.userId)?.isOnline).length;
  if (hostId) {
    const p = profiles.get(String(hostId));
    row.hotspot.host = { userId: String(hostId), displayName: p?.displayName ?? null, username: p?.username ?? null, avatarUrl: p?.avatarUrl ?? null };
  }
  return row;
};

/** POST /internal/hotspot-chat/announcements — a host announcement as a host message (decision #20). */
export const onHostAnnouncement = async ({ hotspotId, hostUserId, text, host }) => {
  const conversation = await syncHotspot(hotspotId, { create: true });
  if (!conversation) throw hotspotNotFound();
  if (String(conversation.hotspot?.hostUserId) !== String(hostUserId)) throw new ApiError(403, 'Not the host', undefined, 'NOT_HOST');
  const { view } = await sendMessage({
    conversationId: String(conversation._id),
    viewerId: hostUserId,
    token: null,
    body: { text: text.slice(0, 4000) },
    actor: { userId: String(hostUserId), displayName: host?.displayName ?? null, username: host?.username ?? null, avatarUrl: host?.avatarUrl ?? null },
    // hotspot-service already sent the notification for it.
    push: false,
  });
  return { conversationId: String(conversation._id), messageId: view.id };
};

// --- 24 h after the end: read-only --------------------------------------------------

export const closeEndedHotspots = async () => {
  const cutoff = new Date(Date.now() - HOTSPOT_GRACE_MS);
  const due = await Conversation.find({ kind: 'hotspot', readOnly: false, 'hotspot.endsAt': { $lte: cutoff } }).limit(200).lean();
  for (const conversation of due) {
    const updated = await Conversation.findOneAndUpdate(
      { _id: conversation._id, readOnly: false },
      { $set: { readOnly: true, 'hotspot.readOnlyReason': 'ended' } },
      { new: true }
    ).lean();
    if (!updated) continue;
    const members = (await Member.find({ conversationId: conversation._id, leftAt: null }).select('userId').lean()).map((m) => m.userId);
    const general = await Topic.findOne({ conversationId: conversation._id, isGeneral: true }).lean();
    await systemLine(conversation._id, general._id, 'hotspot_ended', { endsAt: conversation.hotspot.endsAt }, members);
    emitToUsers(members, 'hotspot.updated', { conversationId: String(conversation._id), hotspot: hotspotView(updated) });
    conversationUpdated(members, conversation._id, 'ended');
  }
  return due.length;
};

let timer = null;
export const startHotspotSweeper = () => {
  if (timer) return;
  const run = () => closeEndedHotspots().catch((error) => logger.warn('Hotspot end sweep failed:', error.message));
  timer = setInterval(run, 15 * 60 * 1000);
  timer.unref();
};
