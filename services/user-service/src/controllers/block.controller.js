import { Block } from '../models/block.model.js';
import { notifyBlockChange } from '../services/chatService.client.js';
import { notifyFeedContextChanged } from '../services/feedService.client.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { DELETED_DISPLAY_NAME, Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { createdCursorFilter, encodeCreatedCursor, mergeFilters, paginate } from '../utils/cursor.js';
import { pageMeta, readCursorPage } from '../utils/pagination.js';
import { escapeRegex } from '../utils/personCards.js';
import { buildPublicUrl } from '../utils/storage.js';

const DUPLICATE_KEY = 11000;

/**
 * Block someone — the "Block" action on another person's profile.
 *
 * **Idempotent.** Blocking somebody already blocked answers 200 with the
 * original `blockedAt` rather than 409: the result the caller wanted is already
 * true, and a double tap should not turn into an error toast.
 *
 * Removes the connection between the two, and any pending request in either
 * direction — they are all the same row (models/connection.model.js). Not
 * restored on unblock; the Blocked users screen says so in as many words.
 *
 * The target has to exist (404 otherwise). A deleted account cannot be blocked
 * — there is nobody left to block, and it is already invisible.
 */
export const blockUser = asyncHandler(async (req, res) => {
  const targetId = req.params.userId;
  if (targetId === req.user.id) throw new ApiError(400, 'You cannot block yourself');

  const target = await Profile.findOne({ userId: targetId }).select('userId status').lean();
  if (!target || target.status === 'deleted') throw new ApiError(404, 'Profile not found');

  let block = await Block.findOne({ blockerId: req.user.id, blockedId: targetId });
  let created = false;

  if (!block) {
    try {
      block = await Block.create({ blockerId: req.user.id, blockedId: targetId });
      created = true;
    } catch (error) {
      // Two taps racing — the unique index caught the second; the first won.
      if (error?.code !== DUPLICATE_KEY) throw error;
      block = await Block.findOne({ blockerId: req.user.id, blockedId: targetId });
    }
  }

  // Run on every call, not only the first: a retry after a crash between the
  // insert and this line still ends with no connection standing.
  const removed = await Connection.deleteMany(pairKey(req.user.id, targetId));

  // Chat stops at once rather than when its cache expires. Not awaited.
  notifyBlockChange({ blockerId: req.user.id, blockedId: targetId, blocked: true, blockedAt: block.createdAt });
  await notifyFeedContextChanged(req.user.id, targetId);

  res.status(created ? 201 : 200).json({
    success: true,
    message: created ? 'Blocked' : 'Already blocked',
    data: {
      userId: targetId,
      blocked: true,
      blockedAt: block.createdAt,
      connectionRemoved: removed.deletedCount > 0,
    },
  });
});

/**
 * Unblock — the Unblock button on Settings → Blocked users.
 *
 * Idempotent as well: unblocking somebody not blocked answers 200 with
 * `wasBlocked: false`. Removes only **this caller's** block. If the other person
 * has also blocked this caller, that block stands, and the two stay invisible to
 * each other — exactly what the other person asked for.
 *
 * The old connection is not restored.
 */
export const unblockUser = asyncHandler(async (req, res) => {
  const targetId = req.params.userId;
  const result = await Block.deleteOne({ blockerId: req.user.id, blockedId: targetId });
  if (result.deletedCount) {
    notifyBlockChange({ blockerId: req.user.id, blockedId: targetId, blocked: false });
    await notifyFeedContextChanged(req.user.id, targetId);
  }

  res.status(200).json({
    success: true,
    message: result.deletedCount ? 'Unblocked' : 'Not blocked',
    data: { userId: targetId, blocked: false, wasBlocked: result.deletedCount > 0, connectionRestored: false },
  });
});

/**
 * Settings → Blocked users. The people **this caller** blocked, newest first —
 * not the people who blocked them, which nobody is told.
 *
 * Cursor-paginated on (blockedAt, _id), same contract as the connection list:
 * send `nextCursor` back as `cursor`; `page` is refused. `q` filters by name or
 * username ("Search blocked users"). `meta.total` is the number matching the
 * current filter; `meta.blockedTotal` is the unfiltered count the "4 BLOCKED"
 * heading prints, so a search does not make the heading lie.
 *
 * A blocked account that has since been deleted still lists — as "Deleted user",
 * so the row can be unblocked and cleared — rather than vanishing silently.
 */
export const listMyBlocks = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const search = String(req.query.q ?? '').trim();
  if (search.length > 120) throw new ApiError(400, 'q is limited to 120 characters', { q: 'Too long' });

  const base = { blockerId: req.user.id };
  let filter = base;

  if (search) {
    const blockedIds = await Block.find(base).distinct('blockedId');
    const pattern = { $regex: escapeRegex(search), $options: 'i' };
    const matched = await Profile.find({
      userId: { $in: blockedIds },
      $or: [{ displayName: pattern }, { fullName: pattern }, { username: pattern }],
    }).distinct('userId');
    filter = { ...base, blockedId: { $in: matched } };
  }

  const [total, blockedTotal, docs] = await Promise.all([
    Block.countDocuments(filter),
    search ? Block.countDocuments(base) : null,
    Block.find(mergeFilters(filter, createdCursorFilter(req.query.cursor)))
      .sort({ createdAt: -1, _id: -1 })
      .limit(q.limit + 1),
  ]);

  const { page, nextCursor } = paginate(docs, q.limit, encodeCreatedCursor);

  const profiles = await Profile.find({ userId: { $in: page.map((row) => row.blockedId) } })
    .select('userId displayName fullName username avatarKey status')
    .lean();
  const byId = new Map(profiles.map((profile) => [profile.userId, profile]));

  res.status(200).json({
    success: true,
    data: page.map((row) => {
      const profile = byId.get(row.blockedId);
      const deleted = !profile || profile.status === 'deleted';
      return {
        userId: row.blockedId,
        displayName: deleted ? DELETED_DISPLAY_NAME : profile.displayName || profile.fullName || null,
        username: deleted ? null : (profile.username ?? null),
        avatarUrl: deleted ? null : buildPublicUrl(profile.avatarKey),
        blockedAt: row.createdAt,
      };
    }),
    meta: {
      ...pageMeta(q, total),
      blockedTotal: blockedTotal ?? total,
      nextCursor,
      query: search || null,
    },
  });
});
