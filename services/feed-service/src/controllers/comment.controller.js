import { Comment } from '../models/comment.model.js';
import { CommentLike } from '../models/engagement.model.js';
import { Post } from '../models/post.model.js';
import { Report } from '../models/report.model.js';
import { getProfiles, isBlockedFor } from '../services/userService.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { bumpAndRescore } from '../utils/trending.js';
import { loadVisiblePost } from './post.controller.js';
import { cursorFilter, cursorFilterAsc, encodeCursor, mergeFilters, paginate } from '../utils/cursor.js';
import { pageMeta, readCursorPage, readHybridPage, readNestedLimit } from '../utils/pagination.js';

const DUPLICATE_KEY = 11000;

/**
 * Replies shown inline under each comment before the user asks for the rest.
 * Three is what the design draws; the ceiling exists because the cost is per
 * comment on the page — twenty comments asking for "all replies" is an unbounded
 * response, and the full thread has its own endpoint.
 */
const REPLY_PREVIEW_DEFAULT = 3;
const REPLY_PREVIEW_MAX = 10;

const toCommentJson = (comment, { author, likedIds, viewerId } = {}) => {
  const json = typeof comment.toJSON === 'function' ? comment.toJSON() : { ...comment };
  const id = String(json.id ?? json._id);

  return {
    id,
    postId: String(json.postId),
    parentId: json.parentId ? String(json.parentId) : null,
    authorId: json.authorId,
    author: author ?? null,
    body: json.body,
    likeCount: json.likeCount ?? 0,
    replyCount: json.replyCount ?? 0,
    likedByMe: likedIds ? likedIds.has(id) : false,
    isMine: Boolean(viewerId) && String(json.authorId) === String(viewerId),
    createdAt: json.createdAt,
  };
};

/** Author cards and "did I like this" for a whole page at once. */
const decorateComments = async (comments, { viewerId, token }) => {
  if (!comments.length) return [];

  const ids = comments.map((comment) => comment._id);
  const [likes, profiles] = await Promise.all([
    viewerId
      ? CommentLike.find({ userId: viewerId, commentId: { $in: ids } }).select('commentId').lean()
      : [],
    token ? getProfiles(token, comments.map((comment) => comment.authorId)) : new Map(),
  ]);

  const likedIds = new Set(likes.map((row) => String(row.commentId)));

  return comments.map((comment) =>
    toCommentJson(comment, { author: profiles.get(comment.authorId) ?? null, likedIds, viewerId })
  );
};

/**
 * The first few replies under each comment on this page.
 *
 * Capped in the database rather than in JS: a comment with 500 replies must not
 * pull 500 documents across the wire so that three can be shown. One aggregate
 * for the whole page, not one query per comment.
 */
const loadReplyPreviews = async (parents, perComment) => {
  if (!perComment || !parents.length) return [];

  const grouped = await Comment.aggregate([
    { $match: { parentId: { $in: parents.map((parent) => parent._id) }, status: 'active' } },
    { $sort: { parentId: 1, createdAt: 1 } },
    { $group: { _id: '$parentId', replies: { $push: '$$ROOT' } } },
    { $project: { replies: { $slice: ['$replies', perComment] } } },
  ]);

  return grouped.flatMap((row) => row.replies);
};

/**
 * Top-level comments, each carrying a preview of its own replies.
 *
 * Newest first at the top level, oldest first inside a thread — a list of
 * comments is a feed, but a thread is a conversation and reads forwards.
 *
 * The preview is a preview, not the thread: `hasMoreReplies` says whether
 * `GET /comments/{commentId}/replies` has more to give, which is what "View all
 * 14 replies" hangs off. Send `repliesLimit=0` to skip the previews entirely.
 */
export const listComments = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  const q = readHybridPage(req.query);
  const { limit } = q;
  const preview = readNestedLimit(req.query, 'repliesLimit', {
    fallback: REPLY_PREVIEW_DEFAULT,
    maxLimit: REPLY_PREVIEW_MAX,
  });

  const filter = { postId: post._id, parentId: null, status: 'active' };

  /**
   * `_id` breaks the tie in both modes, not only the cursor one: two comments
   * posted in the same millisecond would otherwise come back in whatever order
   * the storage engine felt like, and page 2 could repeat or skip one of them.
   */
  const sort = { createdAt: -1, _id: -1 };

  const [rows, topLevelTotal] = await Promise.all([
    q.mode === 'cursor'
      ? Comment.find(mergeFilters(filter, cursorFilter(req.query.cursor)))
          .sort(sort)
          .limit(limit + 1)
      : Comment.find(filter)
          .sort(sort)
          .skip((q.page - 1) * limit)
          .limit(limit),
    Comment.countDocuments(filter),
  ]);

  /**
   * A `nextCursor` either way, so a screen that started on `page=1` can switch to
   * cursors for everything after it — which is the migration path off the offset
   * without a coordinated release.
   */
  const keyset = q.mode === 'cursor' ? paginate(rows, limit) : null;
  const comments = keyset ? keyset.page : rows;
  const hasMore = keyset ? Boolean(keyset.nextCursor) : q.page * limit < topLevelTotal;
  const nextCursor = hasMore ? (keyset?.nextCursor ?? encodeCursor(comments[comments.length - 1])) : null;

  const replies = await loadReplyPreviews(comments, preview.limit);

  // Parents and replies are decorated together so the author lookup and the
  // "did I like this" query each run once for the whole screen rather than once
  // per thread.
  const decorated = (
    await decorateComments([...comments, ...replies], {
      viewerId: req.user.id,
      token: req.accessToken,
    })
  ).filter((row) => !isBlockedFor(req.feedContext, row.authorId));

  const byParent = new Map();
  for (const row of decorated) {
    if (!row.parentId) continue;
    byParent.set(row.parentId, [...(byParent.get(row.parentId) ?? []), row]);
  }

  const thread = decorated
    .filter((row) => !row.parentId)
    .map((parent) => {
      const shown = byParent.get(parent.id) ?? [];
      const hasMoreReplies = parent.replyCount > shown.length;
      const last = shown[shown.length - 1];

      return {
        ...parent,
        replies: shown,
        hasMoreReplies,
        // Where the preview stopped. Hand it straight to
        // /comments/{id}/replies?cursor= so "View all 14 replies" continues the
        // thread rather than re-fetching the three rows already on screen.
        repliesCursor:
          hasMoreReplies && last ? encodeCursor({ createdAt: last.createdAt, _id: last.id }) : null,
      };
    });

  res.status(200).json({
    success: true,
    data: {
      comments: thread,
      // pageMeta reports the number it paged over — the top-level count — so it
      // is spread first and the two totals are named explicitly after it. The
      // other order let `total` be overwritten with the top-level count, and the
      // header read "Comments (20)" on a post with 47.
      ...pageMeta(q, topLevelTotal),
      // Present in both modes. In `page` mode it points at the row after the
      // last one on this page, so a client can start on an offset and finish on
      // a cursor; null means there is nothing after this page either way.
      nextCursor,
      total: post.counts.comments,
      topLevelTotal,
      repliesLimit: preview.limit,
      ...(preview.requested === undefined ? {} : { requestedRepliesLimit: preview.requested }),
    },
  });
});

/**
 * The full thread under one comment, oldest first.
 *
 * Cursor-paginated rather than offset-paginated: a thread grows from the bottom
 * while it is being read, and `skip` would repeat or drop a row every time
 * someone replies. Pass the `nextCursor` from the previous response — or the
 * `repliesCursor` the comment list handed back with its preview, which continues
 * from the last reply already on screen instead of re-fetching it.
 *
 * `nextCursor: null` means the end of the thread.
 */
export const listReplies = asyncHandler(async (req, res) => {
  const parent = await Comment.findById(req.params.commentId);
  if (!parent || parent.status !== 'active') throw new ApiError(404, 'Comment not found');

  await loadVisiblePost(req, String(parent.postId));

  const q = readCursorPage(req.query);
  const { limit } = q;

  const replies = await Comment.find(
    mergeFilters({ parentId: parent._id, status: 'active' }, cursorFilterAsc(req.query.cursor))
  )
    .sort({ createdAt: 1, _id: 1 })
    .limit(limit + 1);

  const { page, nextCursor } = paginate(replies, limit);

  res.status(200).json({
    success: true,
    data: {
      replies: (
        await decorateComments(page, {
          viewerId: req.user.id,
          token: req.accessToken,
        })
      ).filter((row) => !isBlockedFor(req.feedContext, row.authorId)),
      nextCursor,
      ...pageMeta(q, parent.replyCount),
    },
  });
});

/**
 * Comment or reply — same endpoint, `parentId` decides which.
 *
 * Depth is capped at one: replying to a reply is refused rather than silently
 * re-parented, because the screen has nowhere to draw a third level.
 */
export const createComment = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  const { body, parentId } = req.body;

  let parent = null;
  if (parentId) {
    parent = await Comment.findById(parentId);
    if (!parent || parent.status !== 'active') throw new ApiError(404, 'Comment not found');
    if (String(parent.postId) !== String(post._id)) {
      throw new ApiError(400, 'That comment belongs to a different post');
    }
    if (parent.parentId) {
      throw new ApiError(400, 'Replies cannot be nested further. Reply to the original comment.');
    }
  }

  const comment = await Comment.create({
    postId: post._id,
    authorId: req.user.id,
    body,
    parentId: parent?._id ?? null,
  });

  // Same atomic bump-and-rescore as likes and saves: a comment is the heaviest
  // trending signal, so the score has to move with it.
  await Post.updateOne({ _id: post._id }, bumpAndRescore('comments', 1));
  if (parent) await Comment.updateOne({ _id: parent._id }, { $inc: { replyCount: 1 } });

  const [decorated] = await decorateComments([comment], {
    viewerId: req.user.id,
    token: req.accessToken,
  });

  const actor = {
    userId: req.user.id,
    displayName: decorated.author?.displayName ?? null,
    username: decorated.author?.username ?? null,
    avatarUrl: decorated.author?.avatarUrl ?? null,
  };

  /**
   * A reply tells the comment's author; a top-level comment tells the post's.
   *
   * Both are sent when they are different people — replying to someone else's
   * comment on a third person's post is worth telling both of them about, and
   * notification-service drops whichever one is the actor.
   *
   * Not grouped by post the way likes are: a comment carries words, and
   * collapsing "3 people commented" would hide the thing worth reading.
   */
  if (parent) {
    notify({
      userId: parent.authorId,
      type: 'comment_replied',
      actor,
      subject: { kind: 'comment', id: String(comment._id), preview: body.slice(0, 120) },
      deepLink: `/posts/${post._id}`,
    });
  }

  if (!parent || String(parent.authorId) !== String(post.authorId)) {
    notify({
      userId: post.authorId,
      type: 'post_commented',
      actor,
      subject: { kind: 'post', id: String(post._id), preview: body.slice(0, 120) },
      deepLink: `/posts/${post._id}`,
    });
  }

  res.status(201).json({ success: true, data: decorated });
});

/**
 * The comment's author can delete it, and so can the post's author — moderating
 * your own post's replies is normal.
 */
export const deleteComment = asyncHandler(async (req, res) => {
  const comment = await Comment.findById(req.params.commentId);
  if (!comment || comment.status !== 'active') throw new ApiError(404, 'Comment not found');

  const post = await Post.findById(comment.postId);
  if (!post) throw new ApiError(404, 'Post not found');

  const isCommentAuthor = comment.authorId === req.user.id;
  const isPostAuthor = post.authorId === req.user.id;
  if (!isCommentAuthor && !isPostAuthor) {
    throw new ApiError(403, 'You can only delete your own comments');
  }

  // A parent takes its replies with it, and the post counter drops by the whole
  // thread — otherwise "Comments (5)" would keep counting replies nobody can
  // reach.
  const replyIds = comment.parentId ? [] : await Comment.find({ parentId: comment._id }).distinct('_id');
  const removedCount = 1 + replyIds.length;

  await Promise.all([
    Comment.deleteMany({ _id: { $in: [comment._id, ...replyIds] } }),
    CommentLike.deleteMany({ commentId: { $in: [comment._id, ...replyIds] } }),
    Report.deleteMany({ targetType: 'comment', targetId: { $in: [comment._id, ...replyIds] } }),
    Post.updateOne({ _id: post._id }, bumpAndRescore('comments', -removedCount)),
    comment.parentId
      ? Comment.updateOne({ _id: comment.parentId }, { $inc: { replyCount: -1 } })
      : Promise.resolve(),
  ]);

  res.status(204).send();
});

// --- comment likes ----------------------------------------------------------

const loadVisibleComment = async (req, commentId) => {
  const comment = await Comment.findById(commentId);
  if (!comment || comment.status !== 'active') throw new ApiError(404, 'Comment not found');

  await loadVisiblePost(req, String(comment.postId));
  return comment;
};

/**
 * The heart on a comment row, both directions on one endpoint: `{ "like": true }`
 * likes, `{ "like": false }` un-likes. Mirrors the post like toggle so a client
 * writes the same call twice with a different path.
 */
export const toggleCommentLike = asyncHandler(async (req, res) => {
  const comment = await loadVisibleComment(req, req.params.commentId);
  const { like } = req.body;

  let changed;
  if (like) {
    changed = true;
    try {
      await CommentLike.create({ commentId: comment._id, userId: req.user.id });
    } catch (error) {
      if (error?.code !== DUPLICATE_KEY) throw error;
      changed = false;
    }

    if (changed) await Comment.updateOne({ _id: comment._id }, { $inc: { likeCount: 1 } });
  } else {
    const removed = await CommentLike.findOneAndDelete({
      commentId: comment._id,
      userId: req.user.id,
    });
    changed = Boolean(removed);
    if (changed) await Comment.updateOne({ _id: comment._id }, { $inc: { likeCount: -1 } });
  }

  const fresh = await Comment.findById(comment._id).select('likeCount');
  res.status(200).json({
    success: true,
    data: { liked: like, likeCount: fresh.likeCount, changed },
  });
});
