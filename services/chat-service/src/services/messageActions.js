import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { MAX_PINS_PER_TOPIC, Topic } from '../models/topic.model.js';
import { emitToUser, emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { cursorFilter, cursorFilterAsc, encodeCursor } from '../utils/cursor.js';
import { isReadOnly } from '../utils/readOnly.js';
import { publicUrl } from '../utils/storage.js';
import { MAX_FORWARD_TARGETS } from '../validators/conversation.validator.js';
import { toAttachmentView } from './attachments.js';
import { pollView, previewOf } from './content.js';
import { extractLinks, fillTitles } from './links.js';
import { openDirect, openDirectInternal } from './directChat.js';
import {
  messageNotFound,
  othersOf,
  pinnedIdsOf,
  reactionSummary,
  receiptsFor,
  requireMember,
  resolveTopic,
  sendMessage,
  sendersFor,
  threadPage,
  toMessageView,
  visibleClauses,
  visibleTo,
} from './messages.js';
import { toRows } from './inbox.js';
import { getConnectionIds, getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 6a: what people do to a message once it exists.
 *
 *                     who                          seen by
 *   react             any member of an accepted    everyone (reaction.updated)
 *   pin (max 3/topic) chat that is not read-only   everyone (message.updated)
 *                     or blocked
 *   star              anyone who can see it        only you (message.updated)
 *   delete for me     anyone who can see it        only you (message.deleted)
 *   forward           anyone who can see it        the target chats (message.new)
 *
 * "Can see it" means a member, the message not deleted for them and not older
 * than their "delete chat". System lines take none of these except delete.
 */

const and = (clauses) => ({ $and: clauses.filter((clause) => Object.keys(clause).length) });

/** `{ message, member }` — a message the viewer can see, or 404. */
const loadMessage = async (messageId, viewerId) => {
  if (!mongoose.isValidObjectId(messageId)) throw messageNotFound();
  const message = await Message.findById(messageId).lean();
  if (!message) throw messageNotFound();
  let member;
  try {
    member = await requireMember(message.conversationId, viewerId);
  } catch {
    throw messageNotFound();
  }
  if (!visibleTo(message, member)) throw messageNotFound();
  return { message, member };
};

const notSystem = (message) => {
  if (message.kind === 'system') {
    throw new ApiError(400, 'Not possible on a system line', undefined, 'SYSTEM_MESSAGE');
  }
};

/**
 * Reactions and pins are seen by the other side, so they follow the same
 * rules as writing: not in a read-only chat, not in an unaccepted request,
 * not across a block.
 */
const assertMayAct = async (member) => {
  const conversation = await Conversation.findById(member.conversationId).lean();
  if (!conversation || conversation.status !== 'active') {
    throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
  }
  if (isReadOnly(conversation)) throw new ApiError(403, 'This chat is read-only', undefined, 'READ_ONLY');
  if (member.requestState !== 'accepted') {
    throw new ApiError(403, 'Not until the request is accepted', undefined, 'REQUEST_NOT_ACCEPTED');
  }
  if (conversation.kind === 'direct' && member.peerId) {
    const relationship = await getRelationship(member.userId, member.peerId);
    if (relationship.blocked) throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');
  }
  return conversation;
};

const memberIdsOf = async (conversationId) =>
  (await Member.find({ conversationId, leftAt: null }).select('userId').lean()).map((m) => m.userId);

const ids = (message) => ({
  conversationId: String(message.conversationId),
  topicId: String(message.topicId),
  messageId: String(message._id),
});

// --- reactions ----------------------------------------------------------------

/**
 * Sets the viewer's one reaction (replacing any other), or removes it when
 * `emoji` is null. One pipeline update, so a double tap cannot leave two.
 */
export const setReaction = async ({ messageId, viewerId, emoji }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  notSystem(message);
  await assertMayAct(member);

  const userId = String(viewerId);
  const keep = { $filter: { input: { $ifNull: ['$reactions', []] }, cond: { $ne: ['$$this.userId', userId] } } };
  const add = emoji ? [{ $literal: [{ userId, emoji, at: new Date() }] }] : [];
  await Message.updateOne({ _id: message._id }, [{ $set: { reactions: { $concatArrays: [keep, ...add] } } }]);

  const updated = await Message.findById(message._id).select('reactions').lean();
  const reactions = reactionSummary(updated.reactions);
  emitToUsers(await memberIdsOf(message.conversationId), 'reaction.updated', {
    ...ids(message),
    userId,
    emoji: emoji ?? null,
    reactions,
  });
  return { messageId: String(message._id), reactions, myReaction: emoji ?? null };
};

/** "Who reacted": everyone's reaction with their card, newest first, and the totals. */
export const listReactions = async ({ messageId, viewerId, token }) => {
  const { message } = await loadMessage(messageId, viewerId);
  const reactions = [...(message.reactions ?? [])].sort((a, b) => new Date(b.at) - new Date(a.at));
  const profiles = await getProfiles(token, reactions.map((r) => r.userId));
  return {
    messageId: String(message._id),
    counts: reactionSummary(reactions),
    total: reactions.length,
    people: reactions.map((r) => {
      const p = profiles.get(r.userId);
      return {
        userId: r.userId,
        displayName: p?.displayName ?? null,
        avatarUrl: p?.avatarUrl ?? null,
        hidden: Boolean(p?.hidden),
        isMine: r.userId === String(viewerId),
        emoji: r.emoji,
        at: r.at,
      };
    }),
  };
};

// --- star -----------------------------------------------------------------------

/** How many messages this person starred in this chat (and can still see). */
export const countStarred = (member) =>
  Message.countDocuments(and([...visibleClauses(member), { starredBy: member.userId }]));

export const setStarred = async ({ messageId, viewerId, starred }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  notSystem(message);
  const userId = String(viewerId);
  await Message.updateOne({ _id: message._id }, starred ? { $addToSet: { starredBy: userId } } : { $pull: { starredBy: userId } });
  // Private: only the viewer's other devices hear of it.
  emitToUser(userId, 'message.updated', { ...ids(message), change: 'starred', starred });
  return { messageId: String(message._id), starred, starredCount: await countStarred(member) };
};

/**
 * Messages from many topics, each with its topic and the viewer's ticks —
 * starred list and search results. One profile lookup, one topic read.
 */
const acrossTopics = async (member, token, rows) => {
  const topicIds = [...new Set(rows.map((m) => String(m.topicId)))];
  const topics = new Map((await Topic.find({ _id: { $in: topicIds } }).lean()).map((t) => [String(t._id), t]));
  const others = await othersOf(member.conversationId, member.userId);
  const receipts = new Map();
  for (const id of topicIds) receipts.set(id, await receiptsFor(member, others, id));
  const senders = await sendersFor(token, rows);

  return rows.map((m) => {
    const topic = topics.get(String(m.topicId));
    return {
      topic: topic ? { id: String(topic._id), name: topic.name, isGeneral: topic.isGeneral, closed: topic.closed } : null,
      message: toMessageView(m, member.userId, receipts.get(String(m.topicId)), {
        senders,
        pinnedIds: topic ? pinnedIdsOf(topic) : new Set(),
      }),
    };
  });
};

/** Starred messages of one chat, newest first. */
export const listStarred = async ({ conversationId, viewerId, token, cursor, limit }) => {
  const member = await requireMember(conversationId, viewerId);
  const filter = and([...visibleClauses(member), { starredBy: member.userId }]);
  const rows = await Message.find(and([filter, cursorFilter(cursor)])).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    results: await acrossTopics(member, token, page),
    starredCount: await Message.countDocuments(filter),
    nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
  };
};

// --- pins -----------------------------------------------------------------------

const pinIds = (topic) => (topic?.pins ?? []).map((p) => String(p.messageId));

const pinsChanged = async (conversationId, topic, changes) => {
  const members = await memberIdsOf(conversationId);
  const pins = pinIds(topic);
  for (const change of changes) {
    emitToUsers(members, 'message.updated', {
      conversationId: String(conversationId),
      topicId: String(topic._id),
      messageId: change.messageId,
      change: change.change,
      pinned: change.change !== 'unpinned',
      // The whole bar after the change, in order — draw from this.
      pins,
    });
  }
};

/**
 * Pin or unpin one message in its topic. Pinning a fourth is refused with
 * PIN_LIMIT and the current pins, so the app can ask which one to replace and
 * then call PUT …/pins with the new list.
 */
export const setPinned = async ({ messageId, viewerId, pinned }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  notSystem(message);
  await assertMayAct(member);

  let changed = false;
  if (pinned) {
    const result = await Topic.updateOne(
      { _id: message.topicId, 'pins.messageId': { $ne: message._id }, [`pins.${MAX_PINS_PER_TOPIC - 1}`]: { $exists: false } },
      { $push: { pins: { messageId: message._id, pinnedBy: String(viewerId), pinnedAt: new Date() } } }
    );
    changed = result.modifiedCount > 0;
    if (!changed) {
      const topic = await Topic.findById(message.topicId).lean();
      if (!pinIds(topic).includes(String(message._id))) {
        throw new ApiError(
          409,
          `You can pin up to ${MAX_PINS_PER_TOPIC} messages per topic`,
          { max: MAX_PINS_PER_TOPIC, pins: pinIds(topic) },
          'PIN_LIMIT'
        );
      }
    }
  } else {
    changed = (await Topic.updateOne({ _id: message.topicId }, { $pull: { pins: { messageId: message._id } } })).modifiedCount > 0;
  }

  const topic = await Topic.findById(message.topicId).lean();
  if (changed) await pinsChanged(message.conversationId, topic, [{ messageId: String(message._id), change: pinned ? 'pinned' : 'unpinned' }]);
  return { messageId: String(message._id), pinned, topicId: String(topic._id), pins: pinIds(topic) };
};

/** The pinned bar of one topic, in order, with each message as the viewer sees it. */
export const listPins = async ({ conversationId, topicId, viewerId, token }) => {
  const member = await requireMember(conversationId, viewerId);
  const topic = await resolveTopic(conversationId, topicId);
  const entries = topic.pins ?? [];
  const messages = await Message.find({ _id: { $in: entries.map((p) => p.messageId) } }).lean();
  const byId = new Map(messages.map((m) => [String(m._id), m]));
  // A pin of something this viewer deleted for themselves is not shown to them.
  const shown = entries.filter((p) => visibleTo(byId.get(String(p.messageId)), member));
  const receipts = await receiptsFor(member, await othersOf(conversationId, viewerId), topic._id);
  const page = await threadPage({ member, token, topic, page: shown.map((p) => byId.get(String(p.messageId))), receipts });
  return {
    topicId: String(topic._id),
    max: MAX_PINS_PER_TOPIC,
    // How many slots are taken, counting pins hidden from this viewer.
    count: entries.length,
    pins: shown.map((p, i) => ({ pinnedBy: p.pinnedBy, pinnedAt: p.pinnedAt, message: page.messages[i] })),
  };
};

/**
 * Replaces a topic's pins with this list, in this order (0–3 ids) — one call
 * for "replace a pin" and for reordering. Pins that stay keep who pinned them.
 */
export const replacePins = async ({ conversationId, topicId, viewerId, token, messageIds }) => {
  const member = await requireMember(conversationId, viewerId);
  await assertMayAct(member);
  const topic = await resolveTopic(conversationId, topicId);

  const wanted = [...new Set(messageIds.map(String))];
  if (wanted.length > MAX_PINS_PER_TOPIC) {
    throw new ApiError(400, 'Validation failed', { messageIds: `at most ${MAX_PINS_PER_TOPIC}` }, 'VALIDATION_FAILED');
  }
  const found = await Message.find({ _id: { $in: wanted }, topicId: topic._id }).lean();
  const byId = new Map(found.map((m) => [String(m._id), m]));
  for (const id of wanted) {
    const m = byId.get(id);
    if (!visibleTo(m, member)) throw new ApiError(404, 'Message not found in this topic', { messageIds: id }, 'MESSAGE_NOT_FOUND');
    notSystem(m);
  }

  const before = new Map((topic.pins ?? []).map((p) => [String(p.messageId), p]));
  const now = new Date();
  const pins = wanted.map((id) => before.get(id) ?? { messageId: new mongoose.Types.ObjectId(id), pinnedBy: String(viewerId), pinnedAt: now });
  const updated = await Topic.findOneAndUpdate({ _id: topic._id }, { $set: { pins } }, { new: true }).lean();

  const changes = [
    ...wanted.filter((id) => !before.has(id)).map((id) => ({ messageId: id, change: 'pinned' })),
    ...[...before.keys()].filter((id) => !wanted.includes(id)).map((id) => ({ messageId: id, change: 'unpinned' })),
  ];
  const reordered = !changes.length && [...before.keys()].join() !== wanted.join();
  if (reordered) changes.push({ messageId: wanted[0], change: 'reordered' });
  if (changes.length) await pinsChanged(conversationId, updated, changes);

  return listPins({ conversationId, topicId: String(topic._id), viewerId, token });
};

// --- delete for me --------------------------------------------------------------

/** Gone for the viewer only (13 Oct). Their other devices hear of it; nobody else does. */
export const deleteForMe = async ({ messageId, viewerId }) => {
  const { message } = await loadMessage(messageId, viewerId);
  const userId = String(viewerId);
  await Message.updateOne({ _id: message._id }, { $addToSet: { deletedFor: userId }, $pull: { starredBy: userId } });
  emitToUser(userId, 'message.deleted', { ...ids(message), forMe: true });
  return { messageId: String(message._id), deleted: true };
};

// --- edit (#65) -------------------------------------------------------------------

/**
 * The sender changes the text of their own text message, within
 * `CHAT_EDIT_WINDOW_MINUTES` (15) of sending it. Same rules as writing: not in
 * a read-only chat, an unaccepted request or across a block. A forwarded
 * message is not editable (it is someone else's words). Everyone in the chat
 * gets `message.updated` `{ change: 'edited', text, links, editedAt }`; the
 * inbox preview follows when it was the chat's last message. Replies keep
 * the quote they took when they were sent.
 */
export const editMessage = async ({ messageId, viewerId, text }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  notSystem(message);
  if (String(message.senderId) !== String(viewerId)) {
    throw new ApiError(403, 'You can only edit your own messages', undefined, 'NOT_YOUR_MESSAGE');
  }
  if (message.kind !== 'text') throw new ApiError(400, 'Only text messages can be edited', undefined, 'NOT_EDITABLE');
  if (message.forwarded) throw new ApiError(400, 'A forwarded message cannot be edited', undefined, 'NOT_EDITABLE');
  const windowMs = env.chat.editWindowMinutes * 60_000;
  if (Date.now() - new Date(message.createdAt).getTime() > windowMs) {
    throw new ApiError(403, `Messages can be edited for ${env.chat.editWindowMinutes} minutes after sending`, undefined, 'EDIT_WINDOW_PASSED');
  }
  await assertMayAct(member);

  if (text === message.text) {
    return { ...ids(message), text: message.text, links: message.links ?? [], editedAt: message.editedAt ?? null, changed: false };
  }

  const editedAt = new Date();
  const links = extractLinks(text);
  await Message.updateOne(
    { _id: message._id },
    links.length ? { $set: { text, editedAt, links } } : { $set: { text, editedAt }, $unset: { links: 1 } }
  );
  fillTitles(message._id, links);
  await Conversation.updateOne(
    { _id: message.conversationId, 'lastMessage.messageId': message._id },
    { $set: { 'lastMessage.text': previewOf({ ...message, text, links }) } }
  );

  const payload = { ...ids(message), change: 'edited', text, links, editedAt };
  emitToUsers(await memberIdsOf(message.conversationId), 'message.updated', payload);
  return { ...payload, changed: true };
};

// --- forward --------------------------------------------------------------------

/**
 * Copies a message into up to five chats, each into its General topic, as a
 * new message of the same kind labelled `forwarded`. Every target is tried on
 * its own: one that cannot take it (blocked, read-only, a request…) comes
 * back `skipped` with the same code a send there would get, and the rest
 * still go. `userIds` are people with no chat yet — connections only.
 */
export const forwardMessage = async ({ messageId, viewerId, token, body }) => {
  const { message } = await loadMessage(messageId, viewerId);
  notSystem(message);

  const targets = [];
  const results = [];
  const skip = (origin, error, conversationId = null) =>
    results.push({ ...origin, conversationId, status: 'skipped', code: error.code ?? 'ERROR', message: error.message });

  for (const userId of [...new Set(body.userIds)]) {
    const origin = { userId };
    try {
      if (userId === String(viewerId)) throw new ApiError(400, 'You cannot message yourself', undefined, 'CANNOT_MESSAGE_SELF');
      const relationship = await getRelationship(viewerId, userId);
      if (relationship.blocked) throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');
      if (!relationship.connected) throw new ApiError(403, 'Forward only to your connections', undefined, 'NOT_CONNECTED');
      const { member } = await openDirect({ viewerId, otherId: userId, token });
      targets.push({ origin, conversationId: String(member.conversationId) });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      skip(origin, error);
    }
  }
  for (const conversationId of body.conversationIds) targets.push({ origin: { conversationId }, conversationId });

  const done = new Set();
  for (const { origin, conversationId } of targets) {
    if (done.has(conversationId)) continue;
    done.add(conversationId);
    try {
      const { view, created } = await sendMessage({
        conversationId,
        viewerId,
        token,
        // A retry of the whole forward lands once per chat.
        body: { clientMessageId: body.clientMessageId ? `fwd:${body.clientMessageId}:${conversationId}` : undefined },
        forward: message,
      });
      results.push({ ...origin, conversationId, status: 'sent', messageId: view.id, created });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      skip(origin, error, conversationId);
    }
  }

  return {
    results,
    sent: results.filter((r) => r.status === 'sent').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
  };
};

/**
 * What the "Forward to" picker lists: your groups (and hotspot groups), your
 * recent 1:1 chats, and connections you have no chat with yet. Read-only
 * chats, requests and blocked people are left out — they could not take it.
 */
export const forwardTargets = async ({ viewerId, token, q, limit }) => {
  const rows = await Member.find({
    userId: String(viewerId),
    leftAt: null,
    hidden: false,
    requestState: 'accepted',
    lastMessageAt: { $ne: null },
  })
    .sort({ lastMessageAt: -1 })
    .limit(300)
    .lean();
  const conversations = new Map(
    (await Conversation.find({ _id: { $in: rows.map((r) => r.conversationId) }, status: 'active', readOnly: { $ne: true } }).lean()).map(
      (c) => [String(c._id), c]
    )
  );

  let connectionIds = [];
  try {
    connectionIds = await getConnectionIds(token);
  } catch {
    // Without user-service the picker still lists existing chats.
  }
  const peerIds = rows.filter((r) => r.kind === 'direct' && r.peerId).map((r) => String(r.peerId));
  const newPeople = connectionIds.filter((id) => !peerIds.includes(id) && id !== String(viewerId));
  const profiles = await getProfiles(token, [...peerIds, ...newPeople]);

  const needle = q?.toLowerCase();
  const matches = (...values) => !needle || values.some((v) => v && String(v).toLowerCase().includes(needle));
  const person = (userId, conversationId) => {
    const p = profiles.get(userId);
    return { conversationId, userId, displayName: p?.displayName ?? null, username: p?.username ?? null, avatarUrl: p?.avatarUrl ?? null };
  };
  const usable = (userId) => {
    const p = profiles.get(userId);
    return p && !p.hidden && !p.deleted;
  };

  const groups = [];
  const recent = [];
  for (const row of rows) {
    const c = conversations.get(String(row.conversationId));
    if (!c) continue;
    if (c.kind === 'direct') {
      if (usable(String(row.peerId))) recent.push(person(String(row.peerId), String(c._id)));
    } else {
      groups.push({ conversationId: String(c._id), kind: c.kind, title: c.title, avatarUrl: publicUrl(c.avatarKey), memberCount: c.memberCount });
    }
  }
  const people = newPeople.filter(usable).map((id) => person(id, null));

  return {
    groups: groups.filter((g) => matches(g.title)).slice(0, limit),
    recent: recent.filter((p) => matches(p.displayName, p.username)).slice(0, limit),
    people: people.filter((p) => matches(p.displayName, p.username)).slice(0, limit),
    maxTargets: MAX_FORWARD_TARGETS,
  };
};

// --- search and jump --------------------------------------------------------------

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Text search in one chat, every topic (or one), newest first. Matches message
 * text — which is where 6b puts captions, file names and poll questions too.
 */
export const searchMessages = async ({ conversationId, viewerId, token, q, topicId, cursor, limit }) => {
  const member = await requireMember(conversationId, viewerId);
  const topic = topicId ? await resolveTopic(conversationId, topicId) : null;
  const filter = and([
    ...visibleClauses(member),
    topic ? { topicId: topic._id } : {},
    { kind: { $ne: 'system' } },
    // Slice 6b: captions are the text; also file names, poll questions, places.
    {
      $or: ['text', 'attachments.name', 'poll.question', 'location.address'].map((field) => ({
        [field]: { $regex: escapeRegex(q), $options: 'i' },
      })),
    },
  ]);
  const [total, rows] = await Promise.all([
    Message.countDocuments(filter),
    Message.find(and([filter, cursorFilter(cursor)])).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean(),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { q, total, results: await acrossTopics(member, token, page), nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null };
};

/**
 * Inbox search box ("Search messages and people"): messages in every chat I am
 * in — not requests waiting for me, nothing I deleted or cleared. Newest
 * first; each hit carries its chat's inbox row, so the result opens the chat
 * and jumps with GET /messages/{id}/around.
 */
export const searchAllMessages = async ({ viewerId, token, q, cursor, limit }) => {
  const members = await Member.find({ userId: String(viewerId), leftAt: null, requestState: { $ne: 'pending_in' } }).lean();
  if (!members.length) return { q, results: [], nextCursor: null };
  const byConversation = new Map(members.map((m) => [String(m.conversationId), m]));
  const filter = and([
    { $or: members.map((m) => and(visibleClauses(m))) },
    { kind: { $ne: 'system' } },
    {
      $or: ['text', 'attachments.name', 'poll.question', 'location.address'].map((field) => ({
        [field]: { $regex: escapeRegex(q), $options: 'i' },
      })),
    },
  ]);
  const rows = await Message.find(and([filter, cursorFilter(cursor)])).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const groups = new Map();
  for (const m of page) {
    const key = String(m.conversationId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const chatRows = new Map(
    (await toRows([...groups.keys()].map((id) => byConversation.get(id)), { viewerId, token })).filter(Boolean).map((row) => [row.id, row])
  );
  const hits = new Map();
  for (const [id, msgs] of groups) {
    const views = await acrossTopics(byConversation.get(id), token, msgs);
    msgs.forEach((m, i) => hits.set(String(m._id), { conversation: chatRows.get(id) ?? { id }, ...views[i] }));
  }
  return { q, results: page.map((m) => hits.get(String(m._id))), nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null };
};

/**
 * A page of the message's topic centred on it — for a jump from search,
 * starred or a pin. Newest first like any thread page; `nextCursor` scrolls
 * up (GET …/messages?cursor=) and `newerCursor` scrolls down
 * (GET …/messages?after=); both null at their end.
 */
export const messagesAround = async ({ messageId, viewerId, token, limit }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  const topic = await Topic.findById(message.topicId).lean();
  const olderWanted = Math.floor((limit - 1) / 2);
  const newerWanted = limit - 1 - olderWanted;
  const base = [...visibleClauses(member), { topicId: message.topicId }];
  const at = encodeCursor(message);

  const [older, newer] = await Promise.all([
    Message.find(and([...base, cursorFilter(at)])).sort({ createdAt: -1, _id: -1 }).limit(olderWanted + 1).lean(),
    Message.find(and([...base, cursorFilterAsc(at)])).sort({ createdAt: 1, _id: 1 }).limit(newerWanted + 1).lean(),
  ]);
  const hasOlder = older.length > olderWanted;
  const hasNewer = newer.length > newerWanted;
  const page = [...newer.slice(0, newerWanted).reverse(), message, ...older.slice(0, olderWanted)];

  const receipts = await receiptsFor(member, await othersOf(message.conversationId, viewerId), topic._id);
  const result = await threadPage({ member, token, topic, page, receipts });
  return {
    ...result,
    conversationId: String(message.conversationId),
    anchorId: String(message._id),
    nextCursor: hasOlder ? encodeCursor(page[page.length - 1]) : null,
    newerCursor: hasNewer ? encodeCursor(page[0]) : null,
  };
};

// --- slice 6b: polls --------------------------------------------------------------

/**
 * Your whole choice on a poll: one option, or several when the poll allows
 * it; `[]` takes your vote back. Voting again replaces your choice. Everyone
 * gets `poll.updated` with the new counts (no names — polls are anonymous).
 */
export const castVote = async ({ messageId, viewerId, optionIds }) => {
  const { message, member } = await loadMessage(messageId, viewerId);
  if (message.kind !== 'poll') throw new ApiError(400, 'Not a poll', undefined, 'NOT_A_POLL');
  await assertMayAct(member);

  const chosen = [...new Set(optionIds)];
  const known = new Set(message.poll.options.map((o) => o.id));
  if (chosen.some((id) => !known.has(id))) {
    throw new ApiError(400, 'Validation failed', { optionIds: 'unknown option' }, 'VALIDATION_FAILED');
  }
  if (!message.poll.allowMultiple && chosen.length > 1) {
    throw new ApiError(400, 'Validation failed', { optionIds: 'this poll takes one option' }, 'VALIDATION_FAILED');
  }

  const userId = String(viewerId);
  const keep = { $filter: { input: { $ifNull: ['$poll.votes', []] }, cond: { $ne: ['$$this.userId', userId] } } };
  const add = chosen.length ? [{ $literal: [{ userId, optionIds: chosen, at: new Date() }] }] : [];
  await Message.updateOne({ _id: message._id }, [{ $set: { 'poll.votes': { $concatArrays: [keep, ...add] } } }]);

  const { poll } = await Message.findById(message._id).select('poll').lean();
  const { myVotes, ...shared } = pollView(poll, null);
  emitToUsers(await memberIdsOf(message.conversationId), 'poll.updated', { ...ids(message), userId, poll: shared });
  return { messageId: String(message._id), poll: pollView(poll, viewerId) };
};

// --- slice 6b: shared media -------------------------------------------------------

const MEDIA_FILTER = {
  media: { kind: { $in: ['image', 'video'] } },
  docs: { kind: 'doc' },
  links: { 'links.0': { $exists: true } },
};

/**
 * Shared Media → Media / Links / Docs: one chat, every topic, newest first.
 * Paged by message; a message with several photos or links gives several
 * items. `counts` are for the three tab labels.
 */
export const sharedMedia = async ({ conversationId, viewerId, token, type, cursor, limit }) => {
  const member = await requireMember(conversationId, viewerId);
  const base = visibleClauses(member);
  const filter = and([...base, MEDIA_FILTER[type]]);
  const [rows, ...totals] = await Promise.all([
    Message.find(and([filter, cursorFilter(cursor)])).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean(),
    ...['media', 'links', 'docs'].map((t) => Message.countDocuments(and([...base, MEDIA_FILTER[t]]))),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const senders = await sendersFor(token, page);

  const items = [];
  for (const m of page) {
    const common = { messageId: String(m._id), topicId: String(m.topicId), createdAt: m.createdAt, sender: senders.get(String(m.senderId)) ?? null };
    if (type === 'links') for (const l of m.links) items.push({ ...common, url: l.url, domain: l.domain, title: l.title });
    else for (const a of m.attachments ?? []) items.push({ ...common, caption: m.text || null, attachment: toAttachmentView(a) });
  }
  return {
    type,
    items,
    counts: { media: totals[0], links: totals[1], docs: totals[2] },
    nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
  };
};

// --- slice 6b: story likes (from feed-service) -----------------------------------

/**
 * feed-service recorded a like on someone's story: put "liked your story" in
 * the 1:1 between them (13 Oct decision #15). Once per story — a second like
 * after an unlike finds the first message by its clientMessageId. No push:
 * feed-service already rang the bell for the like.
 */
export const recordStoryLike = async ({ likerId, authorId, story, liker }) => {
  const { member } = await openDirectInternal({ viewerId: likerId, otherId: authorId });
  const { view, created } = await sendMessage({
    conversationId: String(member.conversationId),
    viewerId: likerId,
    token: null,
    body: { clientMessageId: `story-like:${story.id}` },
    content: {
      fields: {
        kind: 'story_ref',
        text: '',
        story: {
          storyId: story.id,
          authorId: String(authorId),
          action: 'like',
          mediaType: story.mediaType ?? null,
          thumbnailUrl: story.thumbnailUrl ?? null,
          expiresAt: story.expiresAt ? new Date(story.expiresAt) : null,
        },
      },
      claimIds: [],
    },
    actor: { userId: String(likerId), displayName: liker?.displayName ?? null, username: liker?.username ?? null, avatarUrl: liker?.avatarUrl ?? null },
    push: false,
  });
  return { conversationId: String(member.conversationId), messageId: view.id, created };
};
