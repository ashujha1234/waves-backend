import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Comment } from '../models/comment.model.js';
import { CommentLike, PostLike, PostView, SavedPost } from '../models/engagement.model.js';
import { Post } from '../models/post.model.js';
import { exclusionFilters, loadFeedExclusions } from '../models/feedMute.model.js';
import { Report } from '../models/report.model.js';
import {
  blockedAuthorFilter,
  connectionStateFor,
  isBlockedFor,
  getConnectionIds,
  getFeedContext,
  getFeedContextKnowing,
  getProfiles,
  getMyVisibility,
  resolveCategory,
} from '../services/userService.client.js';
import {
  assertCanViewPost,
  assertVisibilityAllowed,
  allowedVisibilities,
  canViewPost,
  exploreFilter,
  feedFilter,
} from '../services/visibility.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { cursorFilter, encodeScoreCursor, mergeFilters, paginate, scoreCursorFilter } from '../utils/cursor.js';
import { buildFileName, deleteObject } from '../utils/storage.js';
import { storeImage, storeVideo } from '../utils/video.js';
import { loadViewerState, toExploreJson, toPostJson } from './postView.js';
import { IMAGE_TYPES, VIDEO_TYPES } from '../middlewares/upload.js';
import { pageMeta, readCursorPage, readTopSlice } from '../utils/pagination.js';

/**
 * Attaches author cards, viewer state and Connect-button state to a page of
 * posts.
 *
 * One profile call and two engagement queries for the whole page, rather than
 * per row. The connection state comes from the already-cached feed context, so
 * the Connect button on twenty cards costs nothing extra.
 */
const decorate = async (posts, { viewerId, token, context = null }) => {
  if (!posts.length) return [];

  const ids = posts.map((post) => String(post._id));
  const { likedIds, savedIds } = await loadViewerState(viewerId, ids);

  const wanted = new Set();
  for (const post of posts) {
    wanted.add(post.authorId);
    for (const tagged of post.taggedUserIds ?? []) wanted.add(tagged);
  }

  const profiles = token ? await getProfiles(token, [...wanted]) : new Map();

  return posts.map((post) =>
    toPostJson(post, {
      viewerId,
      likedIds,
      savedIds,
      author: profiles.get(post.authorId) ?? null,
      connectionState: context ? connectionStateFor(context, post.authorId) : null,
      taggedProfiles: (post.taggedUserIds ?? [])
        .map((id) => profiles.get(id))
        .filter(Boolean),
    })
  );
};

// --- create -----------------------------------------------------------------

/**
 * "Riya tagged you in a post" — one bell row per tagged person.
 *
 * Only to people who can actually open the post. A tag on an Only-me post, or on
 * a connections post to someone who is not a connection, would otherwise ring
 * the bell for a link that answers 404 — and would tell them the post exists,
 * which is exactly what that visibility is meant to hide.
 *
 * Recipients come from the decorated post's `taggedUsers`, i.e. ids that
 * resolved to a real profile, so a mistyped id never produces a notification for
 * an account that does not exist. Fire-and-forget, like every notify() call: a
 * slow bell never slows the post.
 */
const notifyTagged = (req, post, decorated, connectionIds) => {
  const connected = new Set(connectionIds.map(String));

  for (const person of decorated.taggedUsers ?? []) {
    const userId = String(person.userId);
    if (userId === String(req.user.id)) continue;
    if (!canViewPost(post, userId, connected.has(userId) ? [String(post.authorId)] : [])) continue;

    notify({
      userId,
      type: 'post_tagged',
      actor: {
        userId: req.user.id,
        displayName: decorated.author?.displayName ?? null,
        username: decorated.author?.username ?? null,
        avatarUrl: decorated.author?.avatarUrl ?? null,
      },
      subject: {
        kind: 'post',
        id: String(post._id),
        preview: (post.body ?? '').slice(0, 120) || null,
      },
      deepLink: `/posts/${post._id}`,
      // Per post and person: being tagged in two posts is two rows, never one.
      groupKey: `post_tagged:${post._id}:${userId}`,
    });
  }
};

/**
 * Screen 43 — one multipart call carries text, options and every file.
 *
 * The author's own profile visibility decides which post visibilities are legal,
 * so it is fetched before anything is written: a private profile cannot publish
 * publicly, and that has to be refused server-side rather than merely greyed out
 * in the client.
 *
 * Files are written before the document is created, so a failed write leaves
 * orphaned bytes rather than a post pointing at files that do not exist. The
 * catch block cleans them up.
 */
export const createPost = asyncHandler(async (req, res) => {
  const { body, visibility, categoryId, locationName, lat, lng, taggedUserIds } = req.body;
  const files = req.files ?? [];

  if (!body?.trim() && !files.length) {
    throw new ApiError(400, 'A post needs text, a photo or a video');
  }

  const authorVisibility = await getMyVisibility(req.accessToken);
  // Default to the widest thing this author is allowed to choose. A public
  // account posting without saying otherwise gets 'public'; a private one gets
  // 'connections', never a silent public post.
  const chosen = visibility ?? allowedVisibilities(authorVisibility)[0];
  assertVisibilityAllowed(chosen, authorVisibility);

  const category = await resolveCategory(req.accessToken, categoryId);

  const stored = [];
  try {
    for (const [index, file] of files.entries()) {
      const parts = [req.user.id.slice(-8), String(index + 1)];
      const fileName = buildFileName({
        kind: 'post',
        parts,
        mimeType: file.mimetype,
        originalName: file.originalname,
      });

      if (VIDEO_TYPES.includes(file.mimetype)) {
        const { key, durationSeconds, posterKey, width, height } = await storeVideo({
          fileName,
          buffer: file.buffer,
          parts,
        });
        stored.push({ key, posterKey });

        // Duration can only be measured once the bytes are on disk, so an
        // over-long clip is written and then removed.
        if (durationSeconds && durationSeconds > env.post.maxVideoSeconds + 0.5) {
          throw new ApiError(
            400,
            `${file.originalname} is ${durationSeconds.toFixed(1)}s. Videos are limited to ${env.post.maxVideoSeconds}s.`
          );
        }

        stored[stored.length - 1].media = {
          type: 'video',
          key,
          posterKey,
          durationSeconds: durationSeconds ?? null,
          width,
          height,
          mimeType: file.mimetype,
          sizeBytes: file.size,
          originalName: file.originalname,
        };
      } else if (IMAGE_TYPES.includes(file.mimetype)) {
        const { key, width, height } = await storeImage({
          folder: 'posts',
          fileName,
          buffer: file.buffer,
        });
        stored.push({
          key,
          media: {
            type: 'image',
            key,
            width,
            height,
            mimeType: file.mimetype,
            sizeBytes: file.size,
            originalName: file.originalname,
          },
        });
      }
    }

    const post = await Post.create({
      authorId: req.user.id,
      body: body ?? '',
      visibility: chosen,
      authorVisibility,
      category: category ?? { id: null, slug: null, label: null },
      location: locationName
        ? {
            name: locationName,
            point: lat === undefined ? undefined : { type: 'Point', coordinates: [lng, lat] },
          }
        : { name: null },
      taggedUserIds: taggedUserIds ?? [],
      media: stored.map((entry) => entry.media),
    });

    // Fresh when anyone is tagged: a cached list can miss a connection made in
    // the last CONNECTION_CACHE_SECONDS, and the tag notification would be lost.
    const context = await getFeedContext(req.accessToken, req.user.id, {
      force: (taggedUserIds ?? []).length > 0,
    });
    const [decorated] = await decorate([post], {
      viewerId: req.user.id,
      token: req.accessToken,
      context,
    });

    notifyTagged(req, post, decorated, context?.connectionIds ?? []);

    res.status(201).json({ success: true, data: decorated });
  } catch (error) {
    // Nothing references these files yet, so removing them is safe and keeps a
    // rejected upload from leaving bytes behind forever.
    for (const entry of stored) {
      await deleteObject({ key: entry.key });
      if (entry.posterKey) await deleteObject({ key: entry.posterKey });
    }
    throw error;
  }
});

// --- read -------------------------------------------------------------------

/**
 * Screen 42, Posts tab — three sources in one chronological stream: my posts, my
 * connections' posts, and public posts by people I am not connected to whose
 * category matches the interests I picked at step 5.
 *
 * That third source is why the cards carry a Connect button: some of these
 * authors are strangers whose post simply matched an interest.
 *
 * The `category` query parameter narrows all three, which is what the
 * All / Music / Sports / Art chips do. It is a filter on top of the audience
 * rules, never a way around them.
 */
export const listFeed = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const limit = q.limit;
  const [context, exclusions] = await Promise.all([
    getFeedContext(req.accessToken, req.user.id),
    loadFeedExclusions(req.user.id),
  ]);

  /**
   * No chip (`?category=` empty, the "All" tab): strangers are bounded by the
   * viewer's own picked interests — Explore-style browsing of a category
   * nobody picked belongs to the Explore tab, not here.
   *
   * A specific chip is different: it is the viewer explicitly asking for one
   * category, so it becomes the stranger filter directly, picked or not. A
   * chip outside the viewer's picks used to contribute no strangers at all —
   * only their own and their connections' posts in that category — but a
   * chip is a deliberate ask, not passive discovery, so a tapped category now
   * surfaces everyone's public posts in it, the same as a picked one would.
   */
  const picked = context.interestCategoryIds.map(String);
  const chip = req.query.category ? String(req.query.category) : null;
  const categories = chip ? [chip] : picked;

  /**
   * `mergeFilters`, not a plain spread. `feedFilter(...)` and `cursorFilter(...)`
   * each carry a top-level `$or` — spreading them together lets the second
   * silently replace the first, which is how every page past the first used to
   * drop the audience filter entirely. See the note on `mergeFilters` itself.
   */
  const filter = mergeFilters(
    feedFilter(req.user.id, context.connectionIds, categories),
    cursorFilter(req.query.cursor),
    req.query.category ? { 'category.id': req.query.category } : null,
    // "Not interested" posts and muted people (post options sheet).
    ...exclusionFilters(exclusions),
    blockedAuthorFilter(context)
  );

  const docs = await Post.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1);

  const { page, nextCursor } = paginate(docs, limit);

  res.status(200).json({
    success: true,
    data: {
      posts: await decorate(page, {
        viewerId: req.user.id,
        token: req.accessToken,
        context,
      }),
      nextCursor,
      ...pageMeta(q),
      sources: {
        mine: true,
        connections: context.connectionIds.length,
        discoveryCategories: categories.length,
      },
    },
  });
});

/**
 * Screen 48, Explore — trending public posts by people the viewer is **not**
 * connected to, media only.
 *
 * Ranked by `trending.score`, not recency: Explore is for discovery, and the
 * newest thing posted is not the most worth discovering. Own posts and
 * connections' posts are left out because they already have a home in the Posts
 * tab.
 *
 * `?sort=recent` still gives the chronological ordering, which is useful for
 * debugging a ranking that looks wrong and cheap to keep.
 *
 * The cursor matches whichever sort is in play, so the full-screen viewer keeps
 * swiping through the same list the grid was showing.
 */
export const listExplore = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const limit = q.limit;
  const [context, exclusions] = await Promise.all([
    getFeedContext(req.accessToken, req.user.id),
    loadFeedExclusions(req.user.id),
  ]);
  const byRecent = req.query.sort === 'recent';

  const baseFilter = {
    ...exploreFilter({
      viewerId: req.user.id,
      connectionIds: context.connectionIds,
      // The window applies to trending only. "Recent" is already ordered by
      // time, so bounding it would just hide older posts for no reason.
      windowDays: byRecent ? undefined : env.post.trendingWindowDays,
    }),
    ...(byRecent ? cursorFilter(req.query.cursor) : scoreCursorFilter(req.query.cursor)),
    ...(req.query.category ? { 'category.id': req.query.category } : {}),
    ...(req.query.type ? { 'media.0.type': req.query.type } : {}),
  };
  // Merged, not spread: exploreFilter already sets authorId (own + connections).
  const filter = mergeFilters(baseFilter, ...exclusionFilters(exclusions), blockedAuthorFilter(context));

  const docs = await Post.find(filter)
    .sort(byRecent ? { createdAt: -1, _id: -1 } : { 'trending.score': -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const { page, nextCursor } = paginate(docs, limit, byRecent ? undefined : encodeScoreCursor);

  /**
   * Both lookups are per page, not per tile: two queries for the like/save state
   * and one call to user-service for every author on the page. The grid hands
   * these straight to the full-screen viewer, which would otherwise open on an
   * unfilled like button and a nameless author and correct itself a moment later.
   */
  const [{ likedIds, savedIds }, profiles] = await Promise.all([
    loadViewerState(
      req.user.id,
      page.map((doc) => String(doc._id))
    ),
    getProfiles(
      req.accessToken,
      page.map((doc) => doc.authorId)
    ),
  ]);

  res.status(200).json({
    success: true,
    data: {
      items: page.map((doc) =>
        toExploreJson(doc, {
          likedIds,
          savedIds,
          author: profiles.get(doc.authorId) ?? null,
          connectionState: connectionStateFor(context, doc.authorId),
        })
      ),
      nextCursor,
      ...pageMeta(q),
      sort: byRecent ? 'recent' : 'trending',
      trendingWindowDays: byRecent ? null : env.post.trendingWindowDays,
    },
  });
});

export const getPost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');

  const context = await getFeedContextKnowing(req.accessToken, req.user.id, post.authorId);
  if (isBlockedFor(context, post.authorId)) throw new ApiError(404, 'Post not found');
  assertCanViewPost(post, req.user.id, context.connectionIds);

  const [decorated] = await decorate([post], {
    viewerId: req.user.id,
    token: req.accessToken,
    context,
  });
  res.status(200).json({ success: true, data: decorated });
});

/**
 * The share-link target. Authentication is optional here — a link pasted into a
 * chat has to open for someone who is not signed in.
 *
 * An unauthenticated viewer only ever reaches a public post by a public account.
 * Anything else answers 404, not 403: confirming the post exists is itself the
 * information being protected.
 */
export const getPostByShareCode = asyncHandler(async (req, res) => {
  const post = await Post.findOne({ shareCode: req.params.shareCode });
  if (!post) throw new ApiError(404, 'Post not found');

  const viewerId = req.user?.id ?? null;
  const context =
    viewerId && req.accessToken ? await getFeedContextKnowing(req.accessToken, viewerId, post.authorId) : null;

  if (isBlockedFor(context, post.authorId)) throw new ApiError(404, 'Post not found');
  assertCanViewPost(post, viewerId, context?.connectionIds ?? []);

  const [decorated] = await decorate([post], {
    viewerId,
    token: req.accessToken,
    context,
  });
  res.status(200).json({ success: true, data: decorated });
});

/**
 * The profile grid — your own or somebody else's, filtered by what the viewer
 * may see. `req.params.userId` is absent on `/posts/me`, which is the whole
 * point of that route existing: the caller does not have to already know its
 * own id to ask for its own posts, the same convenience `/users/me/connections`
 * offers over `/users/{userId}/connections`.
 */
export const listUserPosts = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const limit = q.limit;
  const authorId = req.params.userId ?? req.user.id;
  const isSelf = authorId === req.user.id;
  const context = await getFeedContextKnowing(req.accessToken, req.user.id, authorId);
  const { connectionIds } = context;
  const isConnected = connectionIds.includes(authorId);

  // Blocked either way: an empty grid, the same answer as a private stranger.
  if (isBlockedFor(context, authorId)) {
    return res.status(200).json({ success: true, data: { posts: [], nextCursor: null, ...pageMeta(q) } });
  }

  const visibilities = isSelf
    ? ['public', 'connections', 'private']
    : isConnected
      ? ['public', 'connections']
      : ['public'];

  const filter = {
    authorId,
    status: 'active',
    visibility: { $in: visibilities },
    // A stranger sees nothing at all from a private account.
    ...(isSelf || isConnected ? {} : { authorVisibility: 'public' }),
    ...cursorFilter(req.query.cursor),
  };

  const docs = await Post.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1);

  const { page, nextCursor } = paginate(docs, limit);

  res.status(200).json({
    success: true,
    data: {
      posts: await decorate(page, { viewerId: req.user.id, token: req.accessToken }),
      nextCursor,
      ...pageMeta(q),
    },
  });
});

/**
 * How many posts this person has, as the viewer is allowed to see them.
 *
 * The "24 Posts" figure in the profile stats bar. Its own endpoint rather than a
 * `total` on `listUserPosts`, because that list is cursor-paginated on purpose —
 * a feed does not know how many pages it has, and bolting a `countDocuments` onto
 * every page fetch would pay for a count nobody reads after the first page.
 *
 * The visibility rules are the same ones the list applies, and deliberately so:
 * a count of 24 above a grid a stranger can only see 6 of would read as a bug.
 * Kept next to `listUserPosts` so the two filters are edited together.
 */
export const countUserPosts = asyncHandler(async (req, res) => {
  const authorId = req.params.userId ?? req.user.id;
  const isSelf = authorId === req.user.id;
  const context = await getFeedContextKnowing(req.accessToken, req.user.id, authorId);
  const { connectionIds } = context;
  const isConnected = connectionIds.includes(authorId);

  if (isBlockedFor(context, authorId)) {
    return res.status(200).json({ success: true, data: { userId: authorId, count: 0 } });
  }

  const visibilities = isSelf
    ? ['public', 'connections', 'private']
    : isConnected
      ? ['public', 'connections']
      : ['public'];

  const count = await Post.countDocuments({
    authorId,
    status: 'active',
    visibility: { $in: visibilities },
    ...(isSelf || isConnected ? {} : { authorVisibility: 'public' }),
  });

  res.status(200).json({ success: true, data: { userId: authorId, count } });
});

/** Header search — post text. People come from user-service's own search. */
export const searchPosts = asyncHandler(async (req, res) => {
  const query = String(req.query.q ?? '').trim();
  if (query.length < 2) throw new ApiError(400, 'Search needs at least 2 characters');

  const q = readTopSlice(req.query);
  const limit = q.limit;
  const context = await getFeedContext(req.accessToken, req.user.id);
  const { connectionIds } = context;
  const blocked = blockedAuthorFilter(context);

  // Search spans what the viewer may already read: their own feed plus public
  // posts. Without the visibility clause, search would become a way to read
  // posts the feed correctly hides.
  const docs = await Post.find({
    $text: { $search: query },
    status: 'active',
    $or: [
      { authorId: req.user.id },
      { authorId: { $in: connectionIds }, visibility: { $in: ['public', 'connections'] } },
      { visibility: 'public', authorVisibility: 'public' },
    ],
    ...(blocked ?? {}),
  })
    .sort({ score: { $meta: 'textScore' }, createdAt: -1 })
    .limit(limit);

  res.status(200).json({
    success: true,
    data: {
      posts: await decorate(docs, { viewerId: req.user.id, token: req.accessToken }),
      ...pageMeta(q),
    },
  });
});

// --- update and delete ------------------------------------------------------

/**
 * Text, visibility, category and location only. Media is immutable — swapping
 * the photo under a post that already carries likes and comments would
 * misrepresent what people responded to.
 */
export const updatePost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');
  if (post.authorId !== req.user.id) throw new ApiError(403, 'You can only edit your own posts');
  if (post.status !== 'active') throw new ApiError(409, 'This post has been removed');

  const { body, visibility, categoryId, locationName } = req.body;

  if (visibility) {
    // Re-read rather than trust the stored copy: the profile may have flipped
    // since this post was written.
    const authorVisibility = await getMyVisibility(req.accessToken);
    assertVisibilityAllowed(visibility, authorVisibility);
    post.authorVisibility = authorVisibility;
    post.visibility = visibility;
  }

  if (body !== undefined) post.body = body;
  if (locationName !== undefined) post.location.name = locationName;

  if (categoryId !== undefined) {
    post.category = categoryId
      ? await resolveCategory(req.accessToken, categoryId)
      : { id: null, slug: null, label: null };
  }

  await post.save();

  const [decorated] = await decorate([post], { viewerId: req.user.id, token: req.accessToken });
  res.status(200).json({ success: true, data: decorated });
});

/**
 * A real delete, not a soft one — the author asked for it gone.
 *
 * Comments, likes, saves and views go with it, along with the files. Admin
 * takedowns are the soft path, because those need an audit trail.
 */
export const deletePost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');
  if (post.authorId !== req.user.id) throw new ApiError(403, 'You can only delete your own posts');

  const postId = post._id;
  const commentIds = await Comment.find({ postId }).distinct('_id');

  await Promise.all([
    Comment.deleteMany({ postId }),
    CommentLike.deleteMany({ commentId: { $in: commentIds } }),
    PostLike.deleteMany({ postId }),
    SavedPost.deleteMany({ postId }),
    PostView.deleteMany({ postId }),
    Report.deleteMany({ targetType: 'post', targetId: postId }),
  ]);

  for (const media of post.media) {
    await deleteObject({ key: media.key });
    if (media.posterKey) await deleteObject({ key: media.posterKey });
  }

  await post.deleteOne();

  res.status(204).send();
});

export { decorate };

/** Guard used by the engagement routes: the post must exist and be readable. */
export const loadVisiblePost = async (req, postId) => {
  if (!mongoose.isValidObjectId(postId)) throw new ApiError(404, 'Post not found');

  const post = await Post.findById(postId);
  if (!post) throw new ApiError(404, 'Post not found');

  const context = await getFeedContextKnowing(req.accessToken, req.user.id, post.authorId);
  // Blocked either way: the post does not exist for this viewer — no like,
  // save, view, report or comment.
  if (isBlockedFor(context, post.authorId)) throw new ApiError(404, 'Post not found');
  // Kept for the comment routes, which hide blocked people's comments too.
  req.feedContext = context;
  return assertCanViewPost(post, req.user.id, context.connectionIds);
};
