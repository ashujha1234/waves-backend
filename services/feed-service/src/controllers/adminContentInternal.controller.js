import mongoose from 'mongoose';

import { Comment } from '../models/comment.model.js';
import { Post } from '../models/post.model.js';
import { Report } from '../models/report.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  caseState,
  caseWindow,
  checkDecision,
  decidedConsole,
  notFound,
  publicState,
} from '../utils/contentCase.js';
import { buildPublicUrl } from '../utils/storage.js';
import { bumpAndRescore } from '../utils/trending.js';

/**
 * AD-8 Content queue — feed-service's half: reported posts and comments.
 * Called by user-service (/admin/content), never by a client. Case ids:
 * `post-<postId>`, `comment-<commentId>`.
 */

// A report a reviewer closed before the console existed.
const legacy = (removed) => (r) => (r.status === 'dismissed' ? 'dismissed' : removed ? 'removed' : 'warned');

const parseId = (caseId) => {
  const m = /^(post|comment)-([a-f0-9]{24})$/.exec(String(caseId ?? ''));
  if (!m) throw notFound();
  return { type: m[1], id: new mongoose.Types.ObjectId(m[2]) };
};

const mediaOf = (post) =>
  (post?.media ?? []).map((m) => ({
    type: m.type,
    url: buildPublicUrl(m.key),
    thumbnailUrl: buildPublicUrl(m.posterKey ?? m.key),
  }));

/** The row the console's list needs. */
const caseOf = (type, targetId, reports, target, parentPost) => {
  const removed = target?.status === 'removed';
  const state = caseState(reports, legacy(removed));
  const media = type === 'post' ? mediaOf(target) : [];
  const firstPicture = media.find((m) => m.type === 'image') ?? media[0];
  return {
    id: `${type}-${targetId}`,
    type,
    targetId: String(targetId),
    authorId: target?.authorId ?? null,
    body: target?.body ?? null,
    mediaCount: media.length,
    mediaType: media[0]?.type ?? null,
    thumbnailUrl: firstPicture?.thumbnailUrl ?? null,
    exists: Boolean(target),
    removed,
    canRemove: Boolean(target) && !removed,
    postId: type === 'comment' ? (target?.postId ? String(target.postId) : null) : null,
    postBody: type === 'comment' ? (parentPost?.body ?? null) : undefined,
    contentAt: target?.createdAt ?? null,
    ...publicState(state),
  };
};

const loadTargets = async (keys) => {
  const postIds = keys.filter((k) => k.type === 'post').map((k) => k.id);
  const commentIds = keys.filter((k) => k.type === 'comment').map((k) => k.id);
  const [posts, comments] = await Promise.all([
    postIds.length ? Post.find({ _id: { $in: postIds } }).lean() : [],
    commentIds.length ? Comment.find({ _id: { $in: commentIds } }).lean() : [],
  ]);
  const parents = comments.length
    ? await Post.find({ _id: { $in: comments.map((c) => c.postId) } }).select('body').lean()
    : [];
  return {
    post: new Map(posts.map((p) => [String(p._id), p])),
    comment: new Map(comments.map((c) => [String(c._id), c])),
    parent: new Map(parents.map((p) => [String(p._id), p])),
  };
};

const buildCase = (type, id, reports, targets) => {
  const target = targets[type].get(String(id)) ?? null;
  const parent = type === 'comment' && target ? targets.parent.get(String(target.postId)) : null;
  return caseOf(type, id, reports, target, parent);
};

/** GET /internal/admin/content-cases?closedDays=90 */
export const listContentCases = asyncHandler(async (req, res) => {
  const recent = await Report.find(caseWindow(req.query.closedDays)).select('targetType targetId').lean();
  const keyed = new Map();
  for (const r of recent) keyed.set(`${r.targetType}-${r.targetId}`, { type: r.targetType, id: r.targetId });
  const keys = [...keyed.values()];
  if (!keys.length) return res.status(200).json({ success: true, data: { cases: [] } });

  const [reports, targets] = await Promise.all([
    Report.find({ targetId: { $in: keys.map((k) => k.id) } }).lean(),
    loadTargets(keys),
  ]);
  const byTarget = new Map();
  for (const r of reports) {
    const k = `${r.targetType}-${r.targetId}`;
    if (!byTarget.has(k)) byTarget.set(k, []);
    byTarget.get(k).push(r);
  }
  const cases = keys.map((k) => buildCase(k.type, k.id, byTarget.get(`${k.type}-${k.id}`) ?? [], targets));
  res.status(200).json({ success: true, data: { cases } });
});

const loadCase = async (caseId) => {
  const { type, id } = parseId(caseId);
  const reports = await Report.find({ targetType: type, targetId: id }).lean();
  if (!reports.length) throw notFound();
  const targets = await loadTargets([{ type, id }]);
  const target = targets[type].get(String(id)) ?? null;
  return { type, id, reports, target, targets, state: caseState(reports, legacy(target?.status === 'removed')) };
};

/** GET /internal/admin/content-cases/:caseId — the case, every report, and the content itself. */
export const getContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  const t = c.target;
  const preview =
    c.type === 'post'
      ? t && {
          body: t.body,
          media: mediaOf(t),
          visibility: t.visibility,
          category: t.category?.label ?? null,
          location: t.location?.name ?? null,
          createdAt: t.createdAt,
          status: t.status,
          removalReason: t.removalReason ?? null,
          removedAt: t.removedAt ?? null,
        }
      : t && {
          body: t.body,
          createdAt: t.createdAt,
          status: t.status,
          removedAt: t.removedAt ?? null,
          post: { id: String(t.postId), body: c.targets.parent.get(String(t.postId))?.body ?? null },
        };
  res.status(200).json({
    success: true,
    data: {
      case: buildCase(c.type, c.id, c.reports, c.targets),
      preview: preview ?? null,
      reports: c.reports
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map((r) => ({
          id: String(r._id),
          reporterId: r.reporterId,
          reason: r.reason,
          note: r.note ?? null,
          status: r.status === 'open' ? 'open' : 'closed',
          decision: r.console?.decision ?? null,
          createdAt: r.createdAt,
        })),
    },
  });
});

/** POST /internal/admin/content-cases/:caseId/assign { assigneeId | null } */
export const assignContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  if (c.state.status !== 'open' && c.state.status !== 'in_review') {
    throw new ApiError(409, 'This report is closed. Reopen it first.', { code: 'CASE_CLOSED' }, 'CASE_CLOSED');
  }
  const assigneeId = req.body?.assigneeId ? String(req.body.assigneeId) : null;
  await Report.updateMany(
    { _id: { $in: c.state.round.map((r) => r._id) } },
    { $set: { console: assigneeId ? { assigneeId, assignedAt: new Date() } : null } }
  );
  const again = await loadCase(req.params.caseId);
  res.status(200).json({ success: true, data: { case: buildCase(again.type, again.id, again.reports, again.targets) } });
});

/**
 * POST /internal/admin/content-cases/:caseId/decision { decision, adminId, note }
 *   remove   take the post / comment down (soft, like the old takedown) and close the reports
 *   warn     keep it, close the reports as warned (user-service adds the strike)
 *   dismiss  keep it, close the reports
 *   reopen   put the last round of reports back to open; a removal is undone
 */
export const decideContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  const { decision, adminId, note } = req.body ?? {};
  const target = c.target;
  checkDecision(c.state, decision, { canRemove: Boolean(target) && target.status !== 'removed' });
  const roundIds = c.state.round.map((r) => r._id);
  let restored = false;

  if (decision === 'reopen') {
    await Report.updateMany(
      { _id: { $in: roundIds } },
      { $set: { status: 'open', console: null }, $unset: { reviewedBy: 1, reviewedAt: 1, reviewNote: 1 } }
    );
    if (c.state.decision === 'removed' && target?.status === 'removed') {
      if (c.type === 'post') {
        await Post.updateOne({ _id: target._id }, { $set: { status: 'active' }, $unset: { removedAt: 1, removedBy: 1, removalReason: 1 } });
      } else {
        await Comment.updateOne({ _id: target._id }, { $set: { status: 'active' }, $unset: { removedAt: 1, removedBy: 1 } });
        await Post.updateOne({ _id: target.postId }, bumpAndRescore('comments', 1));
      }
      restored = true;
    }
  } else {
    if (decision === 'remove') {
      const now = new Date();
      if (c.type === 'post') {
        await Post.updateOne(
          { _id: target._id },
          { $set: { status: 'removed', removedAt: now, removedBy: adminId ? String(adminId) : undefined, removalReason: note ? String(note).slice(0, 500) : 'Removed after reports' } }
        );
      } else {
        await Comment.updateOne({ _id: target._id }, { $set: { status: 'removed', removedAt: now, removedBy: adminId ? String(adminId) : undefined } });
        // Keep the post's counter honest (the comment was active: checked above).
        await Post.updateOne({ _id: target.postId }, bumpAndRescore('comments', -1));
      }
    }
    await Report.updateMany(
      { _id: { $in: roundIds } },
      {
        $set: {
          status: decision === 'dismiss' ? 'dismissed' : 'actioned',
          reviewedBy: adminId ? String(adminId) : undefined,
          reviewedAt: new Date(),
          console: decidedConsole(c.state, decision, { adminId, note }),
        },
      }
    );
  }

  const again = await loadCase(req.params.caseId);
  res.status(200).json({
    success: true,
    data: { case: buildCase(again.type, again.id, again.reports, again.targets), authorId: target?.authorId ?? null, restored },
  });
});
