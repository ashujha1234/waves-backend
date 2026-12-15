import mongoose from 'mongoose';

import { Member } from '../models/member.model.js';
import { openDirect } from '../services/directChat.js';
import { countStarred } from '../services/messageActions.js';
import { blockStateOf } from '../services/requests.js';
import { getProfiles } from '../services/userService.client.js';
import {
  countInbox,
  encodeCursor,
  findForSearch,
  findInboxPage,
  matchesSearch,
  toRows,
} from '../services/inbox.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readCursorPage, readTopSlice } from '../utils/pagination.js';
import { listQuerySchema } from '../validators/conversation.validator.js';

const parseQuery = (query) => {
  const result = listQuerySchema.safeParse(query);
  if (!result.success) {
    const details = Object.fromEntries(result.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message]));
    throw new ApiError(400, 'Validation failed', details, 'VALIDATION_FAILED');
  }
  return result.data;
};

/**
 * GET /conversations — the inbox.
 *
 * Without `q`: a cursor page of the tab. With `q`: one top slice of matches
 * (no cursor), because names are matched after user-service resolves them —
 * see services/inbox.js.
 */
export const listConversations = asyncHandler(async (req, res) => {
  const { filter, category, q } = parseQuery(req.query);
  const viewer = { viewerId: req.user.id, token: req.accessToken };

  if (q) {
    const slice = readTopSlice(req.query);
    if (req.query.cursor) {
      throw new ApiError(400, 'cursor: a search is not paginated', { cursor: 'not with q' }, 'VALIDATION_FAILED');
    }
    const [members, counts] = await Promise.all([
      findForSearch({ userId: req.user.id, filter, category }),
      countInbox({ userId: req.user.id, category }),
    ]);
    const rows = (await toRows(members, viewer)).filter((row) => matchesSearch(row, q));

    return res.status(200).json({
      success: true,
      data: {
        conversations: rows.slice(0, slice.limit),
        nextCursor: null,
        ...pageMeta(slice),
        filter,
        category: category ?? null,
        q,
        counts,
      },
    });
  }

  const page = readCursorPage(req.query);
  const [members, counts] = await Promise.all([
    findInboxPage({ userId: req.user.id, filter, category, cursor: req.query.cursor, limit: page.limit }),
    countInbox({ userId: req.user.id, category }),
  ]);

  const hasMore = members.length > page.limit;
  const shown = hasMore ? members.slice(0, page.limit) : members;

  res.status(200).json({
    success: true,
    data: {
      conversations: await toRows(shown, viewer),
      nextCursor: hasMore ? encodeCursor(shown[shown.length - 1]) : null,
      ...pageMeta(page),
      filter,
      category: category ?? null,
      counts,
    },
  });
});

/** GET /conversations/{id} — one row, for a thread header or after `conversation.updated`. */
export const getConversation = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.conversationId)) {
    throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
  }

  const member = await Member.findOne({ conversationId: req.params.conversationId, userId: req.user.id, leftAt: null }).lean();
  if (!member) throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');

  const [row] = await toRows([member], { viewerId: req.user.id, token: req.accessToken });
  if (!row) throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');

  // A 1:1's header needs "You blocked X on 2 Sep · Unblock" (slice 5). Only
  // the blocker learns it was them; the other side sees `blocked` alone.
  if (row.kind === 'direct' && member.peerId) row.block = await blockStateOf(req.user.id, member.peerId);
  // Slice 6a: the count on the info screen's Starred Messages row.
  row.starredCount = await countStarred(member);

  // Group / hotspot header: "M online" (only the viewer's connections, decision
  // 11 — user-service applies it) and, for a hotspot, "Host: <name>".
  if (row.kind !== 'direct') {
    const others = await Member.find({ conversationId: member.conversationId, leftAt: null, userId: { $ne: String(req.user.id) } }).select('userId').lean();
    const hostId = row.hotspot?.hostUserId;
    const profiles = await getProfiles(req.accessToken, [...others.map((m) => m.userId), ...(hostId ? [hostId] : [])]);
    row.onlineCount = others.filter((m) => profiles.get(m.userId)?.isOnline).length;
    if (row.hotspot && hostId) {
      const p = profiles.get(String(hostId));
      row.hotspot.host = { userId: String(hostId), displayName: p?.displayName ?? null, username: p?.username ?? null, avatarUrl: p?.avatarUrl ?? null };
    }
  }

  res.status(200).json({ success: true, data: row });
});

/**
 * POST /conversations/direct — open a 1:1, creating it the first time.
 * 201 when created, 200 when it already existed; same body either way.
 */
export const startDirect = asyncHandler(async (req, res) => {
  const { member, created } = await openDirect({
    viewerId: req.user.id,
    otherId: req.body.userId,
    token: req.accessToken,
  });

  const [row] = await toRows([member], { viewerId: req.user.id, token: req.accessToken });
  res.status(created ? 201 : 200).json({ success: true, data: { ...row, created } });
});
