import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Story, StoryLike, StoryView, liveFilter } from '../models/story.model.js';
import { tellChatStoryLiked } from '../services/chatService.client.js';
import { notify } from '../services/notification.client.js';
import { loadFeedExclusions } from '../models/feedMute.model.js';
import { getFeedContext, getFeedContextKnowing, getProfiles, isBlockedFor } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildFileName, deleteObject } from '../utils/storage.js';
import { buildDimensions, buildPublicUrl } from '../utils/storage.js';
import { storeImage, storeVideo } from '../utils/video.js';
import { IMAGE_TYPES, VIDEO_TYPES } from '../middlewares/upload.js';

/**
 * Stories are connections-only, always.
 *
 * There is no visibility field to check and no public case to guard, so the rule
 * is expressed once, here: you may read a story if it is yours, or if you are
 * connected to its author. Nothing else.
 */
const canView = (story, viewerId, connectionIds) =>
  String(story.authorId) === String(viewerId) ||
  connectionIds.some((id) => String(id) === String(story.authorId));

const toStoryJson = (story, { viewerId, seenIds, likedIds } = {}) => {
  const json = typeof story.toJSON === 'function' ? story.toJSON() : { ...story };
  const id = String(json.id ?? json._id);
  const isMine = Boolean(viewerId) && String(json.authorId) === String(viewerId);

  return {
    id,
    authorId: json.authorId,
    media: {
      type: json.media.type,
      url: buildPublicUrl(json.media.key),
      posterUrl: buildPublicUrl(json.media.posterKey),
      durationSeconds: json.media.durationSeconds ?? null,
      ...buildDimensions(json.media),
      mimeType: json.media.mimeType,
      sizeBytes: json.media.sizeBytes,
    },
    caption: json.caption ?? '',
    location: json.location?.name
      ? {
          name: json.location.name,
          lat: json.location.point?.coordinates?.[1] ?? null,
          lng: json.location.point?.coordinates?.[0] ?? null,
        }
      : null,
    isMine,
    viewedByMe: seenIds ? seenIds.has(id) : false,
    // The heart. Always false on your own story — you cannot like it.
    likedByMe: likedIds ? likedIds.has(id) : false,
    // Only the author is told how many people watched, or liked.
    viewCount: isMine ? json.viewCount : undefined,
    likeCount: isMine ? json.likeCount ?? 0 : undefined,
    createdAt: json.createdAt,
    expiresAt: json.expiresAt,
  };
};

/** Which of these stories the viewer has a row for — one query for the page. */
const loadMarked = async (Model, viewerId, storyIds) => {
  if (!viewerId || !storyIds.length) return new Set();

  const rows = await Model.find({ userId: viewerId, storyId: { $in: storyIds } })
    .select('storyId')
    .lean();

  return new Set(rows.map((row) => String(row.storyId)));
};

/** Watched — the grey ring. */
const loadSeen = (viewerId, storyIds) => loadMarked(StoryView, viewerId, storyIds);
/** Liked — the filled heart. */
const loadLiked = (viewerId, storyIds) => loadMarked(StoryLike, viewerId, storyIds);

// --- create -----------------------------------------------------------------

/**
 * Screen 47 — the editor's "Post" button.
 *
 * Any text the user added with `Aa` is already burned into the image by the
 * client, so one flattened file arrives and there is nothing to render here.
 *
 * The file is written before the document is created, so a failed write leaves
 * bytes rather than a story pointing at nothing. The catch block removes them.
 */
export const createStory = asyncHandler(async (req, res) => {
  const file = req.file;
  if (!file) throw new ApiError(400, 'A story needs a photo or a video.');

  const { caption, locationName, lat, lng } = req.body;
  const parts = [req.user.id.slice(-8), 'story'];
  const fileName = buildFileName({
    kind: 'story',
    parts,
    mimeType: file.mimetype,
    originalName: file.originalname,
  });

  let key = null;
  let posterKey = null;

  try {
    let durationSeconds = null;
    let width = null;
    let height = null;

    if (VIDEO_TYPES.includes(file.mimetype)) {
      const stored = await storeVideo({ fileName, buffer: file.buffer, parts, folder: 'stories' });
      key = stored.key;
      posterKey = stored.posterKey;
      durationSeconds = stored.durationSeconds;
      width = stored.width;
      height = stored.height;

      // Duration can only be measured once the bytes are on disk, so an
      // over-long clip is written and then removed.
      if (durationSeconds && durationSeconds > env.story.videoMaxSeconds + 0.5) {
        throw new ApiError(
          400,
          `That clip is ${durationSeconds.toFixed(1)}s. Stories are limited to ${env.story.videoMaxSeconds}s.`
        );
      }
    } else if (IMAGE_TYPES.includes(file.mimetype)) {
      const stored = await storeImage({ folder: 'stories', fileName, buffer: file.buffer });
      key = stored.key;
      width = stored.width;
      height = stored.height;
    } else {
      throw new ApiError(400, `Unsupported file type ${file.mimetype}.`);
    }

    const story = await Story.create({
      authorId: req.user.id,
      media: {
        type: VIDEO_TYPES.includes(file.mimetype) ? 'video' : 'image',
        key,
        posterKey,
        durationSeconds,
        width,
        height,
        mimeType: file.mimetype,
        sizeBytes: file.size,
      },
      caption: caption ?? '',
      location: locationName
        ? {
            name: locationName,
            point: lat === undefined ? undefined : { type: 'Point', coordinates: [lng, lat] },
          }
        : { name: null },
      expiresAt: Story.expiryFromNow(),
    });

    res.status(201).json({
      success: true,
      message: 'Story posted.',
      data: toStoryJson(story, { viewerId: req.user.id, seenIds: new Set() }),
    });
  } catch (error) {
    if (key) await deleteObject({ key });
    if (posterKey) await deleteObject({ key: posterKey });
    throw error;
  }
});

// --- read -------------------------------------------------------------------

/**
 * The avatar row on the home screen.
 *
 * Grouped by author rather than a flat list, because the row renders one circle
 * per person. `hasUnseen` is what colours the ring — without it the client
 * cannot tell a watched circle from an unwatched one, which is the entire point
 * of the row.
 *
 * Rings with something unseen come first, then by most recent. The viewer's own
 * stories are returned separately as `mine`, so the client can render the `Add`
 * circle with its own ring and not have to find itself in the list.
 */
export const listStoryFeed = asyncHandler(async (req, res) => {
  const [context, { mutedAuthorIds }] = await Promise.all([
    getFeedContext(req.accessToken, req.user.id),
    loadFeedExclusions(req.user.id),
  ]);
  // Muted people drop out of the row; tapping their profile still works.
  const muted = new Set(mutedAuthorIds);
  const authorIds = [
    req.user.id,
    ...context.connectionIds.filter((id) => !muted.has(String(id)) && !isBlockedFor(context, id)),
  ];

  const stories = await Story.find({ authorId: { $in: authorIds }, ...liveFilter() })
    .sort({ createdAt: 1 })
    .lean();

  const storyIds = stories.map((story) => story._id);
  const [seenIds, likedIds] = await Promise.all([
    loadSeen(req.user.id, storyIds),
    loadLiked(req.user.id, storyIds),
  ]);
  const profiles = await getProfiles(req.accessToken, authorIds);

  const byAuthor = new Map();
  for (const story of stories) {
    if (!byAuthor.has(story.authorId)) byAuthor.set(story.authorId, []);
    byAuthor.get(story.authorId).push(story);
  }

  const toRing = (authorId) => {
    const own = byAuthor.get(authorId) ?? [];
    const items = own.map((story) =>
      toStoryJson(story, { viewerId: req.user.id, seenIds, likedIds })
    );

    return {
      author: profiles.get(authorId) ?? { userId: authorId },
      storyCount: items.length,
      hasUnseen: items.some((story) => !story.viewedByMe),
      latestAt: items.length ? items[items.length - 1].createdAt : null,
      stories: items,
    };
  };

  const rings = [...byAuthor.keys()]
    .filter((authorId) => authorId !== req.user.id)
    .map(toRing)
    .sort((a, b) => {
      // Unseen first — that is what the row is for. Then most recent.
      if (a.hasUnseen !== b.hasUnseen) return a.hasUnseen ? -1 : 1;
      return new Date(b.latestAt) - new Date(a.latestAt);
    });

  res.status(200).json({
    success: true,
    data: {
      // Separate from `rings` so the client can render the "Add" circle with the
      // viewer's own ring without having to find itself in the list.
      mine: byAuthor.has(req.user.id) ? toRing(req.user.id) : null,
      rings,
      // A brand-new account is connected to nobody, so the row is empty. Said
      // plainly rather than left for the client to infer from an empty array.
      isEmpty: rings.length === 0,
      expiresAfterHours: env.story.ttlHours,
    },
  });
});

/** One person's live stories — tapping their circle. */
export const listUserStories = asyncHandler(async (req, res) => {
  const authorId = req.params.userId;
  const context = await getFeedContextKnowing(req.accessToken, req.user.id, authorId);

  const allowed =
    authorId === req.user.id ||
    (!isBlockedFor(context, authorId) && context.connectionIds.some((id) => String(id) === String(authorId)));

  // 404 rather than 403: whether someone has a story running is not a stranger's
  // business, and confirming it would leak that they are active.
  if (!allowed) throw new ApiError(404, 'No stories found.');

  const stories = await Story.find({ authorId, ...liveFilter() }).sort({ createdAt: 1 });
  const storyIds = stories.map((story) => story._id);
  const [seenIds, likedIds] = await Promise.all([
    loadSeen(req.user.id, storyIds),
    loadLiked(req.user.id, storyIds),
  ]);
  const profiles = await getProfiles(req.accessToken, [authorId]);

  res.status(200).json({
    success: true,
    data: {
      author: profiles.get(authorId) ?? { userId: authorId },
      storyCount: stories.length,
      stories: stories.map((story) =>
        toStoryJson(story, { viewerId: req.user.id, seenIds, likedIds })
      ),
    },
  });
});

/** My own stories, with view counts. */
export const listMyStories = asyncHandler(async (req, res) => {
  const stories = await Story.find({ authorId: req.user.id, ...liveFilter() }).sort({
    createdAt: 1,
  });

  res.status(200).json({
    success: true,
    data: {
      storyCount: stories.length,
      stories: stories.map((story) => toStoryJson(story, { viewerId: req.user.id })),
    },
  });
});

const loadVisibleStory = async (req, storyId) => {
  if (!mongoose.isValidObjectId(storyId)) throw new ApiError(404, 'Story not found.');

  const story = await Story.findOne({ _id: storyId, ...liveFilter() });
  if (!story) throw new ApiError(404, 'Story not found.');

  const context = await getFeedContextKnowing(req.accessToken, req.user.id, story.authorId);
  if (isBlockedFor(context, story.authorId) || !canView(story, req.user.id, context.connectionIds)) {
    throw new ApiError(404, 'Story not found.');
  }

  return story;
};

export const getStory = asyncHandler(async (req, res) => {
  const story = await loadVisibleStory(req, req.params.id);
  const [seenIds, likedIds] = await Promise.all([
    loadSeen(req.user.id, [story._id]),
    loadLiked(req.user.id, [story._id]),
  ]);

  res.status(200).json({
    success: true,
    data: toStoryJson(story, { viewerId: req.user.id, seenIds, likedIds }),
  });
});

// --- likes ------------------------------------------------------------------

/**
 * The heart in the story viewer. One endpoint for both directions, the same
 * contract as POST /posts/{id}/like: send `{ "like": true }` or
 * `{ "like": false }` — the state the heart should end in.
 *
 * Idempotent. The unique index on (story, liker) decides whether a tap is the
 * first, and `likeCount` moves only when a row was actually created or removed,
 * so a double tap cannot inflate it; `changed: false` means it was already in
 * that state.
 *
 * The count is not returned — like `viewCount`, only the author is told how
 * many. Your own story cannot be liked; that is a 400 rather than a silent
 * no-op, because a client that offers the heart there has a bug worth seeing.
 */
export const toggleStoryLike = asyncHandler(async (req, res) => {
  const story = await loadVisibleStory(req, req.params.id);
  if (String(story.authorId) === String(req.user.id)) {
    throw new ApiError(400, 'You cannot like your own story.');
  }

  const { like } = req.body;
  let changed;

  if (like) {
    try {
      await StoryLike.create({ storyId: story._id, userId: req.user.id });
      changed = true;
    } catch (error) {
      if (error?.code !== 11000) throw error;
      changed = false;
    }
    if (changed) {
      await Story.updateOne({ _id: story._id }, { $inc: { likeCount: 1 } });
      notifyStoryLiked(req, story);
    }
  } else {
    const removed = await StoryLike.findOneAndDelete({ storyId: story._id, userId: req.user.id });
    changed = Boolean(removed);
    if (changed) {
      await Story.updateOne({ _id: story._id, likeCount: { $gt: 0 } }, { $inc: { likeCount: -1 } });
    }
  }

  res.status(200).json({ success: true, data: { liked: like, changed } });
});

/**
 * Grouped per story, so ten likes on one story are one bell row. Fire-and-forget
 * — see notification.client.js — so a slow notification-service never slows the
 * heart.
 */
const notifyStoryLiked = async (req, story) => {
  try {
    const profiles = await getProfiles(req.accessToken, [req.user.id]);
    const me = profiles.get(req.user.id);

    notify({
      userId: story.authorId,
      type: 'story_liked',
      actor: {
        userId: req.user.id,
        displayName: me?.displayName ?? null,
        username: me?.username ?? null,
        avatarUrl: me?.avatarUrl ?? null,
      },
      subject: { kind: 'story', id: String(story._id), preview: story.caption || null },
      deepLink: `/stories/${story._id}`,
      groupKey: `story_liked:${story._id}`,
    });

    // Chat slice 6b: "liked your story" in their 1:1, once per story.
    tellChatStoryLiked({
      likerId: String(req.user.id),
      authorId: String(story.authorId),
      story: {
        id: String(story._id),
        mediaType: story.media.type,
        thumbnailUrl: buildPublicUrl(story.media.type === 'video' ? story.media.posterKey : story.media.key),
        expiresAt: story.expiresAt,
      },
      liker: { displayName: me?.displayName ?? null, username: me?.username ?? null, avatarUrl: me?.avatarUrl ?? null },
    });
  } catch {
    // Never fail the like over the bell.
  }
};

// --- views ------------------------------------------------------------------

/**
 * Marks a story watched. Counted once per viewer, never for the author.
 *
 * Insert first, then count: the unique index decides whether this is the first
 * watch, and the counter moves only for the insert that created a row. Checking
 * first would let two simultaneous opens both pass and double-count.
 */
export const viewStory = asyncHandler(async (req, res) => {
  const story = await loadVisibleStory(req, req.params.id);

  if (String(story.authorId) === String(req.user.id)) {
    return res
      .status(200)
      .json({ success: true, data: { viewedByMe: true, counted: false } });
  }

  let created = true;
  try {
    await StoryView.create({ storyId: story._id, userId: req.user.id });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    created = false;
  }

  if (created) await Story.updateOne({ _id: story._id }, { $inc: { viewCount: 1 } });

  return res.status(200).json({ success: true, data: { viewedByMe: true, counted: created } });
});

/** Who watched it. The author only — nobody else gets to see that list. */
export const listStoryViewers = asyncHandler(async (req, res) => {
  const story = await Story.findOne({ _id: req.params.id, ...liveFilter() });
  if (!story) throw new ApiError(404, 'Story not found.');
  if (String(story.authorId) !== String(req.user.id)) {
    throw new ApiError(403, 'Only the author can see who viewed a story.');
  }

  const [views, likes] = await Promise.all([
    StoryView.find({ storyId: story._id }).sort({ createdAt: -1 }).lean(),
    StoryLike.find({ storyId: story._id }).select('userId').lean(),
  ]);
  const likers = new Set(likes.map((like) => like.userId));
  const profiles = await getProfiles(req.accessToken, views.map((view) => view.userId));

  res.status(200).json({
    success: true,
    data: {
      viewCount: story.viewCount,
      likeCount: story.likeCount ?? 0,
      viewers: views.map((view) => ({
        ...(profiles.get(view.userId) ?? { userId: view.userId }),
        viewedAt: view.createdAt,
        // The small heart on a viewer row.
        liked: likers.has(view.userId),
      })),
    },
  });
});

// --- delete -----------------------------------------------------------------

/** The author removing their own story early. Files go with it. */
export const deleteStory = asyncHandler(async (req, res) => {
  const story = await Story.findById(req.params.id);
  if (!story) throw new ApiError(404, 'Story not found.');
  if (String(story.authorId) !== String(req.user.id)) {
    throw new ApiError(403, 'You can only delete your own stories.');
  }

  await deleteObject({ key: story.media.key });
  if (story.media.posterKey) await deleteObject({ key: story.media.posterKey });

  await Promise.all([
    story.deleteOne(),
    StoryView.deleteMany({ storyId: story._id }),
    StoryLike.deleteMany({ storyId: story._id }),
  ]);

  res.status(204).send();
});
