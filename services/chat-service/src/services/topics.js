import mongoose from 'mongoose';

import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { MAX_TOPICS_PER_CONVERSATION, Topic } from '../models/topic.model.js';
import { emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { isReadOnly } from '../utils/readOnly.js';
import { requireMember, resolveTopic, toMessageView } from './messages.js';
import { CHAT_NOTIFICATION_TYPES, notify } from './notification.client.js';
import { getProfiles } from './userService.client.js';

/**
 * Slice 3: topics beyond General.
 *
 * Who may do what (chat_message_model.dart:62-74, 13 Oct decision #12):
 *
 *                      1:1            group                  hotspot
 *   create             either person  admins                 the host
 *   rename / close     either person  its creator, admins    its creator, the host
 *   mute (for me)      anyone         anyone                 anyone
 *
 * General is never renamed or closed. A request that has not been accepted is
 * not a chat yet, so nobody in it may make topics. Every topic in a list
 * carries `actions[]` — what this viewer may do to it — so the app shows only
 * the buttons that will work instead of copying these rules.
 */

const isManager = (member) => member.role === 'admin' || member.role === 'host';

const mayCreate = (conversation, member) =>
  conversation.kind === 'direct' ? member.requestState === 'accepted' : isManager(member);

const mayManage = (conversation, member, topic) => {
  if (topic.isGeneral) return false;
  if (conversation.kind === 'direct') return member.requestState === 'accepted';
  return isManager(member) || topic.createdBy === member.userId;
};

const actionsFor = (conversation, member, topic) => {
  const actions = [];
  if (mayManage(conversation, member, topic)) {
    actions.push('rename', topic.closed ? 'reopen' : 'close');
  }
  actions.push(member.topicMuted?.[String(topic._id)] ? 'unmute' : 'mute');
  return actions;
};

/** One topic as this viewer sees it. */
export const toTopicView = (topic, conversation, member) => ({
  id: String(topic._id),
  name: topic.name,
  description: topic.description ?? null,
  isGeneral: topic.isGeneral,
  closed: topic.closed,
  order: topic.order,
  createdBy: topic.createdBy,
  notifyMembers: topic.notifyMembers !== false,
  unreadCount: member.topicUnread?.[String(topic._id)] ?? 0,
  muted: Boolean(member.topicMuted?.[String(topic._id)]),
  actions: actionsFor(conversation, member, topic),
});

/** The same topic without the per-viewer fields — what socket events carry. */
const sharedView = (topic) => ({
  id: String(topic._id),
  name: topic.name,
  description: topic.description ?? null,
  isGeneral: topic.isGeneral,
  closed: topic.closed,
  order: topic.order,
  createdBy: topic.createdBy,
});

const loadContext = async (conversationId, viewerId) => {
  const member = await requireMember(conversationId, viewerId);
  const conversation = await Conversation.findById(conversationId).lean();
  if (!conversation || conversation.status !== 'active') {
    throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
  }
  return { member, conversation };
};

const memberIdsOf = async (conversationId) =>
  (await Member.find({ conversationId, leftAt: null }).select('userId').lean()).map((m) => m.userId);

const nameTaken = async (conversationId, name, exceptId) =>
  Topic.exists({
    conversationId,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
  });

/**
 * A system line in the thread. Never unread, never moves the chat in the
 * inbox; reaches open threads live through `message.new`. `data.by` names who
 * did it, so the app can word "You created…" or "Rohit created…".
 */
const writeSystemLine = async ({ conversationId, topicId, type, data, memberIds }) => {
  const message = (
    await Message.create({ conversationId, topicId, senderId: null, kind: 'system', text: '', system: { type, data } })
  ).toObject();
  emitToUsers(memberIds, 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null) });
  return message;
};

const actorOf = async (token, userId) => {
  const profile = (await getProfiles(token, [userId])).get(String(userId));
  return { userId: String(userId), name: profile?.displayName ?? null, profile };
};

// --- list -------------------------------------------------------------------

/** The topics row: General first, then in the order they were made. */
export const listTopics = async ({ conversationId, viewerId }) => {
  const { member, conversation } = await loadContext(conversationId, viewerId);
  const topics = await Topic.find({ conversationId }).sort({ order: 1, createdAt: 1 }).lean();
  return {
    topics: topics.map((topic) => toTopicView(topic, conversation, member)),
    canCreate: mayCreate(conversation, member),
    maxTopics: MAX_TOPICS_PER_CONVERSATION,
  };
};

// --- create -----------------------------------------------------------------

export const createTopic = async ({ conversationId, viewerId, token, body }) => {
  const { member, conversation } = await loadContext(conversationId, viewerId);
  if (isReadOnly(conversation)) throw new ApiError(403, 'This chat is read-only', undefined, 'READ_ONLY');
  if (conversation.kind === 'direct' && member.requestState !== 'accepted') {
    throw new ApiError(403, 'Topics open once the request is accepted', undefined, 'REQUEST_NOT_ACCEPTED');
  }
  if (!mayCreate(conversation, member)) {
    throw new ApiError(403, 'Only admins can create topics in this group', undefined, 'ADMIN_ONLY');
  }

  const count = await Topic.countDocuments({ conversationId });
  if (count >= MAX_TOPICS_PER_CONVERSATION) {
    throw new ApiError(
      409,
      `A chat can have at most ${MAX_TOPICS_PER_CONVERSATION} topics`,
      { maxTopics: MAX_TOPICS_PER_CONVERSATION },
      'TOPIC_LIMIT_REACHED'
    );
  }
  if (await nameTaken(conversationId, body.name)) {
    throw new ApiError(409, 'A topic with this name already exists', { name: body.name }, 'TOPIC_NAME_TAKEN');
  }

  const last = await Topic.findOne({ conversationId }).sort({ order: -1 }).select('order').lean();
  const topic = (
    await Topic.create({
      conversationId,
      name: body.name,
      description: body.description || null,
      order: (last?.order ?? 0) + 1,
      createdBy: String(viewerId),
      notifyMembers: body.notifyMembers !== false,
    })
  ).toObject();

  /**
   * Two creates at the same moment both pass the limit and name checks
   * above. Of the topics now here, the oldest win: this one goes back if it
   * is past the limit or another topic got its name first.
   */
  const now = await Topic.find({ conversationId }).sort({ createdAt: 1, _id: 1 }).select('_id name').lean();
  const rank = now.findIndex((t) => String(t._id) === String(topic._id));
  const sameName = now.findIndex((t) => t.name.toLowerCase() === topic.name.toLowerCase());
  if (rank >= MAX_TOPICS_PER_CONVERSATION || sameName < rank) {
    await Topic.deleteOne({ _id: topic._id });
    if (rank >= MAX_TOPICS_PER_CONVERSATION) {
      throw new ApiError(409, `A chat can have at most ${MAX_TOPICS_PER_CONVERSATION} topics`, { maxTopics: MAX_TOPICS_PER_CONVERSATION }, 'TOPIC_LIMIT_REACHED');
    }
    throw new ApiError(409, 'A topic with this name already exists', { name: body.name }, 'TOPIC_NAME_TAKEN');
  }

  const memberIds = await memberIdsOf(conversationId);
  const actor = await actorOf(token, viewerId);
  await writeSystemLine({
    conversationId,
    topicId: topic._id,
    type: 'topic_created',
    data: { by: { userId: actor.userId, name: actor.name }, topicName: topic.name },
    memberIds,
  });
  emitToUsers(memberIds, 'topic.created', { conversationId: String(conversationId), topic: sharedView(topic) });

  // "Notify members": one push each, except to people who muted the chat.
  if (topic.notifyMembers) {
    const others = await Member.find({ conversationId, userId: { $ne: String(viewerId) }, leftAt: null }).lean();
    for (const other of others) {
      if (other.muted) continue;
      notify({
        userId: other.userId,
        type: conversation.kind === 'direct' ? CHAT_NOTIFICATION_TYPES.newMessage : CHAT_NOTIFICATION_TYPES.groupActivity,
        actor: { userId: actor.userId, displayName: actor.name, username: actor.profile?.username ?? null, avatarUrl: actor.profile?.avatarUrl ?? null },
        subject: { kind: 'conversation', id: String(conversationId), preview: `New topic: ${topic.name}` },
        deepLink: `/chat/${conversationId}?topic=${topic._id}`,
        groupKey: `chat:${conversationId}:topic`,
      });
    }
  }

  return toTopicView(topic, conversation, member);
};

// --- rename, close, reopen --------------------------------------------------

const loadManagedTopic = async ({ conversationId, viewerId, topicId }) => {
  const { member, conversation } = await loadContext(conversationId, viewerId);
  const topic = await resolveTopic(conversationId, topicId);
  if (topic.isGeneral) {
    throw new ApiError(403, 'General cannot be renamed or closed', undefined, 'GENERAL_TOPIC_LOCKED');
  }
  if (!mayManage(conversation, member, topic)) {
    throw new ApiError(403, 'Only the topic creator or an admin can do this', undefined, 'ADMIN_ONLY');
  }
  return { member, conversation, topic };
};

export const updateTopic = async ({ conversationId, viewerId, token, topicId, body }) => {
  const { member, conversation, topic } = await loadManagedTopic({ conversationId, viewerId, topicId });

  const set = {};
  const renamed = body.name !== undefined && body.name !== topic.name;
  if (renamed) {
    if (await nameTaken(conversationId, body.name, topic._id)) {
      throw new ApiError(409, 'A topic with this name already exists', { name: body.name }, 'TOPIC_NAME_TAKEN');
    }
    set.name = body.name;
  }
  if (body.description !== undefined) set.description = body.description || null;
  // Same name and description: nothing to do, nothing to announce.
  if (!Object.keys(set).length) return toTopicView(topic, conversation, member);

  const updated = await Topic.findByIdAndUpdate(topic._id, { $set: set }, { new: true }).lean();
  const memberIds = await memberIdsOf(conversationId);
  if (renamed) {
    const actor = await actorOf(token, viewerId);
    await writeSystemLine({
      conversationId,
      topicId: topic._id,
      type: 'topic_renamed',
      data: { by: { userId: actor.userId, name: actor.name }, from: topic.name, to: updated.name },
      memberIds,
    });
  }
  emitToUsers(memberIds, 'topic.updated', {
    conversationId: String(conversationId),
    topic: sharedView(updated),
    reason: renamed ? 'renamed' : 'description',
  });
  return toTopicView(updated, conversation, member);
};

export const setTopicClosed = async ({ conversationId, viewerId, token, topicId, closed }) => {
  const { member, conversation, topic } = await loadManagedTopic({ conversationId, viewerId, topicId });
  if (topic.closed === closed) return toTopicView(topic, conversation, member);

  const updated = await Topic.findByIdAndUpdate(
    topic._id,
    { $set: { closed, closedBy: closed ? String(viewerId) : null, closedAt: closed ? new Date() : null } },
    { new: true }
  ).lean();

  const memberIds = await memberIdsOf(conversationId);
  const actor = await actorOf(token, viewerId);
  await writeSystemLine({
    conversationId,
    topicId: topic._id,
    type: closed ? 'topic_closed' : 'topic_reopened',
    data: { by: { userId: actor.userId, name: actor.name }, topicName: updated.name },
    memberIds,
  });
  emitToUsers(memberIds, 'topic.updated', {
    conversationId: String(conversationId),
    topic: sharedView(updated),
    reason: closed ? 'closed' : 'reopened',
  });
  return toTopicView(updated, conversation, member);
};

// --- mute -------------------------------------------------------------------

/** For this person only. Tells their other devices; nobody else learns of it. */
export const setTopicMuted = async ({ conversationId, viewerId, topicId, muted }) => {
  const { member, conversation } = await loadContext(conversationId, viewerId);
  if (!mongoose.isValidObjectId(topicId)) throw new ApiError(404, 'Topic not found', undefined, 'TOPIC_NOT_FOUND');
  const topic = await resolveTopic(conversationId, topicId);

  const key = `topicMuted.${topic._id}`;
  const updated = await Member.findByIdAndUpdate(
    member._id,
    muted ? { $set: { [key]: true } } : { $unset: { [key]: 1 } },
    { new: true }
  ).lean();

  emitToUsers([viewerId], 'topic.updated', {
    conversationId: String(conversationId),
    topic: sharedView(topic),
    reason: muted ? 'muted' : 'unmuted',
  });
  return toTopicView(topic, conversation, updated);
};
