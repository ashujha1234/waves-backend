import mongoose from 'mongoose';

import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { Topic } from '../models/topic.model.js';
import { emitToUser, emitToUsers, isConnected } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { cursorFilter, cursorFilterAsc, encodeCursor } from '../utils/cursor.js';
import { isReadOnly } from '../utils/readOnly.js';
import { claim } from './attachments.js';
import { buildContent, contentView, durationOf, previewOf, pushPreviewOf, quoteThumbKey, replyThumbUrl } from './content.js';
import { conversationUpdated } from './events.js';
import { fillTitles } from './links.js';
import { CHAT_NOTIFICATION_TYPES, notify } from './notification.client.js';
import { getOwnCard, getPrivacy, getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 2: sending, reading back, and the three ticks.
 *
 * Ticks come from two timestamps on each Member row (see
 * models/message.model.js): a message I sent is `delivered` once it is older
 * than the other person's `lastDeliveredAt`, `seen` once older than their
 * `lastReadAt`. Seen is shown only when both of us have read receipts on, and
 * never while either side is still an unaccepted request.
 */

export const PREVIEW_CHARS = 160;

const notFound = () => new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');

/** The caller's seat, or 404 — a conversation you are not in does not exist for you. */
export const requireMember = async (conversationId, userId) => {
  if (!mongoose.isValidObjectId(conversationId)) throw notFound();
  const member = await Member.findOne({ conversationId, userId: String(userId), leftAt: null }).lean();
  if (!member) throw notFound();
  return member;
};

/** The topic asked for, or General when none was. */
export const resolveTopic = async (conversationId, topicId) => {
  if (topicId && !mongoose.isValidObjectId(topicId)) {
    throw new ApiError(404, 'Topic not found', undefined, 'TOPIC_NOT_FOUND');
  }
  const topic = await Topic.findOne(
    topicId ? { _id: topicId, conversationId } : { conversationId, isGeneral: true }
  ).lean();
  if (!topic) throw new ApiError(404, 'Topic not found', undefined, 'TOPIC_NOT_FOUND');
  return topic;
};

/**
 * Whether `viewer` may see `other`'s read receipts (and the reverse — the rule
 * is symmetric): both have the setting on, and neither seat is an unaccepted
 * request.
 */
export const receiptsVisible = async (viewerMember, otherMember) => {
  if (!otherMember) return false;
  if (viewerMember.requestState === 'pending_in' || otherMember.requestState === 'pending_in') return false;
  try {
    const [mine, theirs] = await Promise.all([getPrivacy(viewerMember.userId), getPrivacy(otherMember.userId)]);
    return mine.readReceipts !== false && theirs.readReceipts !== false;
  } catch {
    // Not knowing the setting: show less, not more.
    return false;
  }
};

const statusOf = (message, viewerId, receipts) => {
  if (String(message.senderId) !== String(viewerId)) return null;
  const at = new Date(message.createdAt);
  if (receipts.readUpTo && at <= new Date(receipts.readUpTo)) return 'seen';
  if (receipts.deliveredUpTo && at <= new Date(receipts.deliveredUpTo)) return 'delivered';
  return 'sent';
};

/** `[{ emoji, count }]`, most used first — what the pill under a bubble draws. */
export const reactionSummary = (reactions = []) => {
  const counts = new Map();
  for (const r of reactions) counts.set(r.emoji, (counts.get(r.emoji) ?? 0) + 1);
  return [...counts].map(([emoji, count]) => ({ emoji, count })).sort((a, b) => b.count - a.count);
};

/** A person's card over a bubble: `{ userId, displayName, avatarUrl, hidden }`. */
const senderCard = (userId, profile) => ({
  userId: String(userId),
  displayName: profile?.displayName ?? null,
  avatarUrl: profile?.avatarUrl ?? null,
  // Blocked either way, or deleted: draw a placeholder.
  hidden: Boolean(profile?.hidden),
});

/**
 * Cards for everyone who sent, or is quoted in, these messages — one profile
 * lookup per page. A Map of userId → card.
 */
export const sendersFor = async (token, messages) => {
  const ids = new Set();
  for (const m of messages) {
    if (m.senderId) ids.add(String(m.senderId));
    if (m.replyTo?.senderId) ids.add(String(m.replyTo.senderId));
  }
  const cards = new Map();
  if (!ids.size || !token) return cards;
  const profiles = await getProfiles(token, [...ids]);
  for (const id of ids) cards.set(id, senderCard(id, profiles.get(id)));
  return cards;
};

const replyView = (replyTo, senders) =>
  replyTo
    ? {
        messageId: String(replyTo.messageId),
        senderId: replyTo.senderId,
        senderName: senders?.get(String(replyTo.senderId))?.displayName ?? replyTo.senderName ?? null,
        kind: replyTo.kind,
        preview: replyTo.preview,
        // Slice 6b: a photo, or a video's frame, to draw in the quote.
        thumbnailUrl: replyThumbUrl(replyTo),
      }
    : null;

/**
 * One message as a viewer sees it. `extra` carries what a page looked up once
 * for all its messages: `senders` (Map from sendersFor) and `pinnedIds` (Set
 * of the topic's pinned message ids). Without them `sender` is null and
 * `pinned` false — socket events and older callers.
 */
export const toMessageView = (message, viewerId, receipts = {}, extra = {}) => ({
  id: String(message._id),
  conversationId: String(message.conversationId),
  topicId: String(message.topicId),
  clientMessageId: message.clientMessageId ?? null,
  kind: message.kind,
  text: message.text,
  senderId: message.senderId,
  // Slice 6a: the name and avatar over every bubble, 1:1 included.
  sender: message.senderId ? extra.senders?.get(String(message.senderId)) ?? null : null,
  isMine: viewerId ? String(message.senderId) === String(viewerId) : false,
  // Only on your own messages: sent | delivered | seen.
  status: viewerId ? statusOf(message, viewerId, receipts) : null,
  system: message.system ?? null,
  replyTo: replyView(message.replyTo, extra.senders),
  forwarded: Boolean(message.forwarded),
  reactions: reactionSummary(message.reactions),
  myReaction: viewerId ? message.reactions?.find((r) => r.userId === String(viewerId))?.emoji ?? null : null,
  starred: viewerId ? Boolean(message.starredBy?.includes(String(viewerId))) : false,
  pinned: Boolean(extra.pinnedIds?.has(String(message._id))),
  // Slice 6b: attachments, location, poll, story, links (empty / null when none).
  ...contentView(message, viewerId),
  // #65: null until the sender edits it.
  editedAt: message.editedAt ?? null,
  createdAt: message.createdAt,
});

/** The other seats in a conversation (left ones excluded). */
export const othersOf = (conversationId, userId) =>
  Member.find({ conversationId, userId: { $ne: String(userId) }, leftAt: null }).lean();

const earliest = (dates) => {
  if (!dates.length || dates.some((d) => !d)) return null;
  return dates.reduce((min, d) => (new Date(d) < new Date(min) ? d : min));
};

/**
 * How far everyone else has got, as this viewer may know it — the point up to
 * which the viewer's own messages are delivered / seen.
 *
 * 1:1: the other person's two pointers. Group (slice 4): a message is
 * delivered once it reached **every** other member, and seen once every member
 * whose receipts the viewer may see has read it — members with read receipts
 * off are left out of "seen" rather than holding it back for ever. "Seen by"
 * lists who exactly (GET …/messages/{id}/seen-by).
 */
/**
 * How far a member has read in one topic. Rows written before per-topic
 * pointers existed have no map at all and fall back to their chat-wide
 * pointer; a row with a map but no entry for this topic has not read it.
 */
export const topicReadOf = (member, topicId) => {
  if (!member.topicReadAt) return member.lastReadAt ?? null;
  return member.topicReadAt[String(topicId)] ?? null;
};

/**
 * Seen is per topic, so it needs the topic: the messages on a page all share
 * one. Without a topic only `deliveredUpTo` is meaningful.
 */
export const receiptsFor = async (viewerMember, others, topicId = null) => {
  if (!others.length) return { deliveredUpTo: null, readUpTo: null };
  let readUpTo = null;
  if (topicId) {
    const visible = [];
    for (const other of others) if (await receiptsVisible(viewerMember, other)) visible.push(other);
    readUpTo = visible.length ? earliest(visible.map((o) => topicReadOf(o, topicId))) : null;
  }
  return { deliveredUpTo: earliest(others.map((o) => o.lastDeliveredAt)), readUpTo };
};

/** `receiptsFor` from the point of view of `userId` in a conversation. */
const receiptsOf = async (conversationId, userId, topicId = null) => {
  const [viewer, others] = await Promise.all([
    Member.findOne({ conversationId, userId: String(userId), leftAt: null }).lean(),
    othersOf(conversationId, userId),
  ]);
  return viewer ? receiptsFor(viewer, others, topicId) : { deliveredUpTo: null, readUpTo: null };
};

// --- delivered --------------------------------------------------------------

/**
 * Marks everything up to now delivered to `userId` in the given conversations
 * and tells the senders. Called when the person opens a thread and when their
 * socket connects — the two moments a phone has demonstrably received them.
 */
export const markDelivered = async (userId, conversationIds) => {
  if (!conversationIds.length) return;
  const now = new Date();
  const stale = await Member.find({
    userId: String(userId),
    conversationId: { $in: conversationIds },
    leftAt: null,
    lastMessageAt: { $ne: null },
    $or: [{ lastDeliveredAt: null }, { $expr: { $lt: ['$lastDeliveredAt', '$lastMessageAt'] } }],
  })
    .select('conversationId')
    .lean();
  if (!stale.length) return;

  const ids = stale.map((m) => m.conversationId);
  await Member.updateMany({ userId: String(userId), conversationId: { $in: ids } }, { $set: { lastDeliveredAt: now } });

  const others = await Member.find({ conversationId: { $in: ids }, userId: { $ne: String(userId) }, leftAt: null })
    .select('conversationId userId')
    .lean();
  for (const other of others) {
    emitToUser(other.userId, 'receipt.delivered', {
      conversationId: String(other.conversationId),
      userId: String(userId),
      upTo: now.toISOString(),
      // What the recipient's ticks should show: everything up to here is
      // delivered (in a group, to everyone). Use this, not `upTo`.
      conversationUpTo: (await receiptsOf(other.conversationId, other.userId)).deliveredUpTo,
    });
  }
};

/** On socket connect: every chat with something unread is now on this phone. */
export const markDeliveredOnConnect = async (userId) => {
  const rows = await Member.find({ userId: String(userId), leftAt: null, unreadCount: { $gt: 0 } })
    .select('conversationId')
    .limit(200)
    .lean();
  await markDelivered(
    userId,
    rows.map((row) => row.conversationId)
  );
};

// --- send -------------------------------------------------------------------

/**
 * Who may write in a 1:1 right now. Checked on every send, not only when the
 * chat was opened, because blocks and settings change underneath a chat.
 */
const assertMaySendDirect = async (member, peer, conversationId) => {
  const relationship = await getRelationship(member.userId, peer.userId);
  if (relationship.blocked) throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');

  // Connected since the request went out (either way round): it is an
  // ordinary chat now.
  if (member.requestState !== 'accepted' && relationship.connected) {
    await Member.updateMany({ conversationId }, { $set: { requestState: 'accepted', hidden: false } });
    await Conversation.updateOne({ _id: conversationId }, { $set: { requestDeclinedAt: null, requestDeclinedBy: null } });
    return { upgraded: true };
  }

  // They wrote first and I have not accepted (slice 5 adds Accept).
  if (member.requestState === 'pending_in') {
    throw new ApiError(403, 'Accept the request to reply', undefined, 'REQUEST_NOT_ACCEPTED');
  }

  if (member.requestState === 'pending_out') {
    // One message until they accept.
    if (await Message.exists({ conversationId, senderId: member.userId })) {
      throw new ApiError(
        403,
        'You can send one message until they accept',
        { oneMessageUntilAccepted: true },
        'REQUEST_PENDING'
      );
    }
    // Their setting may have changed since the chat was opened.
    const privacy = await getPrivacy(peer.userId);
    if (privacy.messagesFrom === 'nobody' || privacy.messagesFrom === 'connections') {
      throw new ApiError(
        403,
        'This person is not accepting messages from you',
        { messagesFrom: privacy.messagesFrom },
        'MESSAGES_RESTRICTED'
      );
    }
  }
  return { upgraded: false };
};

export const messageNotFound = () => new ApiError(404, 'Message not found', undefined, 'MESSAGE_NOT_FOUND');

/** Whether this member may still see this message: not deleted for them, not before their "delete chat". */
export const visibleTo = (message, member) =>
  Boolean(message) &&
  !message.deletedFor?.includes(member.userId) &&
  !(member.clearedAt && new Date(message.createdAt) <= new Date(member.clearedAt));

/** The quote a reply carries, taken from a message the sender can see in the same chat. */
const replySnapshot = async (conversationId, member, messageId, token) => {
  if (!mongoose.isValidObjectId(messageId)) throw messageNotFound();
  const original = await Message.findOne({ _id: messageId, conversationId: member.conversationId }).lean();
  if (!visibleTo(original, member)) throw messageNotFound();
  if (original.kind === 'system') {
    throw new ApiError(400, 'System lines cannot be replied to', { replyToMessageId: 'system line' }, 'SYSTEM_MESSAGE');
  }
  const profile = original.senderId ? (await getProfiles(token, [original.senderId])).get(String(original.senderId)) : null;
  return {
    messageId: original._id,
    senderId: original.senderId,
    senderName: profile?.displayName ?? null,
    kind: original.kind,
    preview: previewOf(original),
    thumbnailKey: quoteThumbKey(original),
  };
};

/**
 * `{ view, created }` — the message as the sender sees it, and whether it is new.
 *
 * `forward` (slice 6a) is the message being forwarded: its kind and content
 * are copied and the copy is labelled `forwarded`; `body.text` is ignored.
 *
 * Slice 6b: the body may carry attachmentIds, location, poll or story instead
 * of (or, for photos / videos / story replies, with) text — see content.js.
 * Internal callers (a story like from feed-service) pass `content` ready-made,
 * `actor` instead of a token's profile lookup, and `push: false` when the
 * person was already notified another way.
 */
export const sendMessage = async ({ conversationId, viewerId, token, body, forward = null, content = null, actor = null, push = true, supportAuthorId = null }) => {
  // The independent reads in one round trip (the DB is remote: each one is
  // tens of ms). Errors are still reported in the old order.
  const [memberR, conversationR, topicR, existingR, othersR] = await Promise.allSettled([
    requireMember(conversationId, viewerId),
    mongoose.isValidObjectId(conversationId) ? Conversation.findById(conversationId).lean() : null,
    resolveTopic(conversationId, body.topicId),
    body.clientMessageId
      ? Message.findOne({ conversationId, senderId: String(viewerId), clientMessageId: body.clientMessageId }).lean()
      : null,
    othersOf(conversationId, viewerId),
  ]);
  for (const r of [memberR, conversationR]) if (r.status === 'rejected') throw r.reason;
  const member = memberR.value;
  const conversation = conversationR.value;
  if (!conversation || conversation.status !== 'active') throw notFound();
  // Slice 8: a hotspot group is also read-only 24 h after the event ends.
  if (isReadOnly(conversation)) {
    throw new ApiError(403, 'This chat is read-only', undefined, 'READ_ONLY');
  }

  if (topicR.status === 'rejected') throw topicR.reason;
  const topic = topicR.value;
  if (topic.closed) throw new ApiError(403, 'This topic is closed', undefined, 'TOPIC_CLOSED');
  for (const r of [existingR, othersR]) if (r.status === 'rejected') throw r.reason;

  // A retry of something already saved: hand back the original.
  const existing = existingR.value;
  if (existing) return { view: toMessageView(existing, viewerId, await receiptsFor(member, othersR.value, existing.topicId)), created: false };

  const others = othersR.value;
  let upgraded = false;
  if (conversation.kind === 'direct') {
    if (others.length !== 1) throw notFound();
    ({ upgraded } = await assertMaySendDirect(member, others[0], conversationId));
  }

  const replyTo = body.replyToMessageId ? await replySnapshot(conversationId, member, body.replyToMessageId, token) : undefined;
  const { fields, claimIds } = content ?? (await buildContent({ body, viewerId, token, conversation, others, forward }));

  let message;
  try {
    message = (
      await Message.create({
        conversationId,
        topicId: topic._id,
        senderId: String(viewerId),
        ...(supportAuthorId ? { supportAuthorId: String(supportAuthorId) } : {}),
        ...fields,
        links: fields.links?.length ? fields.links : undefined,
        clientMessageId: body.clientMessageId,
        replyTo,
        forwarded: forward ? true : undefined,
      })
    ).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await Message.findOne({ conversationId, senderId: String(viewerId), clientMessageId: body.clientMessageId }).lean();
    return { view: toMessageView(existing, viewerId, await receiptsFor(member, others, existing.topicId)), created: false };
  }

  /**
   * "One message until they accept" checked again after the insert: two
   * first messages sent at the same moment both pass the check above. The
   * earliest stays; the others are taken back before anyone hears of them.
   */
  if (conversation.kind === 'direct' && member.requestState === 'pending_out' && !upgraded) {
    const firsts = await Message.find({ conversationId, senderId: String(viewerId), kind: { $ne: 'system' } })
      .sort({ createdAt: 1, _id: 1 })
      .limit(2)
      .select('_id')
      .lean();
    if (firsts.length > 1 && String(firsts[0]._id) !== String(message._id)) {
      await Message.deleteOne({ _id: message._id });
      throw new ApiError(403, 'You can send one message until they accept', { oneMessageUntilAccepted: true }, 'REQUEST_PENDING');
    }
  }

  if (claimIds?.length) await claim(claimIds, message._id);
  fillTitles(message._id, message.links);

  const at = message.createdAt;
  /**
   * The receiver declined this request earlier (slice 5). Decline is silent,
   * so the sender's message is saved and looks delivered to them — but it
   * reaches nobody: no unread, no inbox row, no event, no push.
   */
  const silent =
    conversation.kind === 'direct' && Boolean(conversation.requestDeclinedAt) && member.requestState === 'pending_out' && !upgraded;
  const sender = actor ?? (await getOwnCard(token, viewerId));
  // Support chats: an agent (role admin seat) always speaks as "Chum Support".
  const supportAgentSend = conversation.kind === 'support' && member.role === 'admin';
  const support = conversation.kind === 'support' ? await import('./support.js') : null;
  const senderName = supportAgentSend ? support.SUPPORT_NAME : (sender?.displayName ?? null);
  const extra = { senders: new Map([[String(viewerId), { ...senderCard(viewerId, sender), role: member.role }]]) };
  if (supportAgentSend) support.maskAgents(extra.senders);

  await Promise.all([
    // Only if nothing newer got there first: sends that finish out of order
    // (a burst) must not leave an older message as the preview.
    Conversation.updateOne(
      { _id: conversationId, $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: at } }] },
      {
        $set: {
          lastMessage: {
            messageId: message._id,
            kind: message.kind,
            text: previewOf(message),
            senderId: String(viewerId),
            senderName,
            durationMs: durationOf(message),
            createdAt: at,
          },
          lastMessageAt: at,
        },
      }
    ),
    // My own message counts as read and received by me.
    Member.updateOne(
      { _id: member._id },
      {
        $max: { lastMessageAt: at, lastReadAt: at, lastDeliveredAt: at, [`topicReadAt.${topic._id}`]: at },
        $set: { lastReadMessageId: message._id, hidden: false },
      }
    ),
    silent
      ? // Only the sender's "Delivered" — nothing the receiver can see.
        Member.updateMany({ conversationId, userId: { $ne: String(viewerId) } }, { $max: { lastDeliveredAt: at } })
      : Member.updateMany(
          { conversationId, userId: { $ne: String(viewerId) }, leftAt: null },
          {
            $inc: { unreadCount: 1, [`topicUnread.${topic._id}`]: 1 },
            $max: { lastMessageAt: at },
            $set: { hidden: false },
          }
        ),
    // A new message pulls an archived chat back to the inbox — unless it is
    // muted, which is why someone archived and muted it (13 Oct audit).
    silent
      ? null
      : Member.updateMany(
          { conversationId, userId: { $ne: String(viewerId) }, leftAt: null, archived: true, muted: false },
          { $set: { archived: false } }
        ),
  ]);

  if (silent) {
    emitToUsers([String(viewerId)], 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null, {}, extra) });
    conversationUpdated([viewerId], conversationId, 'message');
    const receipts = await receiptsFor(member, await othersOf(conversationId, viewerId), topic._id);
    return { view: toMessageView(message, viewerId, receipts, extra), created: true };
  }

  // Delivered at once to anyone with the app open.
  const connected = await Promise.all(others.map((other) => isConnected(other.userId)));
  const online = others.filter((_, i) => connected[i]);
  if (online.length) {
    await Member.updateMany({ _id: { $in: online.map((o) => o._id) } }, { $max: { lastDeliveredAt: at } });
  }

  const memberIds = [String(viewerId), ...others.map((o) => o.userId)];
  emitToUsers(memberIds, 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null, {}, extra) });
  // The sender's ticks, after the online members were marked: in a 1:1 this
  // is delivered at once if they are online; in a group only once all are.
  // (The rows read above, with that mark applied — no second read.)
  const onlineIds = new Set(online.map((o) => String(o._id)));
  const receipts = await receiptsFor(
    member,
    others.map((o) => (onlineIds.has(String(o._id)) ? { ...o, lastDeliveredAt: at } : o)),
    topic._id
  );
  for (const other of online) {
    emitToUser(viewerId, 'receipt.delivered', {
      conversationId: String(conversationId),
      userId: other.userId,
      upTo: at.toISOString(),
      conversationUpTo: receipts.deliveredUpTo,
    });
  }
  conversationUpdated(memberIds, conversationId, upgraded ? 'request_accepted' : 'message');

  // Push, except to muted seats. Each kind has its own Settings toggle: a
  // request's first message → "Message requests", a group or hotspot message →
  // "Group activity" (off by default, so busy groups do not flood the bell),
  // a 1:1 → "New messages".
  const pushType = (other) =>
    other.requestState === 'pending_in'
      ? CHAT_NOTIFICATION_TYPES.messageRequest
      : conversation.kind === 'direct' || conversation.kind === 'support'
        ? CHAT_NOTIFICATION_TYPES.newMessage
        : CHAT_NOTIFICATION_TYPES.groupActivity;
  for (const other of push ? others : []) {
    if (other.muted || other.topicMuted?.[String(topic._id)]) continue;
    notify({
      userId: other.userId,
      type: pushType(other),
      actor: supportAgentSend
        ? { userId: null, displayName: senderName, username: null, avatarUrl: null }
        : { userId: String(viewerId), displayName: senderName, username: sender?.username ?? null, avatarUrl: sender?.avatarUrl ?? null },
      subject: { kind: 'conversation', id: String(conversationId), preview: pushPreviewOf(message) },
      deepLink: conversation.kind === 'support' ? (supportAgentSend ? '/support/chat' : `/support/inbox/${conversationId}`) : `/chat/${conversationId}`,
      groupKey: `chat:${conversationId}`,
      // "3 new messages in College Squad" (D6): the group's name; the count is
      // the row's eventCount, kept by notification-service.
      meta: conversation.kind === 'direct' || conversation.kind === 'support' ? null : { groupName: conversation.title ?? null },
    });
  }

  // Support chats: move the ticket along (opens SP-…, reopens, in progress).
  if (support) await support.afterSupportMessage({ conversationId, message, viewerId });

  return { view: toMessageView(message, viewerId, receipts, extra), created: true };
};

// --- read back --------------------------------------------------------------

/** What every read of a thread filters on for this viewer: their chat, their "delete chat", their deletes. */
export const visibleClauses = (member) => [
  { conversationId: new mongoose.Types.ObjectId(String(member.conversationId)) },
  member.clearedAt ? { createdAt: { $gt: member.clearedAt } } : {},
  { deletedFor: { $ne: member.userId } },
];

const and = (clauses) => ({ $and: clauses.filter((clause) => Object.keys(clause).length) });

export const pinnedIdsOf = (topic) => new Set((topic.pins ?? []).map((p) => String(p.messageId)));

/**
 * The shared tail of every thread read: one profile lookup for the page, the
 * topic's pins, and the slice-2 `receipts` / group `senders` fields.
 */
export const threadPage = async ({ member, token, topic, page, receipts }) => {
  const senders = await sendersFor(token, page);
  // Slice 8: the sender's role in this chat — the "Host" badge in a hotspot
  // group, admins in a group. Left people keep the role they had.
  if (senders.size) {
    const roles = await Member.find({ conversationId: member.conversationId, userId: { $in: [...senders.keys()] } }).select('userId role').lean();
    for (const r of roles) if (senders.has(r.userId)) senders.set(r.userId, { ...senders.get(r.userId), role: r.role });
    if (member.kind === 'support') (await import('./support.js')).maskAgents(senders);
  }
  const extra = { senders, pinnedIds: pinnedIdsOf(topic) };

  // Slice 4's map, kept for older readers: groups only, without the viewer.
  let legacySenders;
  if (member.kind !== 'direct' && token) {
    legacySenders = {};
    for (const m of page) {
      const id = m.senderId && String(m.senderId);
      if (!id || id === member.userId || !senders.has(id)) continue;
      const { displayName, avatarUrl, hidden } = senders.get(id);
      legacySenders[id] = { displayName, avatarUrl, hidden };
    }
  }

  return {
    topic: { id: String(topic._id), name: topic.name, isGeneral: topic.isGeneral, closed: topic.closed },
    messages: page.map((message) => toMessageView(message, member.userId, receipts, extra)),
    receipts: { deliveredUpTo: receipts.deliveredUpTo, readUpTo: receipts.readUpTo },
    ...(legacySenders ? { senders: legacySenders } : {}),
  };
};

/**
 * A page of one topic, newest first. Opening a thread also marks it delivered.
 *
 * `after` (slice 6a) reads the other way — the `limit` messages just newer than
 * that cursor, for scrolling down after a jump to an old message (see
 * `messagesAround`). The page is still newest first; `newerCursor` continues it
 * and is null once the newest message is in.
 */
export const listMessages = async ({ conversationId, viewerId, token, topicId, cursor, after, limit }) => {
  const member = await requireMember(conversationId, viewerId);
  const topic = await resolveTopic(conversationId, topicId);
  if (cursor && after) {
    throw new ApiError(400, 'Send cursor or after, not both', { after: 'not with cursor' }, 'VALIDATION_FAILED');
  }

  const base = [...visibleClauses(member), { topicId: topic._id }];
  let page;
  let nextCursor = null;
  let newerCursor = null;
  if (after) {
    const rows = await Message.find(and([...base, cursorFilterAsc(after)])).sort({ createdAt: 1, _id: 1 }).limit(limit + 1).lean();
    const hasNewer = rows.length > limit;
    page = (hasNewer ? rows.slice(0, limit) : rows).reverse();
    newerCursor = hasNewer ? encodeCursor(page[0]) : null;
  } else {
    const rows = await Message.find(and([...base, cursorFilter(cursor)])).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean();
    const hasMore = rows.length > limit;
    page = hasMore ? rows.slice(0, limit) : rows;
    nextCursor = hasMore ? encodeCursor(page[page.length - 1]) : null;
  }

  await markDelivered(viewerId, [member.conversationId]);
  const receipts = await receiptsFor(member, await othersOf(conversationId, viewerId), topic._id);
  const { messages, ...rest } = await threadPage({ member, token, topic, page, receipts });

  // The topic's pin bar, in order (GET …/topics/{topicId}/pins has the messages).
  const pinnedMessageIds = [...pinnedIdsOf(topic)];
  return { topic: rest.topic, messages, nextCursor, newerCursor, pinnedMessageIds, receipts: rest.receipts, ...(rest.senders ? { senders: rest.senders } : {}) };
};

/**
 * "Seen by" for one of my messages in a group: who has read it, with the time
 * their read pointer reached it or later. Members with read receipts off, and
 * anyone blocked either way, are not listed — they count in neither list.
 */
export const seenBy = async ({ conversationId, viewerId, token, messageId }) => {
  const member = await requireMember(conversationId, viewerId);
  if (!mongoose.isValidObjectId(messageId)) throw new ApiError(404, 'Message not found', undefined, 'MESSAGE_NOT_FOUND');
  const message = await Message.findOne({ _id: messageId, conversationId: member.conversationId }).lean();
  if (!message) throw new ApiError(404, 'Message not found', undefined, 'MESSAGE_NOT_FOUND');
  if (message.senderId !== String(viewerId)) {
    throw new ApiError(403, 'Only the sender can see who read a message', undefined, 'NOT_YOUR_MESSAGE');
  }

  const others = await othersOf(conversationId, viewerId);
  const visible = [];
  for (const other of others) if (await receiptsVisible(member, other)) visible.push(other);
  const profiles = await getProfiles(token, visible.map((o) => o.userId));
  const shown = visible.filter((o) => !profiles.get(o.userId)?.hidden);

  const at = new Date(message.createdAt);
  // Support chat, seen by the user: every agent seat is one "Chum Support" (no admin id or name).
  const asSupport = member.kind === 'support' && member.role !== 'admin';
  const supportMod = asSupport ? await import('./support.js') : null;
  const person = (o, when) => {
    if (asSupport && o.role === 'admin') return { userId: supportMod.SUPPORT_SENDER_ID, displayName: supportMod.SUPPORT_NAME, avatarUrl: null, at: when };
    const p = profiles.get(o.userId);
    return { userId: o.userId, displayName: p?.displayName ?? null, avatarUrl: p?.avatarUrl ?? null, at: when };
  };
  const oneSupport = (list) => {
    if (!asSupport) return list;
    const agents = list.filter((x) => x.userId === supportMod.SUPPORT_SENDER_ID).sort((a, b) => new Date(a.at) - new Date(b.at));
    return [...list.filter((x) => x.userId !== supportMod.SUPPORT_SENDER_ID), ...agents.slice(0, 1)];
  };
  // Read is per topic: their pointer in this message's topic.
  const readAt = (o) => topicReadOf(o, message.topicId);
  return {
    seen: oneSupport(shown.filter((o) => readAt(o) && new Date(readAt(o)) >= at).map((o) => person(o, readAt(o)))),
    delivered: oneSupport(shown
      .filter((o) => (!readAt(o) || new Date(readAt(o)) < at) && o.lastDeliveredAt && new Date(o.lastDeliveredAt) >= at)
      .map((o) => person(o, o.lastDeliveredAt))),
    // Members who are left out because their receipts are off.
    hiddenCount: others.length - shown.length,
    memberCount: others.length,
  };
};

// --- read -------------------------------------------------------------------

/**
 * "I have read up to here." One topic when `topicId` is sent, every topic
 * otherwise. Unread is recounted from the messages rather than decremented,
 * so a lost update can never leave a badge stuck.
 */
export const markRead = async ({ conversationId, viewerId, topicId, upToMessageId }) => {
  const member = await requireMember(conversationId, viewerId);
  const convId = new mongoose.Types.ObjectId(String(conversationId));

  let topic = null;
  if (topicId) topic = await resolveTopic(conversationId, topicId);

  let upTo;
  if (upToMessageId) {
    if (!mongoose.isValidObjectId(upToMessageId)) throw new ApiError(404, 'Message not found', undefined, 'MESSAGE_NOT_FOUND');
    upTo = await Message.findOne({ _id: upToMessageId, conversationId: convId }).lean();
    if (!upTo) throw new ApiError(404, 'Message not found', undefined, 'MESSAGE_NOT_FOUND');
  } else {
    upTo = await Message.findOne({ conversationId: convId, ...(topic ? { topicId: topic._id } : {}) })
      .sort({ createdAt: -1, _id: -1 })
      .lean();
  }
  const at = upTo ? upTo.createdAt : new Date();

  // What is still unread after this, per topic.
  // Anything I cleared ("delete chat") never counts as unread again.
  const floor = member.clearedAt && new Date(member.clearedAt) > new Date(at) ? member.clearedAt : at;
  const remaining = await Message.aggregate([
    // System lines ("X created topic Y") are never unread.
    { $match: { conversationId: convId, senderId: { $ne: String(viewerId) }, kind: { $ne: 'system' }, deletedFor: { $ne: String(viewerId) }, createdAt: { $gt: floor } } },
    { $group: { _id: '$topicId', n: { $sum: 1 } } },
  ]);
  const left = new Map(remaining.map((row) => [String(row._id), row.n]));

  const current = new Map(Object.entries(member.topicUnread ?? {}));
  if (topic) {
    current.set(String(topic._id), left.get(String(topic._id)) ?? 0);
  } else {
    for (const key of current.keys()) current.set(key, left.get(key) ?? 0);
    for (const [key, n] of left) current.set(key, n);
  }
  const unreadCount = [...current.values()].reduce((sum, n) => sum + n, 0);

  const later = (a, b) => (!a || (b && new Date(b) > new Date(a)) ? b : a);
  const lastReadAt = later(member.lastReadAt, at);

  // Per-topic read pointers: only the topic read moves (every topic when no
  // topicId was sent). A row from before per-topic pointers starts from its
  // chat-wide pointer for every topic, so nothing it had read turns unseen.
  const allTopicIds = (await Topic.find({ conversationId: convId }).select('_id').lean()).map((t) => String(t._id));
  const readMap = new Map(Object.entries(member.topicReadAt ?? {}));
  if (!member.topicReadAt && member.lastReadAt) for (const id of allTopicIds) readMap.set(id, member.lastReadAt);
  const advanced = [];
  for (const id of topic ? [String(topic._id)] : allTopicIds) {
    const before = readMap.get(id);
    const after = later(before, at);
    if (!before || new Date(after) > new Date(before)) advanced.push(id);
    readMap.set(id, after);
  }

  await Member.updateOne(
    { _id: member._id },
    {
      $set: {
        topicUnread: Object.fromEntries(current),
        unreadCount,
        lastReadAt,
        topicReadAt: Object.fromEntries(readMap),
        lastDeliveredAt: later(member.lastDeliveredAt, at),
        ...(upTo && lastReadAt === at ? { lastReadMessageId: upTo._id } : {}),
      },
    }
  );

  // Tell the other side, one event per topic that moved — only where
  // receipts are visible both ways.
  const others = await othersOf(conversationId, viewerId);
  for (const other of others) {
    if (!(await receiptsVisible(member, other))) continue;
    for (const id of advanced) {
      emitToUser(other.userId, 'receipt.read', {
        conversationId: String(conversationId),
        userId: String(viewerId),
        topicId: id,
        upTo: new Date(readMap.get(id)).toISOString(),
        // The recipient's "seen" point in this topic: in a group, read by
        // everyone whose receipts they may see. Use this, not `upTo`, and only
        // for messages in this topic.
        conversationUpTo: (await receiptsOf(conversationId, other.userId, id)).readUpTo,
      });
    }
  }
  // My other devices: the badge changed.
  conversationUpdated([viewerId], conversationId, 'read');

  return {
    unreadCount,
    topicUnread: Object.fromEntries(current),
    readUpTo: topic ? readMap.get(String(topic._id)) : lastReadAt,
    topicReadAt: Object.fromEntries(readMap),
  };
};
