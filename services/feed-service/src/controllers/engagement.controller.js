import { PostLike, PostView, SavedPost } from '../models/engagement.model.js';
import { Post } from '../models/post.model.js';
import { Report } from '../models/report.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { cursorFilter, paginate } from '../utils/cursor.js';
import { bumpAndRescore } from '../utils/trending.js';
import { loadVisiblePost } from './post.controller.js';
import { loadViewerState, toPostJson } from './postView.js';
import { getProfiles } from '../services/userService.client.js';
import { notify } from '../services/notification.client.js';
import { pageMeta, readCursorPage, readTopSlice } from '../utils/pagination.js';

const DUPLICATE_KEY = 11000;

/**
 * Insert-then-count, never count-then-insert.
 *
 * The unique index decides whether this tap is the first one; the counter moves
 * only when a row was actually created. Checking first and inserting after would
 * let two simultaneous taps both pass the check and double-count.
 */
const claim = async (Model, doc) => {
  try {
    await Model.create(doc);
    return true;
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return false;
    throw error;
  }
};

/**
 * Moves a counter and recomputes the trending score in one atomic pipeline
 * update.
 *
 * Two separate writes would leave a window where the score disagrees with the
 * counts, and a score computed in JS from a document read a moment ago can be
 * stale by the time it lands. Doing both server-side in one operation removes
 * the window and the extra round trip at once.
 */
const bump = (postId, field, delta) =>
  Post.updateOne({ _id: postId }, bumpAndRescore(field, delta));

// --- likes ------------------------------------------------------------------

/**
 * Grouped by post, so twenty likes are one row reading "Rahul, Priya and 18
 * others liked your post" rather than twenty rows burying everything else.
 *
 * Only fired when the like row was actually created — an un-like followed by a
 * re-like should not ring the bell twice for the same person.
 */
const notifyPostLiked = async (req, post) => {
  const profiles = await getProfiles(req.accessToken, [req.user.id]);
  const me = profiles.get(req.user.id);

  notify({
    userId: post.authorId,
    type: 'post_liked',
    actor: {
      userId: req.user.id,
      displayName: me?.displayName ?? null,
      username: me?.username ?? null,
      avatarUrl: me?.avatarUrl ?? null,
    },
    subject: {
      kind: 'post',
      id: String(post._id),
      preview: (post.body ?? '').slice(0, 120) || null,
    },
    deepLink: `/posts/${post._id}`,
    groupKey: `post_liked:${post._id}`,
  });
};

/**
 * One endpoint for both halves of the heart: the client sends the state it wants
 * the button to end up in, `{ "like": true }` on a tap and `{ "like": false }`
 * on the tap that undoes it. The alternative — two endpoints separated only by
 * the HTTP verb — makes the client pick the verb from state it is already
 * sending anyway.
 *
 * Idempotent either way. Liking something already liked leaves the counter alone
 * and answers `changed: false`, so a double tap or a retried request cannot
 * inflate it, and the `liked`/`likes` pair in the response is always what the
 * button should render next.
 */
export const togglePostLike = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  const { like } = req.body;

  let changed;
  if (like) {
    changed = await claim(PostLike, { postId: post._id, userId: req.user.id });
    if (changed) {
      await bump(post._id, 'likes', 1);
      await notifyPostLiked(req, post);
    }
  } else {
    const removed = await PostLike.findOneAndDelete({ postId: post._id, userId: req.user.id });
    changed = Boolean(removed);
    if (changed) await bump(post._id, 'likes', -1);
  }

  const fresh = await Post.findById(post._id).select('counts');
  res.status(200).json({
    success: true,
    data: { liked: like, likes: fresh.counts.likes, changed },
  });
});

export const listPostLikes = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  const q = readTopSlice(req.query);
  const limit = q.limit;

  const blocked = (req.feedContext?.blockedIds ?? []).map(String);
  const likes = await PostLike.find({ postId: post._id, ...(blocked.length ? { userId: { $nin: blocked } } : {}) })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  const profiles = await getProfiles(req.accessToken, likes.map((like) => like.userId));

  res.status(200).json({
    success: true,
    data: likes.map((like) => profiles.get(like.userId) ?? { userId: like.userId }),
    meta: pageMeta(q),
  });
});

// --- saves ------------------------------------------------------------------

/**
 * Same shape as the like toggle — `{ "save": true }` bookmarks, `{ "save":
 * false }` removes the bookmark — so the two buttons on a post card behave
 * identically from the client's side.
 */
export const togglePostSave = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  const { save } = req.body;

  let changed;
  if (save) {
    changed = await claim(SavedPost, { postId: post._id, userId: req.user.id });
    if (changed) await bump(post._id, 'saves', 1);
  } else {
    const removed = await SavedPost.findOneAndDelete({ postId: post._id, userId: req.user.id });
    changed = Boolean(removed);
    if (changed) await bump(post._id, 'saves', -1);
  }

  res.status(200).json({ success: true, data: { saved: save, changed } });
});

/**
 * My bookmarks.
 *
 * A post saved and later made private by its author, or taken down, drops out of
 * this list rather than appearing as a broken row — the visibility check runs
 * here too, not only on the feed.
 */
export const listSaved = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const limit = q.limit;

  const saves = await SavedPost.find({ userId: req.user.id, ...cursorFilter(req.query.cursor) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const { page, nextCursor } = paginate(saves, limit);
  const posts = await Post.find({ _id: { $in: page.map((row) => row.postId) }, status: 'active' });

  const ordered = page
    .map((row) => posts.find((post) => String(post._id) === String(row.postId)))
    .filter(Boolean);

  const ids = ordered.map((post) => String(post._id));
  const { likedIds, savedIds } = await loadViewerState(req.user.id, ids);
  const profiles = await getProfiles(req.accessToken, ordered.map((post) => post.authorId));

  res.status(200).json({
    success: true,
    data: {
      posts: ordered.map((post) =>
        toPostJson(post, {
          viewerId: req.user.id,
          likedIds,
          savedIds,
          author: profiles.get(post.authorId) ?? null,
        })
      ),
      nextCursor,
      ...pageMeta(q),
    },
  });
});

// --- views ------------------------------------------------------------------

/**
 * Counted once per viewer, and never for the author's own post — nobody's view
 * count should include themselves rewatching it.
 */
export const recordView = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);

  if (post.authorId === req.user.id) {
    return res.status(200).json({ success: true, data: { views: post.counts.views, counted: false } });
  }

  const created = await claim(PostView, { postId: post._id, userId: req.user.id });
  if (created) await bump(post._id, 'views', 1);

  const fresh = await Post.findById(post._id).select('counts');
  return res.status(200).json({
    success: true,
    data: { views: fresh.counts.views, counted: created },
  });
});

// --- reports ----------------------------------------------------------------

export const reportPost = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);

  const created = await claim(Report, {
    targetType: 'post',
    targetId: post._id,
    reporterId: req.user.id,
    reason: req.body.reason,
    note: req.body.note,
  });

  // Reporting twice is a no-op, not an error — the user's intent is already
  // recorded and a 409 would just look broken.
  res.status(created ? 201 : 200).json({
    success: true,
    message: created ? 'Reported for review' : 'You have already reported this post',
  });
});

export const reportComment = asyncHandler(async (req, res) => {
  const { Comment } = await import('../models/comment.model.js');
  const comment = await Comment.findById(req.params.commentId);
  if (!comment || comment.status !== 'active') throw new ApiError(404, 'Comment not found');

  // The comment is only reportable if its post is readable by this viewer.
  await loadVisiblePost(req, String(comment.postId));

  const created = await claim(Report, {
    targetType: 'comment',
    targetId: comment._id,
    reporterId: req.user.id,
    reason: req.body.reason,
    note: req.body.note,
  });

  res.status(created ? 201 : 200).json({
    success: true,
    message: created ? 'Reported for review' : 'You have already reported this comment',
  });
});
