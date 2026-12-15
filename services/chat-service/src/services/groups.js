import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import mongoose from 'mongoose';

import { Conversation } from '../models/conversation.model.js';
import { GroupJoinRequest } from '../models/groupJoin.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { Report } from '../models/report.model.js';
import { GENERAL_TOPIC_NAME, Topic } from '../models/topic.model.js';
import { emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { blobDelete, blobPut } from '../utils/blobStore.js';
import { PUBLIC_ROOT, publicUrl } from '../utils/storage.js';
import { conversationUpdated } from './events.js';
import { requireMember, toMessageView } from './messages.js';
import { CHAT_NOTIFICATION_TYPES, notify } from './notification.client.js';
import { getCatalogCategories, getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 4: groups.
 *
 * Roles: `admin` or `member`; any number of admins. Admins edit the group,
 * add and remove people (other admins included), make admins and delete the
 * group. There is no "dismiss as admin" — the design has none.
 *
 * Who can be added: your accepted connections, never anyone blocked either
 * way. People who cannot be added are reported back, not failed on.
 *
 * Leaving: the last admin of a group that still has others must name a new
 * admin in the same call (`leave { newAdminId }`); the last person out ends
 * the group. A removed or departed member loses the chat (it leaves their
 * inbox and its thread answers 404) — 14 Oct default, see the handoff doc.
 */

export const GROUP_NAME_MAX = 50;
export const GROUP_DESCRIPTION_MAX = 300;
// Members including you. None existed in the app; 256 chosen on 14 Oct.
export const MAX_GROUP_MEMBERS = 256;

export const isAdmin = (member) => member?.role === 'admin';

/** What this viewer may do to the group — the settings screen shows only these. */
const groupActions = (member) =>
  isAdmin(member)
    ? ['editInfo', 'changePhoto', 'addMembers', 'removeMembers', 'makeAdmin', 'deleteGroup', 'leave', 'report', 'mute', 'inviteLink', 'invitePeople', 'joinRequests']
    : ['leave', 'report', 'mute'];

/** What this viewer may do to one member row. */
const memberActions = (viewer, row) => {
  if (row.userId === viewer.userId) return [];
  const actions = ['message', 'viewProfile'];
  if (isAdmin(viewer)) {
    if (!isAdmin(row)) actions.push('makeAdmin');
    actions.push('remove');
  }
  return actions;
};

export const groupNotFound = () => new ApiError(404, 'Group not found', undefined, 'GROUP_NOT_FOUND');

/** The caller's seat in a live group, or 404. */
export const loadGroup = async (conversationId, viewerId) => {
  if (!mongoose.isValidObjectId(conversationId)) throw groupNotFound();
  const conversation = await Conversation.findById(conversationId).lean();
  if (!conversation || conversation.kind !== 'group' || conversation.status !== 'active') throw groupNotFound();
  const member = await Member.findOne({ conversationId, userId: String(viewerId), leftAt: null }).lean();
  if (!member) throw groupNotFound();
  return { conversation, member };
};

export const requireAdmin = (member) => {
  if (!isAdmin(member)) throw new ApiError(403, 'Only admins can do this', undefined, 'ADMIN_ONLY');
};

export const activeMembers = (conversationId) => Member.find({ conversationId, leftAt: null }).lean();

const generalOf = (conversationId) => Topic.findOne({ conversationId, isGeneral: true }).lean();

export const nameOf = (profiles, userId) => profiles.get(String(userId))?.displayName ?? null;

/** A system line in General; never unread, never moves the chat in the inbox. */
export const systemLine = async (conversationId, type, data, memberIds) => {
  const general = await generalOf(conversationId);
  const message = (
    await Message.create({ conversationId, topicId: general._id, senderId: null, kind: 'system', text: '', system: { type, data } })
  ).toObject();
  emitToUsers(memberIds, 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null) });
  return message;
};

const resolveCategory = async (token, value) => {
  if (!value) return null;
  const categories = await getCatalogCategories(token);
  const found = categories.find((c) => c.id === String(value) || c.slug === String(value));
  if (!found) throw new ApiError(400, 'Unknown category', { category: 'not in the interest catalog' }, 'INVALID_CATEGORY');
  return found;
};

/**
 * Splits `userIds` into who may be added by `adderId` and who may not, with the
 * reason: NOT_CONNECTED, BLOCKED, ALREADY_MEMBER, SELF.
 */
const vetNewMembers = async (adderId, userIds, existingIds = new Set()) => {
  const ok = [];
  const skipped = [];
  for (const raw of [...new Set(userIds.map(String))]) {
    if (raw === String(adderId)) skipped.push({ userId: raw, reason: 'SELF' });
    else if (existingIds.has(raw)) skipped.push({ userId: raw, reason: 'ALREADY_MEMBER' });
    else {
      const rel = await getRelationship(adderId, raw);
      if (rel.blocked) skipped.push({ userId: raw, reason: 'BLOCKED' });
      else if (!rel.connected) skipped.push({ userId: raw, reason: 'NOT_CONNECTED' });
      else ok.push(raw);
    }
  }
  return { ok, skipped };
};

export const pushTo = (userIds, { actor, conversationId, preview }) => {
  for (const userId of userIds) {
    notify({
      userId,
      type: CHAT_NOTIFICATION_TYPES.groupActivity,
      actor,
      subject: { kind: 'conversation', id: String(conversationId), preview },
      deepLink: `/chat/${conversationId}`,
      groupKey: `chat:${conversationId}:members`,
    });
  }
};

export const actorCard = (profiles, userId) => {
  const p = profiles.get(String(userId));
  return { userId: String(userId), displayName: p?.displayName ?? null, username: p?.username ?? null, avatarUrl: p?.avatarUrl ?? null };
};

// --- view -------------------------------------------------------------------

/** Slice 8: the first few pending join requests and how many there are. */
const pendingJoinRequests = async (conversationId, token) => {
  const rows = await GroupJoinRequest.find({ conversationId, status: 'pending' }).sort({ createdAt: 1 }).limit(5).lean();
  const profiles = await getProfiles(token, rows.map((r) => r.userId));
  return {
    preview: rows.map((r) => {
      const p = profiles.get(r.userId);
      return { id: String(r._id), userId: r.userId, displayName: p?.displayName ?? null, username: p?.username ?? null, avatarUrl: p?.avatarUrl ?? null, hidden: Boolean(p?.hidden), via: r.via, status: r.status, createdAt: r.createdAt };
    }),
    count: await GroupJoinRequest.countDocuments({ conversationId, status: 'pending' }),
  };
};

const PREVIEW_MEMBERS = 8;

/**
 * Group info and settings, as this viewer sees it. `onlineCount` counts only
 * members the viewer may see online — their accepted connections with "Show
 * online status" on (13 Oct decision #11), so it is never more than that.
 */
export const getGroup = async ({ conversationId, viewerId, token }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  const members = await activeMembers(conversationId);
  const profiles = await getProfiles(token, members.map((m) => m.userId));
  const requests = isAdmin(member) ? await pendingJoinRequests(conversationId, token) : { preview: [], count: 0 };

  const ordered = [...members].sort(
    (a, b) => (isAdmin(b) - isAdmin(a)) || (a.userId === String(viewerId) ? -1 : 0) || new Date(a.joinedAt) - new Date(b.joinedAt)
  );
  const row = (m) => {
    const p = profiles.get(m.userId);
    return {
      userId: m.userId,
      displayName: p?.displayName ?? null,
      username: p?.username ?? null,
      avatarUrl: p?.avatarUrl ?? null,
      isOnline: Boolean(p?.isOnline),
      hidden: Boolean(p?.hidden),
      role: m.role,
      isMe: m.userId === String(viewerId),
      actions: memberActions(member, m),
    };
  };

  return {
    id: String(conversation._id),
    title: conversation.title,
    description: conversation.description ?? null,
    avatarUrl: publicUrl(conversation.avatarKey),
    groupType: conversation.groupType,
    category: conversation.category ?? null,
    createdAt: conversation.createdAt,
    createdBy: conversation.createdBy,
    memberCount: members.length,
    onlineCount: members.filter((m) => m.userId !== String(viewerId) && profiles.get(m.userId)?.isOnline).length,
    adminCount: members.filter(isAdmin).length,
    me: { role: member.role, muted: member.muted, joinedAt: member.joinedAt },
    actions: groupActions(member),
    membersPreview: ordered.slice(0, PREVIEW_MEMBERS).map(row),
    // Slice 8: pending join requests (admins only; first 5) and their count.
    joinRequests: isAdmin(member) ? requests.preview : [],
    joinRequestCount: isAdmin(member) ? requests.count : 0,
    hasInviteLink: Boolean(conversation.inviteLink),
    limits: { nameMax: GROUP_NAME_MAX, descriptionMax: GROUP_DESCRIPTION_MAX, maxMembers: MAX_GROUP_MEMBERS },
  };
};

/**
 * The members page: admins first, then by when they joined. `q` searches
 * names (one slice, no cursor — names live in user-service).
 */
export const listMembers = async ({ conversationId, viewerId, token, q, cursor, limit }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  const all = await Member.find({ conversationId, leftAt: null }).sort({ role: 1, joinedAt: 1, _id: 1 }).lean();

  let start = 0;
  if (cursor) {
    start = all.findIndex((m) => String(m._id) === String(cursor)) + 1;
    if (start <= 0) throw new ApiError(400, 'Invalid cursor', { cursor: 'Invalid cursor' }, 'INVALID_CURSOR');
  }
  const window = q ? all : all.slice(start, start + limit + 1);
  const profiles = await getProfiles(token, window.map((m) => m.userId));

  let rows = window.map((m) => {
    const p = profiles.get(m.userId);
    return {
      memberId: String(m._id),
      userId: m.userId,
      displayName: p?.displayName ?? null,
      username: p?.username ?? null,
      avatarUrl: p?.avatarUrl ?? null,
      isOnline: Boolean(p?.isOnline),
      hidden: Boolean(p?.hidden),
      role: m.role,
      isMe: m.userId === String(viewerId),
      actions: memberActions(member, m),
    };
  });

  if (q) {
    const needle = q.toLowerCase();
    rows = rows.filter((r) => [r.displayName, r.username].some((v) => v && v.toLowerCase().includes(needle))).slice(0, limit);
    return { members: rows, nextCursor: null, total: all.length };
  }
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { members: page, nextCursor: hasMore ? page[page.length - 1].memberId : null, total: all.length };
};

// --- create -----------------------------------------------------------------

export const createGroup = async ({ viewerId, token, body }) => {
  const category = await resolveCategory(token, body.category);
  const { ok, skipped } = await vetNewMembers(viewerId, body.memberIds);
  if (!ok.length) {
    throw new ApiError(400, 'Add at least one of your connections', { skipped }, 'NO_VALID_MEMBERS');
  }
  if (ok.length + 1 > MAX_GROUP_MEMBERS) {
    throw new ApiError(400, `A group can have at most ${MAX_GROUP_MEMBERS} members`, { maxMembers: MAX_GROUP_MEMBERS }, 'GROUP_FULL');
  }

  const now = new Date();
  const conversation = await Conversation.create({
    kind: 'group',
    title: body.name,
    description: body.description || null,
    groupType: body.groupType ?? 'private',
    category,
    createdBy: String(viewerId),
    memberCount: ok.length + 1,
    lastMessageAt: now,
  });
  const general = await Topic.create({ conversationId: conversation._id, name: GENERAL_TOPIC_NAME, isGeneral: true, order: 0, createdBy: String(viewerId) });
  await Member.insertMany([
    { conversationId: conversation._id, userId: String(viewerId), kind: 'group', role: 'admin', category, lastMessageAt: now, lastReadAt: now, lastDeliveredAt: now, muted: Boolean(body.muted) },
    ...ok.map((userId) => ({ conversationId: conversation._id, userId, kind: 'group', role: 'member', category, lastMessageAt: now })),
  ]);

  const memberIds = [String(viewerId), ...ok];
  const profiles = await getProfiles(token, memberIds);
  const line = await Message.create({
    conversationId: conversation._id,
    topicId: general._id,
    senderId: null,
    kind: 'system',
    text: '',
    system: { type: 'group_created', data: { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) }, title: conversation.title } },
    createdAt: now,
  });
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { lastMessage: { messageId: line._id, kind: 'system', text: `${nameOf(profiles, viewerId) ?? 'Someone'} created the group`, senderId: null, senderName: null, createdAt: now } } }
  );

  conversationUpdated(memberIds, conversation._id, 'created');
  pushTo(ok, { actor: actorCard(profiles, viewerId), conversationId: conversation._id, preview: `Added you to ${conversation.title}` });

  return { group: await getGroup({ conversationId: conversation._id, viewerId, token }), skipped };
};

// --- edit -------------------------------------------------------------------

export const updateGroup = async ({ conversationId, viewerId, token, body }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);

  const set = {};
  if (body.name !== undefined && body.name !== conversation.title) set.title = body.name;
  if (body.description !== undefined) set.description = body.description || null;
  if (body.groupType !== undefined) set.groupType = body.groupType;
  if (body.category !== undefined) {
    set.category = await resolveCategory(token, body.category);
  }
  if (!Object.keys(set).length) return getGroup({ conversationId, viewerId, token });

  await Conversation.updateOne({ _id: conversationId }, { $set: set });
  if (set.category !== undefined) await Member.updateMany({ conversationId }, { $set: { category: set.category } });

  const memberIds = (await activeMembers(conversationId)).map((m) => m.userId);
  if (set.title) {
    const profiles = await getProfiles(token, [viewerId]);
    await systemLine(conversationId, 'group_renamed', { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) }, from: conversation.title, to: set.title }, memberIds);
  }
  conversationUpdated(memberIds, conversationId, 'settings');
  return getGroup({ conversationId, viewerId, token });
};

export const setGroupPhoto = async ({ conversationId, viewerId, token, file }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  if (!file) throw new ApiError(400, 'Send the photo in a field named "photo"', undefined, 'VALIDATION_FAILED');

  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' }[file.mimetype] ?? 'jpg';
  const key = `images/group-${conversationId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  await fs.writeFile(path.join(PUBLIC_ROOT, key), file.buffer);
  await blobPut({ key, buffer: file.buffer });
  await Conversation.updateOne({ _id: conversationId }, { $set: { avatarKey: key } });
  if (conversation.avatarKey) {
    await fs.unlink(path.join(PUBLIC_ROOT, conversation.avatarKey)).catch(() => {});
    await blobDelete({ key: conversation.avatarKey }).catch(() => {});
  }

  const memberIds = (await activeMembers(conversationId)).map((m) => m.userId);
  const profiles = await getProfiles(token, [viewerId]);
  await systemLine(conversationId, 'group_photo_changed', { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) } }, memberIds);
  conversationUpdated(memberIds, conversationId, 'settings');
  return getGroup({ conversationId, viewerId, token });
};

// --- members ----------------------------------------------------------------

export const addMembers = async ({ conversationId, viewerId, token, userIds }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);

  const current = await activeMembers(conversationId);
  const { ok, skipped } = await vetNewMembers(viewerId, userIds, new Set(current.map((m) => m.userId)));
  if (current.length + ok.length > MAX_GROUP_MEMBERS) {
    throw new ApiError(400, `A group can have at most ${MAX_GROUP_MEMBERS} members`, { maxMembers: MAX_GROUP_MEMBERS }, 'GROUP_FULL');
  }

  const now = new Date();
  for (const userId of ok) {
    // Someone who left before comes back on their old row, history from now.
    await Member.updateOne(
      { conversationId, userId },
      {
        $set: { leftAt: null, role: 'member', joinedAt: now, kind: 'group', category: conversation.category ?? null, lastMessageAt: conversation.lastMessageAt ?? now, clearedAt: now, hidden: false, unreadCount: 0, topicUnread: {} },
        $setOnInsert: { conversationId, userId },
      },
      { upsert: true }
    );
  }
  if (ok.length) {
    const memberCount = current.length + ok.length;
    await Conversation.updateOne({ _id: conversationId }, { $set: { memberCount } });
    const profiles = await getProfiles(token, [viewerId, ...ok]);
    const allIds = [...current.map((m) => m.userId), ...ok];
    await systemLine(
      conversationId,
      'member_added',
      { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) }, users: ok.map((id) => ({ userId: id, name: nameOf(profiles, id) })) },
      allIds
    );
    emitToUsers(allIds, 'member.added', { conversationId: String(conversationId), userIds: ok, by: String(viewerId) });
    conversationUpdated(allIds, conversationId, 'members');
    pushTo(ok, { actor: actorCard(profiles, viewerId), conversationId, preview: `Added you to ${conversation.title}` });
  }
  return { added: ok, skipped };
};

const departure = async ({ conversationId, userId, type, by, token, remaining }) => {
  await Member.updateOne({ conversationId, userId }, { $set: { leftAt: new Date(), pinned: false } });
  await Conversation.updateOne({ _id: conversationId }, { $set: { memberCount: remaining.length } });
  const profiles = await getProfiles(token, [userId, ...(by ? [by] : [])]);
  const data = { user: { userId, name: nameOf(profiles, userId) }, ...(by ? { by: { userId: by, name: nameOf(profiles, by) } } : {}) };
  await systemLine(conversationId, type, data, remaining);
  emitToUsers([...remaining, userId], 'member.removed', { conversationId: String(conversationId), userId, userIds: [userId], by: by ?? null, reason: type === 'member_left' ? 'left' : 'removed' });
  conversationUpdated(remaining, conversationId, 'members');
  // The person who went: drop the row.
  conversationUpdated([userId], conversationId, type === 'member_left' ? 'left' : 'removed');
};

export const removeMember = async ({ conversationId, viewerId, token, userId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  if (String(userId) === String(viewerId)) {
    throw new ApiError(400, 'Use leave to leave the group', undefined, 'USE_LEAVE');
  }
  const target = await Member.findOne({ conversationId, userId: String(userId), leftAt: null }).lean();
  if (!target) throw new ApiError(404, 'Not a member', undefined, 'MEMBER_NOT_FOUND');

  const remaining = (await activeMembers(conversationId)).map((m) => m.userId).filter((id) => id !== String(userId));
  await departure({ conversationId, userId: String(userId), type: 'member_removed', by: String(viewerId), token, remaining });
  return { removed: String(userId), memberCount: remaining.length };
};

export const makeAdmin = async ({ conversationId, viewerId, token, userId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const target = await Member.findOne({ conversationId, userId: String(userId), leftAt: null }).lean();
  if (!target) throw new ApiError(404, 'Not a member', undefined, 'MEMBER_NOT_FOUND');
  if (isAdmin(target)) return { userId: String(userId), role: 'admin' };

  await Member.updateOne({ _id: target._id }, { $set: { role: 'admin' } });
  const memberIds = (await activeMembers(conversationId)).map((m) => m.userId);
  const profiles = await getProfiles(token, [viewerId, userId]);
  await systemLine(conversationId, 'admin_added', { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) }, user: { userId: String(userId), name: nameOf(profiles, userId) } }, memberIds);
  conversationUpdated(memberIds, conversationId, 'members');
  return { userId: String(userId), role: 'admin' };
};

/**
 * Dismiss as admin. Any admin may dismiss another admin, or step down
 * themselves, as long as one admin stays.
 */
export const removeAdmin = async ({ conversationId, viewerId, token, userId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const target = await Member.findOne({ conversationId, userId: String(userId), leftAt: null }).lean();
  if (!target) throw new ApiError(404, 'Not a member', undefined, 'MEMBER_NOT_FOUND');
  if (!isAdmin(target)) return { userId: String(userId), role: 'member' };

  const members = await activeMembers(conversationId);
  if (members.filter(isAdmin).length < 2) {
    throw new ApiError(409, 'A group needs at least one admin', undefined, 'LAST_ADMIN');
  }

  await Member.updateOne({ _id: target._id }, { $set: { role: 'member' } });
  const memberIds = members.map((m) => m.userId);
  const profiles = await getProfiles(token, [viewerId, userId]);
  await systemLine(conversationId, 'admin_removed', { by: { userId: String(viewerId), name: nameOf(profiles, viewerId) }, user: { userId: String(userId), name: nameOf(profiles, userId) } }, memberIds);
  conversationUpdated(memberIds, conversationId, 'members');
  return { userId: String(userId), role: 'member' };
};

/**
 * Leaving. The last admin with others still in must hand over in the same
 * call, so there is never a moment with no admin and nothing to undo if they
 * change their mind. The last person out ends the group.
 */
export const leaveGroup = async ({ conversationId, viewerId, token, newAdminId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  const members = await activeMembers(conversationId);
  const others = members.filter((m) => m.userId !== String(viewerId));

  if (!others.length) {
    await deleteGroupInternal(conversationId, [String(viewerId)]);
    return { left: true, groupDeleted: true };
  }

  const otherAdmins = others.filter(isAdmin);
  if (isAdmin(member) && !otherAdmins.length) {
    if (!newAdminId) {
      throw new ApiError(
        400,
        'Choose a new admin before leaving',
        { candidates: others.map((m) => m.userId) },
        'NEW_ADMIN_REQUIRED'
      );
    }
    if (!others.some((m) => m.userId === String(newAdminId))) {
      throw new ApiError(400, 'The new admin must be a member', undefined, 'MEMBER_NOT_FOUND');
    }
    await makeAdmin({ conversationId, viewerId, token, userId: newAdminId });
  }

  await departure({ conversationId, userId: String(viewerId), type: 'member_left', by: null, token, remaining: others.map((m) => m.userId) });
  return { left: true, groupDeleted: false, newAdminId: newAdminId ?? null };
};

const deleteGroupInternal = async (conversationId, memberIds) => {
  await Conversation.updateOne({ _id: conversationId }, { $set: { status: 'deleted', memberCount: 0 } });
  await Member.updateMany({ conversationId, leftAt: null }, { $set: { leftAt: new Date() } });
  conversationUpdated(memberIds, conversationId, 'deleted');
};

/** Admins only. Every member loses the chat. */
export const deleteGroup = async ({ conversationId, viewerId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const memberIds = (await activeMembers(conversationId)).map((m) => m.userId);
  await deleteGroupInternal(conversationId, memberIds);
  return { deleted: true };
};

export const reportGroup = async ({ conversationId, viewerId, reason, details }) => {
  await loadGroup(conversationId, viewerId);
  await Report.findOneAndUpdate(
    { kind: 'group', conversationId, targetUserId: null, reporterId: String(viewerId), status: 'open' },
    { $set: { reason, details: details || null } },
    { upsert: true }
  );
  return { reported: true };
};

// --- mute (any chat) --------------------------------------------------------

/**
 * Mute a whole chat for yourself: on / off (13 Oct decision #4). Used by group
 * settings now and by 1:1 settings in slice 5. Nobody else learns of it.
 */
export const setConversationMuted = async ({ conversationId, viewerId, muted }) => {
  const member = await requireMember(conversationId, viewerId);
  await Member.updateOne({ _id: member._id }, { $set: { muted } });
  conversationUpdated([viewerId], conversationId, 'muted');
  return { muted };
};

/**
 * GET /internal/users/{userId}/groups — the "Groups" tab of a hotspot's Invite
 * people screen (from hotspot-service).
 *
 * Plain groups the person is still in, with every current member's id, so the
 * host can invite a whole group in one go. Hotspot chats are left out: those are
 * a hotspot's own crowd, not a group the host keeps. Biggest first is not useful
 * here — the groups the person talks in are — so most recent message first.
 */
export const listGroupsForUser = async ({ userId, limit = 50 }) => {
  const mine = await Member.find({ userId: String(userId), leftAt: null }).select('conversationId').lean();
  if (!mine.length) return [];
  const groups = await Conversation.find({
    _id: { $in: mine.map((m) => m.conversationId) },
    kind: 'group',
    status: { $ne: 'deleted' },
  })
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(limit)
    .select('title avatarKey memberCount lastMessageAt')
    .lean();
  const members = await Member.find({ conversationId: { $in: groups.map((g) => g._id) }, leftAt: null })
    .select('conversationId userId')
    .lean();
  const byGroup = new Map(groups.map((g) => [String(g._id), []]));
  for (const m of members) byGroup.get(String(m.conversationId))?.push(m.userId);
  return groups.map((g) => ({
    id: String(g._id),
    title: g.title ?? null,
    avatarUrl: publicUrl(g.avatarKey),
    memberCount: byGroup.get(String(g._id)).length,
    memberIds: byGroup.get(String(g._id)),
  }));
};
