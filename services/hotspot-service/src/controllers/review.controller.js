import mongoose from 'mongoose';

import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { REVIEW_HIGHLIGHTS, Review } from '../models/review.model.js';
import { notify } from '../services/notification.client.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readPagination } from '../utils/pagination.js';

/**
 * Recomputes the hotspot's rating from its reviews.
 *
 * An average maintained incrementally needs the old value to back out on every
 * edit, and one missed edit leaves a figure nobody can reconstruct. Twelve rows
 * average in microseconds; the denormalised copy on the hotspot is there to save
 * the *read* on a card, not the write.
 */
const syncRating = async (hotspotId) => {
  const [totals] = await Review.aggregate([
    { $match: { hotspot: new mongoose.Types.ObjectId(String(hotspotId)) } },
    { $group: { _id: null, average: { $avg: '$rating' }, count: { $sum: 1 } } },
  ]);

  const rating = {
    average: Math.round((totals?.average ?? 0) * 10) / 10,
    count: totals?.count ?? 0,
  };

  await Hotspot.updateOne({ _id: hotspotId }, { $set: { rating } });
  return rating;
};

/**
 * A review as anybody other than its author sees it.
 *
 * "Post anonymously" withholds the name, handle and photo — and the `userId`,
 * which would identify the author just as well to anyone holding a profile
 * lookup. The author still gets their own review back whole, with `mine: true`,
 * so the edit screen can pre-fill it.
 */
const toPublicReview = (review, viewerId) => {
  const json = review.toJSON();
  const mine = review.userId === viewerId;
  if (json.anonymous && !mine) {
    json.userId = null;
    json.displayName = null;
    json.username = null;
    json.avatarUrl = null;
  }
  // A deleted account reads as "Deleted user" to everyone — see `authorDeleted`.
  if (json.authorDeleted) {
    json.userId = null;
    json.displayName = 'Deleted user';
    json.username = null;
    json.avatarUrl = null;
  }
  return { ...json, mine };
};

/** "Friendly crowd · 7" — how often each chip was picked on one hotspot. */
const highlightCounts = async (hotspotId) => {
  const rows = await Review.aggregate([
    { $match: { hotspot: new mongoose.Types.ObjectId(String(hotspotId)) } },
    { $unwind: '$highlights' },
    { $group: { _id: '$highlights', count: { $sum: 1 } } },
  ]);
  const by = new Map(rows.map((r) => [r._id, r.count]));
  return REVIEW_HIGHLIGHTS.map((h) => ({ ...h, count: by.get(h.key) ?? 0 }));
};

/** The host's own score across this hotspot's reviews — "Rate the host". */
const hostRatingFor = async (hotspotId) => {
  const [totals] = await Review.aggregate([
    { $match: { hotspot: new mongoose.Types.ObjectId(String(hotspotId)), hostRating: { $ne: null } } },
    { $group: { _id: null, average: { $avg: '$hostRating' }, count: { $sum: 1 } } },
  ]);
  return { average: Math.round((totals?.average ?? 0) * 10) / 10, count: totals?.count ?? 0 };
};

/**
 * Writing a review.
 *
 * Only somebody who was **checked in** may review. Not "joined" — joining is a
 * promise, and a review from someone who never turned up is worth nothing to the
 * next person reading it. That is also the reason check-in exists as a distinct
 * fact rather than being folded into the join.
 *
 * Re-posting edits the existing review rather than erroring. Changing your mind
 * about an event you attended is legitimate; the unique index keeps it to one
 * opinion per person. Fields left out of an edit keep their value.
 */
export const createReview = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId === req.user.id) throw new ApiError(409, 'You cannot review your own hotspot');

  if (hotspot.phase() !== 'past') {
    throw new ApiError(409, 'Wait until it has happened');
  }

  const participant = await Participant.findOne({
    hotspot: hotspot._id,
    userId: req.user.id,
  }).select('checkedInAt');

  if (!participant) throw new ApiError(403, 'Only people who went can review it');
  if (!participant.checkedInAt) {
    throw new ApiError(403, 'The host did not check you in, so this cannot be reviewed');
  }

  const profiles = await getProfiles(req.accessToken, [req.user.id]);
  const profile = profiles.get(req.user.id);

  const set = {
    rating: req.body.rating,
    comment: req.body.comment ?? null,
    displayName: profile?.displayName ?? null,
    username: profile?.username ?? null,
    avatarUrl: profile?.avatarUrl ?? null,
  };
  if (req.body.highlights !== undefined) set.highlights = req.body.highlights;
  if (req.body.hostRating !== undefined) set.hostRating = req.body.hostRating;
  if (req.body.anonymous !== undefined) set.anonymous = req.body.anonymous;

  const review = await Review.findOneAndUpdate(
    { hotspot: hotspot._id, userId: req.user.id },
    {
      $set: set,
      $setOnInsert: { hotspot: hotspot._id, userId: req.user.id, hostUserId: hotspot.hostUserId },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const rating = await syncRating(hotspot._id);

  notify({
    userId: hotspot.hostUserId,
    type: 'hotspot_reviewed',
    // An anonymous review is anonymous to the host too — the one person most
    // likely to mind who wrote it.
    actor: review.anonymous
      ? null
      : { userId: req.user.id, displayName: profile?.displayName ?? null },
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}/insights`,
    groupKey: `hotspot_reviewed:${hotspot._id}`,
  });

  res.status(201).json({ success: true, data: { review: toPublicReview(review, req.user.id), rating } });
});

/**
 * "Read all" under the rating block, and the chip labels for the review form.
 *
 * `meta.highlights` doubles as the form's chip list — keys, labels, in order —
 * so the Rate & Review screen can render from it rather than hard-coding five
 * strings. `meta.myReview` pre-fills the form when somebody comes back to edit.
 */
export const listReviews = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  const q = readPagination(req.query);
  const { page, limit } = q;

  const filter = { hotspot: req.params.id };
  const [rows, total, hotspot, highlights, hostRating, mine] = await Promise.all([
    Review.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Review.countDocuments(filter),
    Hotspot.findById(req.params.id).select('rating'),
    highlightCounts(req.params.id),
    hostRatingFor(req.params.id),
    Review.findOne({ hotspot: req.params.id, userId: req.user.id }),
  ]);

  res.status(200).json({
    success: true,
    data: rows.map((row) => toPublicReview(row, req.user.id)),
    meta: {
      ...pageMeta(q, total, req),
      rating: hotspot?.rating ?? { average: 0, count: 0 },
      hostRating,
      highlights,
      myReview: mine ? toPublicReview(mine, req.user.id) : null,
    },
  });
});

export const deleteMyReview = asyncHandler(async (req, res) => {
  const removed = await Review.findOneAndDelete({ hotspot: req.params.id, userId: req.user.id });
  if (!removed) throw new ApiError(404, 'You have not reviewed this hotspot');

  const rating = await syncRating(req.params.id);
  res.status(200).json({ success: true, message: 'Review removed', data: { rating } });
});
