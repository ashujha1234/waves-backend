import mongoose from 'mongoose';

import { HiddenPost, MutedAuthor } from '../models/feedMute.model.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadVisiblePost } from './post.controller.js';

const DUPLICATE_KEY = 11000;

/** Insert, treating "already there" as success — both switches are idempotent. */
const upsert = async (Model, doc) => {
  try {
    await Model.create(doc);
    return true;
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return false;
    throw error;
  }
};

/** POST /posts/:id/not-interested — hide this post from my feed and Explore. */
export const hidePost = asyncHandler(async (req, res) => {
  const post = await loadVisiblePost(req, req.params.id);
  if (post.authorId === req.user.id) throw new ApiError(400, 'You cannot hide your own post');

  const changed = await upsert(HiddenPost, { userId: req.user.id, postId: post._id });
  res.status(200).json({
    success: true,
    message: 'We will show you fewer posts like this',
    data: { postId: String(post._id), hidden: true, changed },
  });
});

/** DELETE /posts/:id/not-interested — the "Undo" on the snackbar. */
export const unhidePost = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Post not found');
  const result = await HiddenPost.deleteOne({ userId: req.user.id, postId: req.params.id });
  res.status(200).json({
    success: true,
    data: { postId: req.params.id, hidden: false, changed: result.deletedCount > 0 },
  });
});

/** POST /posts/muted/:userId — stop seeing this person's posts and stories. */
export const muteAuthor = asyncHandler(async (req, res) => {
  const authorId = req.params.userId;
  if (!mongoose.isValidObjectId(authorId)) throw new ApiError(400, 'Invalid user id');
  if (authorId === req.user.id) throw new ApiError(400, 'You cannot mute yourself');

  const changed = await upsert(MutedAuthor, { userId: req.user.id, authorId });
  res.status(200).json({
    success: true,
    message: 'Muted. You will not see their posts or stories.',
    data: { userId: authorId, muted: true, changed },
  });
});

/** DELETE /posts/muted/:userId */
export const unmuteAuthor = asyncHandler(async (req, res) => {
  const result = await MutedAuthor.deleteOne({ userId: req.user.id, authorId: req.params.userId });
  res.status(200).json({
    success: true,
    data: { userId: req.params.userId, muted: false, changed: result.deletedCount > 0 },
  });
});

/** GET /posts/muted — the people I muted, newest first, for an Unmute list. */
export const listMuted = asyncHandler(async (req, res) => {
  const rows = await MutedAuthor.find({ userId: req.user.id }).sort({ createdAt: -1 }).limit(200).lean();
  const profiles = await getProfiles(
    req.accessToken,
    rows.map((row) => row.authorId)
  );

  res.status(200).json({
    success: true,
    data: {
      users: rows.map((row) => ({
        userId: row.authorId,
        profile: profiles.get(row.authorId) ?? null,
        mutedAt: row.createdAt,
      })),
    },
  });
});
