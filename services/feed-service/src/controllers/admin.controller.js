import { Comment } from '../models/comment.model.js';
import { Post } from '../models/post.model.js';
import { Report } from '../models/report.model.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { bumpAndRescore } from '../utils/trending.js';
import { toPostJson } from './postView.js';

/**
 * The moderation queue behind the ⋮ menu's "Report".
 *
 * Reports are grouped by target so one badly-received post is a single row with
 * a count, not fifty rows to work through.
 */
export const listReports = asyncHandler(async (req, res) => {
  const status = req.query.status ?? 'open';
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);

  const match = { status, ...(req.query.targetType ? { targetType: req.query.targetType } : {}) };

  const grouped = await Report.aggregate([
    { $match: match },
    {
      $group: {
        _id: { targetType: '$targetType', targetId: '$targetId' },
        reports: { $sum: 1 },
        reasons: { $addToSet: '$reason' },
        firstReportedAt: { $min: '$createdAt' },
        lastReportedAt: { $max: '$createdAt' },
        reportIds: { $push: '$_id' },
      },
    },
    { $sort: { reports: -1, lastReportedAt: -1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit },
  ]);

  const postIds = grouped.filter((row) => row._id.targetType === 'post').map((row) => row._id.targetId);
  const commentIds = grouped
    .filter((row) => row._id.targetType === 'comment')
    .map((row) => row._id.targetId);

  const [posts, comments] = await Promise.all([
    Post.find({ _id: { $in: postIds } }).lean(),
    Comment.find({ _id: { $in: commentIds } }).lean(),
  ]);

  const items = grouped.map((row) => {
    const isPost = row._id.targetType === 'post';
    const target = isPost
      ? posts.find((post) => String(post._id) === String(row._id.targetId))
      : comments.find((comment) => String(comment._id) === String(row._id.targetId));

    return {
      targetType: row._id.targetType,
      targetId: String(row._id.targetId),
      reports: row.reports,
      reasons: row.reasons,
      firstReportedAt: row.firstReportedAt,
      lastReportedAt: row.lastReportedAt,
      reportIds: row.reportIds.map(String),
      target: target
        ? {
            authorId: target.authorId,
            body: target.body,
            status: target.status,
            ...(isPost ? { mediaCount: target.media?.length ?? 0, visibility: target.visibility } : {}),
          }
        : null,
    };
  });

  res.status(200).json({ success: true, data: { items, page, limit } });
});

/** Full post as the reporter saw it, so a decision is not made on a snippet. */
export const getReportedPost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');

  const reports = await Report.find({ targetType: 'post', targetId: post._id }).lean();
  const profiles = await getProfiles(req.accessToken, [
    post.authorId,
    ...reports.map((report) => report.reporterId),
  ]);

  res.status(200).json({
    success: true,
    data: {
      post: toPostJson(post, { author: profiles.get(post.authorId) ?? null }),
      reports: reports.map((report) => ({
        id: String(report._id),
        reason: report.reason,
        note: report.note ?? null,
        status: report.status,
        reporter: profiles.get(report.reporterId) ?? { userId: report.reporterId },
        createdAt: report.createdAt,
      })),
    },
  });
});

export const reviewReport = asyncHandler(async (req, res) => {
  const report = await Report.findById(req.params.id);
  if (!report) throw new ApiError(404, 'Report not found');

  report.status = req.body.status;
  report.reviewNote = req.body.reviewNote;
  report.reviewedBy = req.user.id;
  report.reviewedAt = new Date();
  await report.save();

  res.status(200).json({ success: true, data: report.toJSON() });
});

/**
 * Takedown is soft, unlike an author deleting their own post.
 *
 * The row stays so the decision, the reason and the reviewer are on record, and
 * so the same post cannot be quietly re-reported as if nothing happened. Every
 * read path already filters on `status: 'active'`, so a removed post disappears
 * from every feed, Explore, search and share link at once.
 */
export const takedownPost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');

  post.status = 'removed';
  post.removedAt = new Date();
  post.removedBy = req.user.id;
  post.removalReason = req.body.reason;
  await post.save();

  await Report.updateMany(
    { targetType: 'post', targetId: post._id, status: 'open' },
    { $set: { status: 'actioned', reviewedBy: req.user.id, reviewedAt: new Date() } }
  );

  res.status(200).json({
    success: true,
    message: 'Post removed',
    data: { id: String(post._id), status: post.status },
  });
});

export const restorePost = asyncHandler(async (req, res) => {
  const post = await Post.findById(req.params.id);
  if (!post) throw new ApiError(404, 'Post not found');

  post.status = 'active';
  post.removedAt = undefined;
  post.removedBy = undefined;
  post.removalReason = undefined;
  await post.save();

  res.status(200).json({ success: true, data: { id: String(post._id), status: post.status } });
});

export const takedownComment = asyncHandler(async (req, res) => {
  const comment = await Comment.findById(req.params.id);
  if (!comment) throw new ApiError(404, 'Comment not found');

  const wasActive = comment.status === 'active';
  comment.status = 'removed';
  comment.removedAt = new Date();
  comment.removedBy = req.user.id;
  await comment.save();

  // Keep the post's counter honest, but only the first time.
  if (wasActive) {
    await Post.updateOne({ _id: comment.postId }, bumpAndRescore('comments', -1));
  }

  await Report.updateMany(
    { targetType: 'comment', targetId: comment._id, status: 'open' },
    { $set: { status: 'actioned', reviewedBy: req.user.id, reviewedAt: new Date() } }
  );

  res.status(200).json({ success: true, message: 'Comment removed' });
});
