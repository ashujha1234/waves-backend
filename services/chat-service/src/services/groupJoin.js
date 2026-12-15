import crypto from 'node:crypto';

import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Conversation } from '../models/conversation.model.js';
import { GroupInvite, GroupJoinRequest } from '../models/groupJoin.model.js';
import { Member } from '../models/member.model.js';
import { emitToUser, emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { publicUrl } from '../utils/storage.js';
import { conversationUpdated } from './events.js';
import {
  MAX_GROUP_MEMBERS,
  activeMembers,
  actorCard,
  loadGroup,
  nameOf,
  requireAdmin,
  systemLine,
} from './groups.js';
import { CHAT_NOTIFICATION_TYPES, notify, resolveNotification, retractNotification } from './notification.client.js';
import { getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 8a: getting into a group other than being added.
 *
 *   invite link   admins make one (one active at a time; a new one replaces
 *                 it; revoke ends it). Opening it: an Open group joins you at
 *                 once (201); a Private one sends a join request (202) —
 *                 13 Oct decision #21.
 *   join request  admins approve or decline; every admin and the requester
 *                 hear `join_request.resolved`, so a second admin's list
 *                 updates.
 *   invite        an admin invites people by name (their connections); the
 *                 invitee gets `invite.new` and accepts or declines.
 *
 * Every way in ends in admit(): the same member row, system line, events and
 * member limit as "Add members" (slice 4).
 */

const CODE_ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => {
  const bytes = crypto.randomBytes(10);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
};

const linkView = (conversation) =>
  conversation.inviteLink
    ? {
        code: conversation.inviteLink.code,
        url: `${env.chat.inviteLinkBase}${conversation.inviteLink.code}`,
        deepLink: `${env.chat.deepLinkScheme}://g/${conversation.inviteLink.code}`,
        createdBy: conversation.inviteLink.createdBy,
        createdAt: conversation.inviteLink.createdAt,
        // What opening it does.
        joins: conversation.groupType === 'open' ? 'directly' : 'by_request',
      }
    : null;

const linkInvalid = () => new ApiError(404, 'This invite link is not valid any more', undefined, 'INVITE_LINK_INVALID');

const adminIdsOf = async (conversationId) =>
  (await Member.find({ conversationId, leftAt: null, role: 'admin' }).select('userId').lean()).map((m) => m.userId);

/**
 * Bell row + push for a group join event (24 Nov 2026). Each kind has its own
 * type, deep link and groupKey, so an invite, a join request and an "added
 * you" for the same group no longer collapse into one row. Fire and forget.
 */
const notifyGroup = (userIds, { type, actor, conversation, preview, deepLink, groupKey = null, meta = {}, subjectId = null }) => {
  for (const userId of userIds) {
    notify({
      userId,
      type,
      actor,
      subject: { kind: 'conversation', id: subjectId ?? String(conversation._id), preview },
      deepLink,
      groupKey,
      meta: { groupName: conversation.title, conversationId: String(conversation._id), ...meta },
    });
  }
};

/**
 * Seats `userId` in the group. `how`: link | invite | request. Refuses a full
 * group; a returning member comes back on their old row, history from now.
 */
const admit = async ({ conversation, userId, how, by = null, token }) => {
  const conversationId = conversation._id;
  const current = await activeMembers(conversationId);
  if (current.some((m) => m.userId === String(userId))) return { joined: false, alreadyMember: true };
  if (current.length + 1 > MAX_GROUP_MEMBERS) {
    throw new ApiError(400, `A group can have at most ${MAX_GROUP_MEMBERS} members`, { maxMembers: MAX_GROUP_MEMBERS }, 'GROUP_FULL');
  }
  const now = new Date();
  await Member.updateOne(
    { conversationId, userId: String(userId) },
    {
      $set: {
        leftAt: null,
        role: 'member',
        joinedAt: now,
        kind: 'group',
        category: conversation.category ?? null,
        lastMessageAt: conversation.lastMessageAt ?? now,
        clearedAt: now,
        hidden: false,
        unreadCount: 0,
        topicUnread: {},
      },
      $setOnInsert: { conversationId, userId: String(userId) },
    },
    { upsert: true }
  );
  const memberCount = await Member.countDocuments({ conversationId, leftAt: null });
  await Conversation.updateOne({ _id: conversationId }, { $set: { memberCount } });

  const profiles = await getProfiles(token, [userId, ...(by ? [by] : [])]);
  const allIds = [...current.map((m) => m.userId), String(userId)];
  await systemLine(
    conversationId,
    'member_joined',
    { user: { userId: String(userId), name: nameOf(profiles, userId) }, via: how, ...(by ? { by: { userId: by, name: nameOf(profiles, by) } } : {}) },
    allIds
  );
  emitToUsers(allIds, 'member.added', { conversationId: String(conversationId), userIds: [String(userId)], by: by ?? String(userId), via: how });
  conversationUpdated(allIds, conversationId, 'members');
  // A pending invite or request for the same person is settled by joining.
  await Promise.all([
    GroupInvite.updateMany({ conversationId, inviteeId: String(userId), status: 'pending' }, { $set: { status: 'accepted', resolvedAt: now } }),
    GroupJoinRequest.updateMany({ conversationId, userId: String(userId), status: 'pending' }, { $set: { status: 'approved', resolvedAt: now, resolvedBy: by } }),
  ]);
  return { joined: true, memberCount };
};

// --- invite link ----------------------------------------------------------------

/** The active link (admins), or null. */
export const getInviteLink = async ({ conversationId, viewerId }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  return { link: linkView(conversation), groupType: conversation.groupType };
};

/** A new link; the old one stops working. */
export const createInviteLink = async ({ conversationId, viewerId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const updated = await Conversation.findOneAndUpdate(
        { _id: conversationId },
        { $set: { inviteLink: { code: newCode(), createdBy: String(viewerId), createdAt: new Date() } } },
        { new: true }
      ).lean();
      conversationUpdated(await adminIdsOf(conversationId), conversationId, 'invite_link');
      return { link: linkView(updated), groupType: updated.groupType };
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }
  throw new ApiError(500, 'Could not make a link, try again');
};

export const revokeInviteLink = async ({ conversationId, viewerId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  await Conversation.updateOne({ _id: conversationId }, { $set: { inviteLink: null } });
  conversationUpdated(await adminIdsOf(conversationId), conversationId, 'invite_link');
  return { link: null, revoked: true };
};

const groupByCode = async (code) => {
  if (typeof code !== 'string' || !/^[A-Za-z0-9]{6,20}$/.test(code)) throw linkInvalid();
  const conversation = await Conversation.findOne({ 'inviteLink.code': code, kind: 'group', status: 'active' }).lean();
  if (!conversation) throw linkInvalid();
  return conversation;
};

/** What someone sees before joining: the join-link preview. */
export const previewByCode = async ({ code, viewerId }) => {
  const conversation = await groupByCode(code);
  const [member, request] = await Promise.all([
    Member.findOne({ conversationId: conversation._id, userId: String(viewerId), leftAt: null }).lean(),
    GroupJoinRequest.findOne({ conversationId: conversation._id, userId: String(viewerId), status: 'pending' }).lean(),
  ]);
  return {
    conversationId: String(conversation._id),
    title: conversation.title,
    description: conversation.description ?? null,
    avatarUrl: publicUrl(conversation.avatarKey),
    category: conversation.category ?? null,
    groupType: conversation.groupType,
    memberCount: conversation.memberCount,
    // What the button does: open (join) / join (request) / opened (already in) / requested (waiting).
    state: member ? 'member' : request ? 'requested' : conversation.groupType === 'open' ? 'can_join' : 'can_request',
    requestId: request ? String(request._id) : null,
  };
};

/**
 * The same preview for nobody in particular — the gateway's `/g/<code>` web
 * page, opened in a browser with no token (slice 10). Only an active link
 * answers (a revoked or replaced code is LINK_INVALID); no member list, no
 * description, no viewer state.
 */
export const publicPreviewByCode = async ({ code }) => {
  const conversation = await groupByCode(code);
  return {
    title: conversation.title,
    avatarUrl: publicUrl(conversation.avatarKey),
    groupType: conversation.groupType,
    memberCount: conversation.memberCount,
  };
};

/** Opening the link: join (Open, 201), request (Private, 202), or already in (200). */
export const joinByCode = async ({ code, viewerId, token }) => {
  const conversation = await groupByCode(code);
  const existing = await Member.findOne({ conversationId: conversation._id, userId: String(viewerId), leftAt: null }).lean();
  if (existing) return { status: 200, data: { conversationId: String(conversation._id), state: 'member' } };

  if (conversation.groupType === 'open') {
    await admit({ conversation, userId: viewerId, how: 'link', token });
    return { status: 201, data: { conversationId: String(conversation._id), state: 'member' } };
  }

  let request;
  try {
    request = (await GroupJoinRequest.create({ conversationId: conversation._id, userId: String(viewerId), via: 'link' })).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    request = await GroupJoinRequest.findOne({ conversationId: conversation._id, userId: String(viewerId), status: 'pending' }).lean();
    return { status: 202, data: { conversationId: String(conversation._id), state: 'requested', requestId: String(request._id) } };
  }
  const admins = await adminIdsOf(conversation._id);
  const profiles = await getProfiles(token, [viewerId]);
  const view = await requestView(request, profiles);
  emitToUsers(admins, 'join_request.new', { conversationId: String(conversation._id), request: view });
  notifyGroup(admins, {
    type: CHAT_NOTIFICATION_TYPES.groupJoinRequest,
    actor: actorCard(profiles, viewerId),
    conversation,
    preview: `Wants to join ${conversation.title}`,
    // 24 Nov decision: Approve / Reject sit on the bell row itself; a push tap
    // opens the bell list. One row per request (no groupKey) so each has its
    // own buttons; subject.id = the request, so it can be resolved / retracted.
    deepLink: '/notifications',
    subjectId: String(request._id),
    meta: { requestId: String(request._id) },
  });
  return { status: 202, data: { conversationId: String(conversation._id), state: 'requested', requestId: String(request._id) } };
};

/** Marks the viewer's pending request withdrawn; admins and the requester hear it. */
const withdraw = async (filter, viewerId) => {
  const request = await GroupJoinRequest.findOneAndUpdate(
    { ...filter, userId: String(viewerId), status: 'pending' },
    { $set: { status: 'withdrawn', resolvedAt: new Date(), resolvedBy: String(viewerId) } },
    { new: true }
  ).lean();
  if (!request) throw new ApiError(404, 'No pending request', undefined, 'JOIN_REQUEST_NOT_FOUND');
  emitToUsers([...(await adminIdsOf(request.conversationId)), String(viewerId)], 'join_request.resolved', {
    conversationId: String(request.conversationId),
    requestId: String(request._id),
    status: 'withdrawn',
    resolvedBy: String(viewerId),
  });
  // Nothing left to approve: take the row back from every admin's bell.
  for (const adminId of await adminIdsOf(request.conversationId)) {
    retractNotification({ userId: adminId, type: CHAT_NOTIFICATION_TYPES.groupJoinRequest, subjectId: String(request._id) });
  }
  return { withdrawn: true, requestId: String(request._id), conversationId: String(request.conversationId) };
};

/** The requester takes their request back, from the invite link. */
export const withdrawByCode = async ({ code, viewerId }) => {
  const conversation = await groupByCode(code);
  return withdraw({ conversationId: conversation._id }, viewerId);
};

/**
 * The requester takes their request back by its id — from "My join requests",
 * so it still works after the admins revoke or replace the link.
 */
export const withdrawById = async ({ requestId, viewerId }) => {
  if (!mongoose.isValidObjectId(requestId)) throw new ApiError(404, 'No pending request', undefined, 'JOIN_REQUEST_NOT_FOUND');
  return withdraw({ _id: requestId }, viewerId);
};

/** My pending join requests (Private groups I asked to join), newest first, with the group card. */
export const myJoinRequests = async ({ viewerId }) => {
  const rows = await GroupJoinRequest.find({ userId: String(viewerId), status: 'pending' }).sort({ createdAt: -1 }).limit(50).lean();
  const conversations = new Map(
    (await Conversation.find({ _id: { $in: rows.map((r) => r.conversationId) }, status: 'active' }).lean()).map((c) => [String(c._id), c])
  );
  const live = rows.filter((r) => conversations.has(String(r.conversationId)));
  return {
    requests: live.map((r) => {
      const c = conversations.get(String(r.conversationId));
      return {
        id: String(r._id),
        conversationId: String(r.conversationId),
        status: r.status,
        via: r.via,
        createdAt: r.createdAt,
        group: { id: String(c._id), title: c.title, avatarUrl: publicUrl(c.avatarKey), memberCount: c.memberCount, groupType: c.groupType },
      };
    }),
    count: live.length,
  };
};

// --- join requests (Private groups) ------------------------------------------------

const requestView = async (r, profiles) => {
  const p = profiles.get(r.userId);
  return {
    id: String(r._id),
    userId: r.userId,
    displayName: p?.displayName ?? null,
    username: p?.username ?? null,
    avatarUrl: p?.avatarUrl ?? null,
    hidden: Boolean(p?.hidden),
    via: r.via,
    status: r.status,
    createdAt: r.createdAt,
  };
};

export const listJoinRequests = async ({ conversationId, viewerId, token }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const rows = await GroupJoinRequest.find({ conversationId, status: 'pending' }).sort({ createdAt: 1 }).lean();
  const profiles = await getProfiles(token, rows.map((r) => r.userId));
  return { requests: await Promise.all(rows.map((r) => requestView(r, profiles))), count: rows.length };
};

export const resolveJoinRequest = async ({ conversationId, requestId, viewerId, token, approve }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  if (!mongoose.isValidObjectId(requestId)) throw new ApiError(404, 'Request not found', undefined, 'JOIN_REQUEST_NOT_FOUND');
  // Claimed first, so two admins tapping at once resolve it once.
  const request = await GroupJoinRequest.findOneAndUpdate(
    { _id: requestId, conversationId, status: 'pending' },
    { $set: { status: approve ? 'approved' : 'declined', resolvedBy: String(viewerId), resolvedAt: new Date() } },
    { new: true }
  ).lean();
  if (!request) {
    const any = await GroupJoinRequest.findOne({ _id: requestId, conversationId }).lean();
    if (!any) throw new ApiError(404, 'Request not found', undefined, 'JOIN_REQUEST_NOT_FOUND');
    throw new ApiError(409, 'Already handled', { status: any.status, resolvedBy: any.resolvedBy }, 'JOIN_REQUEST_RESOLVED');
  }
  if (approve) {
    try {
      await admit({ conversation, userId: request.userId, how: 'request', by: String(viewerId), token });
    } catch (error) {
      // Group full: the request goes back to pending for later.
      await GroupJoinRequest.updateOne({ _id: request._id }, { $set: { status: 'pending', resolvedBy: null, resolvedAt: null } });
      throw error;
    }
  }
  emitToUsers([...(await adminIdsOf(conversationId)), request.userId], 'join_request.resolved', {
    conversationId: String(conversationId),
    requestId: String(request._id),
    status: request.status,
    resolvedBy: String(viewerId),
  });
  // Every admin's row for this request shows the outcome instead of buttons.
  for (const adminId of await adminIdsOf(conversationId)) {
    resolveNotification({ userId: adminId, type: CHAT_NOTIFICATION_TYPES.groupJoinRequest, subjectId: String(request._id), state: request.status });
  }
  // The requester hears the outcome even with the app closed.
  const approved = request.status === 'approved';
  const profiles = await getProfiles(token, [viewerId]);
  notifyGroup([request.userId], {
    type: CHAT_NOTIFICATION_TYPES.groupRequestDecided,
    actor: actorCard(profiles, viewerId),
    conversation,
    preview: approved ? `You joined ${conversation.title}` : `Your request to join ${conversation.title} was declined`,
    deepLink: approved ? `/chat/${conversation._id}` : null,
    meta: { status: request.status },
  });
  return { requestId: String(request._id), status: request.status };
};

// --- invites by name --------------------------------------------------------------

const inviteView = (invite, conversation, profiles) => {
  const p = profiles?.get(invite.inviterId);
  const q = profiles?.get(invite.inviteeId);
  return {
    id: String(invite._id),
    conversationId: String(invite.conversationId),
    status: invite.status,
    sentAt: invite.sentAt,
    invitee: { userId: invite.inviteeId, displayName: q?.displayName ?? null, avatarUrl: q?.avatarUrl ?? null },
    inviter: { userId: invite.inviterId, displayName: p?.displayName ?? null, avatarUrl: p?.avatarUrl ?? null },
    group: conversation
      ? {
          id: String(conversation._id),
          title: conversation.title,
          avatarUrl: publicUrl(conversation.avatarKey),
          memberCount: conversation.memberCount,
          groupType: conversation.groupType,
        }
      : null,
  };
};

/**
 * Admins invite people by name — their accepted connections, nobody blocked
 * either way. Already-invited people get it again (a resend). Each person
 * comes back as invited or skipped with a reason.
 */
export const sendInvites = async ({ conversationId, viewerId, token, userIds }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const members = new Set((await activeMembers(conversationId)).map((m) => m.userId));
  const profiles = await getProfiles(token, [viewerId, ...userIds]);

  const results = [];
  for (const userId of [...new Set(userIds.map(String))]) {
    if (userId === String(viewerId)) { results.push({ userId, status: 'skipped', reason: 'SELF' }); continue; }
    if (members.has(userId)) { results.push({ userId, status: 'skipped', reason: 'ALREADY_MEMBER' }); continue; }
    const rel = await getRelationship(viewerId, userId);
    if (rel.blocked) { results.push({ userId, status: 'skipped', reason: 'BLOCKED' }); continue; }
    if (!rel.connected) { results.push({ userId, status: 'skipped', reason: 'NOT_CONNECTED' }); continue; }
    const invite = await GroupInvite.findOneAndUpdate(
      { conversationId, inviteeId: userId, status: 'pending' },
      { $set: { inviterId: String(viewerId), sentAt: new Date() }, $setOnInsert: { conversationId, inviteeId: userId, status: 'pending' } },
      { upsert: true, new: true }
    ).lean();
    emitToUser(userId, 'invite.new', { invite: inviteView(invite, conversation, profiles) });
    notifyGroup([userId], {
      type: CHAT_NOTIFICATION_TYPES.groupInvite,
      actor: actorCard(profiles, viewerId),
      conversation,
      preview: `Invited you to ${conversation.title}`,
      // Accept / Decline sit on the bell row (24 Nov decision); a push tap opens
      // the bell list. Not /chat/<id>: the invitee is not a member yet (404).
      deepLink: '/notifications',
      groupKey: `chat:${conversation._id}:invite`,
      meta: { inviteId: String(invite._id) },
    });
    results.push({ userId, status: 'invited', inviteId: String(invite._id) });
  }
  return { results, invited: results.filter((r) => r.status === 'invited').length };
};

/** Pending invites of a group (admins) — "Invited · tap to resend". */
export const listGroupInvites = async ({ conversationId, viewerId, token }) => {
  const { conversation, member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  const rows = await GroupInvite.find({ conversationId, status: 'pending' }).sort({ sentAt: -1 }).lean();
  const profiles = await getProfiles(token, rows.flatMap((r) => [r.inviterId, r.inviteeId]));
  return { invites: rows.map((r) => inviteView(r, conversation, profiles)) };
};

export const cancelInvite = async ({ conversationId, inviteId, viewerId }) => {
  const { member } = await loadGroup(conversationId, viewerId);
  requireAdmin(member);
  if (!mongoose.isValidObjectId(inviteId)) throw new ApiError(404, 'Invite not found', undefined, 'INVITE_NOT_FOUND');
  const invite = await GroupInvite.findOneAndUpdate(
    { _id: inviteId, conversationId, status: 'pending' },
    { $set: { status: 'cancelled', resolvedAt: new Date() } },
    { new: true }
  ).lean();
  if (!invite) throw new ApiError(404, 'Invite not found', undefined, 'INVITE_NOT_FOUND');
  emitToUser(invite.inviteeId, 'invite.cancelled', { inviteId: String(invite._id), conversationId: String(conversationId) });
  // Their bell row would open an invite that is gone.
  retractNotification({ userId: invite.inviteeId, type: CHAT_NOTIFICATION_TYPES.groupInvite, subjectId: String(conversationId) });
  return { cancelled: true };
};

/** My pending invites, newest first, with the group card. */
export const myInvites = async ({ viewerId, token }) => {
  const rows = await GroupInvite.find({ inviteeId: String(viewerId), status: 'pending' }).sort({ sentAt: -1 }).limit(50).lean();
  const conversations = new Map(
    (await Conversation.find({ _id: { $in: rows.map((r) => r.conversationId) }, status: 'active' }).lean()).map((c) => [String(c._id), c])
  );
  const live = rows.filter((r) => conversations.has(String(r.conversationId)));
  const profiles = await getProfiles(token, live.map((r) => r.inviterId));
  return { invites: live.map((r) => inviteView(r, conversations.get(String(r.conversationId)), profiles)), count: live.length };
};

export const respondToInvite = async ({ inviteId, viewerId, token, accept }) => {
  if (!mongoose.isValidObjectId(inviteId)) throw new ApiError(404, 'Invite not found', undefined, 'INVITE_NOT_FOUND');
  const invite = await GroupInvite.findOne({ _id: inviteId, inviteeId: String(viewerId) }).lean();
  if (!invite) throw new ApiError(404, 'Invite not found', undefined, 'INVITE_NOT_FOUND');
  if (invite.status !== 'pending') throw new ApiError(409, 'Already answered', { status: invite.status }, 'INVITE_RESOLVED');
  const conversation = await Conversation.findById(invite.conversationId).lean();
  if (!conversation || conversation.status !== 'active') throw new ApiError(404, 'Group not found', undefined, 'GROUP_NOT_FOUND');

  if (!accept) {
    await GroupInvite.updateOne({ _id: invite._id, status: 'pending' }, { $set: { status: 'declined', resolvedAt: new Date() } });
    // Declined from the bell row or the Requests tab: the row goes.
    retractNotification({ userId: String(viewerId), type: CHAT_NOTIFICATION_TYPES.groupInvite, subjectId: String(conversation._id) });
    return { status: 'declined', conversationId: String(conversation._id) };
  }
  // Still allowed in? The inviter may have been blocked since.
  if ((await getRelationship(viewerId, invite.inviterId)).blocked) {
    throw new ApiError(403, 'This invite is no longer available', undefined, 'BLOCKED');
  }
  await admit({ conversation, userId: viewerId, how: 'invite', by: invite.inviterId, token });
  // The bell row shows "Joined" instead of the buttons.
  resolveNotification({ userId: String(viewerId), type: CHAT_NOTIFICATION_TYPES.groupInvite, subjectId: String(conversation._id), state: 'accepted' });
  return { status: 'accepted', conversationId: String(conversation._id) };
};

