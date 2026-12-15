import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { ApiError } from '../utils/ApiError.js';
import { isReadOnly } from '../utils/readOnly.js';
import { publicUrl } from '../utils/storage.js';
import { hotspotView } from './hotspotView.js';
import { getProfiles } from './userService.client.js';

/**
 * The inbox: which rows, in what order, with what counts, in what shape.
 *
 * Everything here reads Member, one person's rows. The tabs are filters over
 * three Member fields:
 *
 *   all        accepted or pending_out, not archived
 *   unread     all + unreadCount > 0
 *   requests   pending_in (someone not connected wrote first)
 *   archived   archived, accepted or pending_out
 *   sent       pending_out — requests I sent that are not accepted yet (Settings → Sent requests)
 *
 * In every tab a row needs `lastMessageAt` (a 1:1 nobody wrote in stays out),
 * must not be `hidden` (deleted for me, nothing new since) and must not be a
 * seat the user left.
 */
export const FILTERS = ['all', 'unread', 'requests', 'archived', 'sent'];

const visible = (userId) => ({
  userId: String(userId),
  // Chat with support has its own entry (Help & support / Support inbox).
  kind: { $ne: 'support' },
  leftAt: null,
  hidden: false,
  lastMessageAt: { $ne: null },
});

const OWN_SIDE = { $in: ['accepted', 'pending_out'] };

export const filterClause = (filter) => {
  switch (filter) {
    case 'unread':
      return { requestState: OWN_SIDE, archived: false, unreadCount: { $gt: 0 } };
    case 'requests':
      return { requestState: 'pending_in' };
    case 'sent':
      return { requestState: 'pending_out' };
    case 'archived':
      return { requestState: OWN_SIDE, archived: true };
    default:
      return { requestState: OWN_SIDE, archived: false };
  }
};

/** A chip is sent as the category's slug or its id; either matches. */
export const categoryClause = (category) =>
  category ? { $or: [{ 'category.slug': category }, { 'category.id': category }] } : {};

// --- cursor -----------------------------------------------------------------

/**
 * Keyset on (pinned, lastMessageAt, _id), all descending — pinned rows first,
 * then newest. A row moving to the top while someone scrolls cannot repeat or
 * drop rows further down, which `skip` would.
 */
export const encodeCursor = (row) =>
  row
    ? Buffer.from(`${row.pinned ? 1 : 0}|${new Date(row.lastMessageAt).toISOString()}|${row._id}`).toString('base64url')
    : null;

export const cursorClause = (cursor) => {
  if (!cursor) return {};

  let pinned;
  let at;
  let id;
  try {
    const [p, iso, raw] = Buffer.from(String(cursor), 'base64url').toString('utf8').split('|');
    pinned = p === '1';
    at = new Date(iso);
    id = raw;
    if (!['0', '1'].includes(p) || Number.isNaN(at.getTime()) || !/^[a-f\d]{24}$/i.test(id)) throw new Error('malformed');
  } catch {
    throw new ApiError(400, 'Invalid cursor', { cursor: 'Invalid cursor' }, 'INVALID_CURSOR');
  }

  const older = [
    { pinned, lastMessageAt: { $lt: at } },
    { pinned, lastMessageAt: at, _id: { $lt: id } },
  ];
  // Past the last pinned row, every unpinned row still follows.
  return { $or: pinned ? [...older, { pinned: false }] : older };
};

const SORT = { pinned: -1, lastMessageAt: -1, _id: -1 };

// --- reads ------------------------------------------------------------------

export const findInboxPage = ({ userId, filter, category, cursor, limit }) =>
  Member.find({
    $and: [visible(userId), filterClause(filter), categoryClause(category), cursorClause(cursor)].filter(
      (clause) => Object.keys(clause).length
    ),
  })
    .sort(SORT)
    .limit(limit + 1)
    .lean();

/**
 * Search is a top slice, not a page: the names live in user-service, so the
 * newest rows in the tab are read, their names resolved, and matched here.
 * Enough for an inbox; a person with thousands of chats searching for a
 * stranger from last year is the case it gives up on.
 */
export const SEARCH_SCAN = 300;

export const findForSearch = ({ userId, filter, category }) =>
  Member.find({
    $and: [visible(userId), filterClause(filter), categoryClause(category)].filter((clause) => Object.keys(clause).length),
  })
    .sort(SORT)
    .limit(SEARCH_SCAN)
    .lean();

/**
 * Every number the header and the tabs print, for the chip that is active.
 *
 * `unread` counts chats and `unreadMessages` counts messages: the designs use
 * both ("12 chats · 8 unread" where 8 is messages; "Unread 2" where 2 is
 * chats), so the server sends both and the app prints the one each spot shows.
 */
export const countInbox = async ({ userId, category }) => {
  const [row] = await Member.aggregate([
    { $match: { ...visible(userId), ...categoryClause(category) } },
    {
      $group: {
        _id: null,
        all: { $sum: { $cond: [{ $and: [{ $in: ['$requestState', ['accepted', 'pending_out']] }, { $eq: ['$archived', false] }] }, 1, 0] } },
        unread: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $in: ['$requestState', ['accepted', 'pending_out']] },
                  { $eq: ['$archived', false] },
                  { $gt: ['$unreadCount', 0] },
                ],
              },
              1,
              0,
            ],
          },
        },
        unreadMessages: {
          $sum: {
            $cond: [
              { $and: [{ $in: ['$requestState', ['accepted', 'pending_out']] }, { $eq: ['$archived', false] }] },
              '$unreadCount',
              0,
            ],
          },
        },
        requests: { $sum: { $cond: [{ $eq: ['$requestState', 'pending_in'] }, 1, 0] } },
        // Requests I sent that are still waiting (Requests → Sent tab badge).
        sent: { $sum: { $cond: [{ $eq: ['$requestState', 'pending_out'] }, 1, 0] } },
        archived: {
          $sum: { $cond: [{ $and: [{ $in: ['$requestState', ['accepted', 'pending_out']] }, { $eq: ['$archived', true] }] }, 1, 0] },
        },
        archivedMuted: {
          $sum: {
            $cond: [
              { $and: [{ $in: ['$requestState', ['accepted', 'pending_out']] }, { $eq: ['$archived', true] }, { $eq: ['$muted', true] }] },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);

  return {
    all: row?.all ?? 0,
    unread: row?.unread ?? 0,
    unreadMessages: row?.unreadMessages ?? 0,
    requests: row?.requests ?? 0,
    sent: row?.sent ?? 0,
    archived: row?.archived ?? 0,
    archivedMuted: row?.archivedMuted ?? 0,
  };
};

// --- row shape --------------------------------------------------------------

const peerCard = (profile, peerId) =>
  profile
    ? {
        userId: String(profile.userId),
        displayName: profile.displayName ?? null,
        username: profile.username ?? null,
        avatarUrl: profile.avatarUrl ?? null,
        identityVerified: Boolean(profile.identityVerified),
        // user-service has already applied "connections only" and "Show online
        // status", because the viewer's own token asked.
        isOnline: Boolean(profile.isOnline),
        // A blocked or deleted account, shown as a neutral placeholder.
        hidden: Boolean(profile.hidden),
      }
    : // user-service did not answer: the row still renders, nameless.
      { userId: String(peerId), displayName: null, username: null, avatarUrl: null, identityVerified: false, isOnline: false, hidden: false };

const lastMessageView = (lastMessage, viewerId) =>
  lastMessage?.createdAt
    ? {
        kind: lastMessage.kind,
        text: lastMessage.text,
        senderId: lastMessage.senderId,
        senderName: lastMessage.senderName,
        isMine: String(lastMessage.senderId) === String(viewerId),
        durationMs: lastMessage.durationMs ?? null,
        createdAt: lastMessage.createdAt,
      }
    : null;

/**
 * Turns Member rows into what an inbox row draws. One conversation read and one
 * profile batch per page, however many rows.
 */
export const toRows = async (members, { viewerId, token }) => {
  if (!members.length) return [];

  const conversations = await Conversation.find({ _id: { $in: members.map((m) => m.conversationId) } }).lean();
  const byId = new Map(conversations.map((c) => [String(c._id), c]));

  const peerIds = members.filter((m) => m.kind === 'direct' && m.peerId).map((m) => m.peerId);
  const profiles = await getProfiles(token, peerIds);

  return members
    .map((member) => {
      const conversation = byId.get(String(member.conversationId));
      if (!conversation) return null;

      const peer = member.kind === 'direct' ? peerCard(profiles.get(String(member.peerId)), member.peerId) : null;

      return {
        id: String(conversation._id),
        kind: conversation.kind,
        title: peer ? peer.displayName : conversation.title,
        avatarUrl: peer ? peer.avatarUrl : publicUrl(conversation.avatarKey),
        peer,
        memberCount: conversation.memberCount,
        category: member.category ?? conversation.category ?? null,
        lastMessage: lastMessageView(conversation.lastMessage, viewerId),
        lastMessageAt: conversation.lastMessageAt,
        unreadCount: member.unreadCount,
        muted: member.muted,
        pinned: member.pinned,
        archived: member.archived,
        requestState: member.requestState,
        role: member.role,
        // Slice 8: also true 24 h after a hotspot ends.
        readOnly: isReadOnly(conversation),
        hotspotId: conversation.hotspotId,
        // Slice 8: hotspot groups only — name, times, place, cover, status.
        ...(conversation.kind === 'hotspot' ? { hotspot: hotspotView(conversation) } : {}),
      };
    })
    .filter(Boolean);
};

/** Does this row match a search? Name, username, group title or the preview text. */
export const matchesSearch = (row, q) => {
  const needle = q.toLowerCase();
  return [row.title, row.peer?.username, row.lastMessage?.text]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle));
};
