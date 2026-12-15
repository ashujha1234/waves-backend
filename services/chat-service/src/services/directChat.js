import { Conversation, directKeyFor } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { GENERAL_TOPIC_NAME, Topic } from '../models/topic.model.js';
import { ApiError } from '../utils/ApiError.js';
import { conversationUpdated } from './events.js';
import { getInterestCategories, getPrivacy, getProfiles, getRelationship } from './userService.client.js';

/**
 * Opening a 1:1 — New Chat, the profile's Message button, a member row's
 * Message. Same call from every entry point, and idempotent: a chat that
 * already exists comes back as it is.
 *
 * A new chat stays out of both inboxes until the first message (slice 2), so
 * opening someone and backing out leaves nothing behind.
 *
 * Who may start one, checked only when the chat is new:
 *
 *   either side blocked              403 BLOCKED
 *   their messagesFrom = nobody      403 MESSAGES_RESTRICTED
 *   their messagesFrom = connections
 *     and we are not connected       403 MESSAGES_RESTRICTED
 *   connected                        accepted on both sides
 *   otherwise                        a request: pending_out for me,
 *                                    pending_in for them
 */

/**
 * The chip a 1:1 sits under, for one viewer: the first of the viewer's own
 * interests that the other person shares; failing that, the other person's
 * first interest; failing that, none (the row shows under All only).
 */
export const pickCategory = (mine, theirs) => {
  const theirIds = new Set(theirs.map((category) => category.id));
  return mine.find((category) => theirIds.has(category.id)) ?? theirs[0] ?? null;
};

const assertMayStart = async (viewerId, otherId) => {
  const relationship = await getRelationship(viewerId, otherId);
  if (relationship.blocked) {
    throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');
  }

  const privacy = await getPrivacy(otherId);
  if (privacy.messagesFrom === 'nobody' || (privacy.messagesFrom === 'connections' && !relationship.connected)) {
    throw new ApiError(
      403,
      'This person only accepts messages from ' + (privacy.messagesFrom === 'nobody' ? 'nobody' : 'their connections'),
      { messagesFrom: privacy.messagesFrom },
      'MESSAGES_RESTRICTED'
    );
  }

  return relationship;
};

const create = async ({ viewerId, otherId, connected }) => {
  const [mine, theirs] = await Promise.all([getInterestCategories(viewerId), getInterestCategories(otherId)]);

  const conversation = await Conversation.create({
    kind: 'direct',
    directKey: directKeyFor(viewerId, otherId),
    createdBy: viewerId,
    memberCount: 2,
  });

  await Promise.all([
    Member.insertMany([
      {
        conversationId: conversation._id,
        userId: viewerId,
        kind: 'direct',
        peerId: otherId,
        requestState: connected ? 'accepted' : 'pending_out',
        category: pickCategory(mine, theirs),
      },
      {
        conversationId: conversation._id,
        userId: otherId,
        kind: 'direct',
        peerId: viewerId,
        requestState: connected ? 'accepted' : 'pending_in',
        category: pickCategory(theirs, mine),
      },
    ]),
    Topic.create({ conversationId: conversation._id, name: GENERAL_TOPIC_NAME, isGeneral: true, order: 0, createdBy: viewerId }),
  ]);

  return conversation;
};

/**
 * Two people who became connected after a request was sent: the request is
 * moot, so both sides turn accepted. (Accepting a request explicitly is
 * slice 5; this covers the connection being accepted instead.)
 */
const upgradeIfConnected = async (conversationId, viewerId, otherId) => {
  const relationship = await getRelationship(viewerId, otherId);
  if (!relationship.connected) return;
  const { modifiedCount } = await Member.updateMany(
    { conversationId, requestState: { $in: ['pending_in', 'pending_out'] } },
    { $set: { requestState: 'accepted', hidden: false } }
  );
  if (modifiedCount) {
    await Conversation.updateOne({ _id: conversationId }, { $set: { requestDeclinedAt: null, requestDeclinedBy: null } });
  }
  if (modifiedCount) conversationUpdated([viewerId, otherId], conversationId, 'request_accepted');
};

/**
 * Slice 6b: the same for a service acting on a user's behalf (a story like
 * from feed-service), with no user token. Only between connections — a
 * story is only ever seen by them — so it never makes a request.
 */
export const openDirectInternal = async ({ viewerId, otherId }) => {
  if (String(viewerId) === String(otherId)) {
    throw new ApiError(400, 'You cannot start a chat with yourself', undefined, 'CANNOT_MESSAGE_SELF');
  }
  const existing = await Conversation.findOne({ directKey: directKeyFor(viewerId, otherId) }).select('_id').lean();
  if (existing) {
    await upgradeIfConnected(existing._id, viewerId, otherId);
    return { member: await Member.findOne({ conversationId: existing._id, userId: viewerId }).lean(), created: false };
  }
  const relationship = await assertMayStart(viewerId, otherId);
  if (!relationship.connected) throw new ApiError(403, 'Not connected', undefined, 'NOT_CONNECTED');
  try {
    const conversation = await create({ viewerId, otherId, connected: true });
    return { member: await Member.findOne({ conversationId: conversation._id, userId: viewerId }).lean(), created: true };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const winner = await Conversation.findOne({ directKey: directKeyFor(viewerId, otherId) }).select('_id').lean();
    return { member: await Member.findOne({ conversationId: winner._id, userId: viewerId }).lean(), created: false };
  }
};

/** `{ member, created }` — the caller's Member row, and whether it is new. */
export const openDirect = async ({ viewerId, otherId, token }) => {
  if (String(viewerId) === String(otherId)) {
    throw new ApiError(400, 'You cannot start a chat with yourself', undefined, 'CANNOT_MESSAGE_SELF');
  }

  const existing = await Conversation.findOne({ directKey: directKeyFor(viewerId, otherId) }).select('_id').lean();
  if (existing) {
    const pending = await Member.exists({ conversationId: existing._id, requestState: { $ne: 'accepted' } });
    if (pending) await upgradeIfConnected(existing._id, viewerId, otherId);
    return { member: await Member.findOne({ conversationId: existing._id, userId: viewerId }).lean(), created: false };
  }

  // The person has to exist and not be deleted. A blocked one comes back as a
  // placeholder too, but the block check below gives that its own code.
  const profile = (await getProfiles(token, [otherId])).get(String(otherId));
  if (!profile || profile.deleted) {
    throw new ApiError(404, 'User not found', undefined, 'USER_NOT_FOUND');
  }

  const relationship = await assertMayStart(viewerId, otherId);

  try {
    const conversation = await create({ viewerId, otherId, connected: relationship.connected });
    return { member: await Member.findOne({ conversationId: conversation._id, userId: viewerId }).lean(), created: true };
  } catch (error) {
    // Both sides opened the chat at the same moment: theirs won the unique
    // directKey, so read it rather than fail.
    if (error?.code !== 11000) throw error;
    // Its Member rows may land a moment after the conversation, so look twice.
    const winner = await Conversation.findOne({ directKey: directKeyFor(viewerId, otherId) }).select('_id').lean();
    let member = await Member.findOne({ conversationId: winner._id, userId: viewerId }).lean();
    if (!member) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      member = await Member.findOne({ conversationId: winner._id, userId: viewerId }).lean();
    }
    if (!member) throw new ApiError(409, 'The chat is being created, try again', undefined, 'CONFLICT');
    return { member, created: false };
  }
};
