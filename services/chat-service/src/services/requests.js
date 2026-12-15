import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { Report } from '../models/report.model.js';
import { Topic } from '../models/topic.model.js';
import { emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { conversationUpdated } from './events.js';
import { requireMember, toMessageView } from './messages.js';
import { endCallsOnBlock } from './calls.js';
import { forget, getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 5: message requests, chat housekeeping, and blocks as chat sees them.
 *
 * Requests (13 Oct decisions, kept 14 Oct):
 *   accept    both sides `accepted`; a system line "accepted · read receipts
 *             on"; receipts work from here on
 *   decline   silent. Gone from the receiver's Requests; the sender still
 *             sees "Delivered" and is held to one message. Anything the sender
 *             writes later — even after withdrawing and asking again — goes
 *             nowhere, until they connect or the receiver accepts after all.
 *   withdraw  ("Unsend") by the sender, any time before accept: the request
 *             and its message are gone from both sides.
 */

const directPair = async (conversationId, viewerId) => {
  const member = await requireMember(conversationId, viewerId);
  if (member.kind !== 'direct') {
    throw new ApiError(400, 'Only a 1:1 chat can do this', undefined, 'NOT_A_DIRECT_CHAT');
  }
  const conversation = await Conversation.findById(conversationId).lean();
  const peer = await Member.findOne({ conversationId, userId: member.peerId }).lean();
  return { member, conversation, peer };
};

const generalOf = (conversationId) => Topic.findOne({ conversationId, isGeneral: true }).lean();

// --- requests ---------------------------------------------------------------

export const acceptRequest = async ({ conversationId, viewerId, token }) => {
  const { member, peer } = await directPair(conversationId, viewerId);
  if (member.requestState !== 'pending_in') {
    throw new ApiError(409, 'There is no request to accept', { requestState: member.requestState }, 'NOT_A_REQUEST');
  }
  if ((await getRelationship(viewerId, peer.userId)).blocked) {
    throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');
  }

  await Member.updateMany({ conversationId }, { $set: { requestState: 'accepted', hidden: false } });
  await Conversation.updateOne({ _id: conversationId }, { $set: { requestDeclinedAt: null, requestDeclinedBy: null } });

  const general = await generalOf(conversationId);
  const profiles = await getProfiles(token, [viewerId]);
  const line = (
    await Message.create({
      conversationId,
      topicId: general._id,
      senderId: null,
      kind: 'system',
      text: '',
      system: { type: 'request_accepted', data: { by: { userId: String(viewerId), name: profiles.get(String(viewerId))?.displayName ?? null } } },
    })
  ).toObject();
  const both = [String(viewerId), peer.userId];
  emitToUsers(both, 'message.new', { conversationId: String(conversationId), message: toMessageView(line, null) });
  conversationUpdated(both, conversationId, 'request_accepted');
  return { requestState: 'accepted' };
};

/** Silent: only the receiver's side changes. Deleting a request is the same thing. */
export const declineRequest = async ({ conversationId, viewerId }) => {
  const { member } = await directPair(conversationId, viewerId);
  if (member.requestState !== 'pending_in') {
    throw new ApiError(409, 'There is no request to decline', { requestState: member.requestState }, 'NOT_A_REQUEST');
  }
  await Member.updateOne({ _id: member._id }, { $set: { hidden: true, unreadCount: 0, topicUnread: {} } });
  await Conversation.updateOne({ _id: conversationId }, { $set: { requestDeclinedAt: new Date(), requestDeclinedBy: String(viewerId) } });
  conversationUpdated([viewerId], conversationId, 'request_declined');
  return { declined: true };
};

/** "Unsend": the sender takes the request back, from both sides. */
export const withdrawRequest = async ({ conversationId, viewerId }) => {
  const { member, peer } = await directPair(conversationId, viewerId);
  if (member.requestState !== 'pending_out') {
    throw new ApiError(409, 'There is no request of yours to withdraw', { requestState: member.requestState }, 'NOT_A_REQUEST');
  }
  const { deletedCount } = await Message.deleteMany({ conversationId });
  await Conversation.updateOne({ _id: conversationId }, { $set: { lastMessage: null, lastMessageAt: null } });
  // No last message: out of both inboxes until a new request goes out. The
  // decline mark (if any) stays — withdrawing does not reset it.
  await Member.updateMany(
    { conversationId },
    { $set: { lastMessageAt: null, unreadCount: 0, topicUnread: {}, lastReadAt: null, topicReadAt: {}, lastDeliveredAt: null } }
  );
  conversationUpdated([String(viewerId), peer.userId], conversationId, 'request_withdrawn');
  return { withdrawn: true, messagesRemoved: deletedCount };
};

// --- report a person --------------------------------------------------------

/**
 * Report the other person in a 1:1. From a request it also declines it, and
 * the request's message is attached for the moderator.
 */
export const reportPerson = async ({ conversationId, viewerId, reason, details }) => {
  const { member, peer } = await directPair(conversationId, viewerId);
  const firstMessage =
    member.requestState === 'pending_in'
      ? await Message.findOne({ conversationId, senderId: peer.userId }).sort({ createdAt: 1 }).lean()
      : null;
  await Report.findOneAndUpdate(
    { kind: 'user', conversationId, targetUserId: peer.userId, reporterId: String(viewerId), status: 'open' },
    {
      $set: {
        reason,
        details: [details, firstMessage ? `Request message: ${firstMessage.text}` : null].filter(Boolean).join('\n') || null,
      },
    },
    { upsert: true }
  );
  if (member.requestState === 'pending_in') await declineRequest({ conversationId, viewerId });
  return { reported: true, requestDeclined: member.requestState === 'pending_in' };
};

// --- archive, pin, delete ---------------------------------------------------

// The inbox's "pin to top" (13 Oct, limit chosen 14 Oct).
export const MAX_PINNED_CHATS = 3;

export const setArchived = async ({ conversationId, viewerId, archived }) => {
  const member = await requireMember(conversationId, viewerId);
  // Archiving takes a chat off the top: it cannot stay pinned in the archive.
  await Member.updateOne({ _id: member._id }, { $set: { archived, ...(archived ? { pinned: false, pinnedAt: null } : {}) } });
  conversationUpdated([viewerId], conversationId, archived ? 'archived' : 'unarchived');
  return { archived };
};

export const setPinned = async ({ conversationId, viewerId, pinned }) => {
  const member = await requireMember(conversationId, viewerId);
  if (pinned && !member.pinned) {
    if (member.archived) throw new ApiError(409, 'Unarchive the chat to pin it', undefined, 'CHAT_ARCHIVED');
    const count = await Member.countDocuments({ userId: String(viewerId), pinned: true, leftAt: null, hidden: false });
    if (count >= MAX_PINNED_CHATS) {
      throw new ApiError(409, `You can pin up to ${MAX_PINNED_CHATS} chats`, { maxPinned: MAX_PINNED_CHATS }, 'PIN_LIMIT_REACHED');
    }
  }
  await Member.updateOne({ _id: member._id }, { $set: { pinned, pinnedAt: pinned ? new Date() : null } });
  if (pinned && !member.pinned) {
    // Two pins at the same moment both pass the count: the later one goes back.
    const order = (await Member.find({ userId: String(viewerId), pinned: true, leftAt: null, hidden: false }).sort({ pinnedAt: 1, _id: 1 }).select('_id').lean()).map((m) => String(m._id));
    if (order.indexOf(String(member._id)) >= MAX_PINNED_CHATS) {
      await Member.updateOne({ _id: member._id }, { $set: { pinned: false, pinnedAt: null } });
      throw new ApiError(409, `You can pin up to ${MAX_PINNED_CHATS} chats`, { maxPinned: MAX_PINNED_CHATS }, 'PIN_LIMIT_REACHED');
    }
  }
  conversationUpdated([viewerId], conversationId, pinned ? 'pinned' : 'unpinned');
  return { pinned };
};

/**
 * "Delete chat", for me only and only for a 1:1 (a group is left instead).
 * Everything up to now is gone for me for good; the chat leaves my inbox and
 * comes back, empty, with the next message either of us sends. Deleting a
 * request I received is declining it.
 */
export const deleteChatForMe = async ({ conversationId, viewerId }) => {
  const member = await requireMember(conversationId, viewerId);
  if (member.kind !== 'direct') {
    throw new ApiError(400, 'Leave the group instead', undefined, 'USE_LEAVE');
  }
  if (member.requestState === 'pending_in') return { ...(await declineRequest({ conversationId, viewerId })), deleted: true };

  const now = new Date();
  await Member.updateOne(
    { _id: member._id },
    { $set: { clearedAt: now, hidden: true, unreadCount: 0, topicUnread: {}, pinned: false, pinnedAt: null, archived: false } }
  );
  conversationUpdated([viewerId], conversationId, 'deleted_for_me');
  return { deleted: true, clearedAt: now };
};

// --- blocks (from user-service) ---------------------------------------------

/**
 * user-service tells us a block was made or lifted. Drop both people's cached
 * rules and refresh their 1:1, if they have one. Enforcement itself happens on
 * every send (BLOCKED); this only makes it immediate and visible.
 */
export const onBlockChange = async ({ blockerId, blockedId, blocked }) => {
  forget(blockerId);
  forget(blockedId);
  const key = [String(blockerId), String(blockedId)].sort().join(':');
  const conversation = await Conversation.findOne({ directKey: key }).select('_id').lean();
  if (conversation) conversationUpdated([blockerId, blockedId], conversation._id, blocked ? 'blocked' : 'unblocked');
  // Slice 9: a 1:1 call between the two stops at once (endReason blocked).
  if (blocked) await endCallsOnBlock(blockerId, blockedId);
  return { ok: true, conversationId: conversation ? String(conversation._id) : null };
};

/** For the thread header: is this 1:1 blocked, and did I do it (and when)? */
export const blockStateOf = async (viewerId, peerId) => {
  const rel = await getRelationship(viewerId, peerId);
  return { blocked: Boolean(rel.blocked), byMe: Boolean(rel.blockedByMe), at: rel.blockedByMe ? rel.blockedAt ?? null : null };
};
