import { Comment } from '../models/comment.model.js';
import { Post } from '../models/post.model.js';
import { Report } from '../models/report.model.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * GET /internal/admin/reported-authors[?userId=] — admin console Users (AD-3):
 * open reports on each author's posts and comments ("Flagged" tab, Reports
 * against). One target reported by 3 people counts as 3.
 */
export const reportedAuthors = asyncHandler(async (req, res) => {
  const open = await Report.aggregate([
    { $match: { status: 'open' } },
    { $group: { _id: { type: '$targetType', id: '$targetId' }, count: { $sum: 1 } } },
  ]);
  const postIds = open.filter((o) => o._id.type === 'post').map((o) => o._id.id);
  const commentIds = open.filter((o) => o._id.type === 'comment').map((o) => o._id.id);
  const [posts, comments] = await Promise.all([
    Post.find({ _id: { $in: postIds } }).select('authorId').lean(),
    Comment.find({ _id: { $in: commentIds } }).select('authorId').lean(),
  ]);
  const authorOf = new Map([...posts, ...comments].map((d) => [String(d._id), d.authorId]));
  const byAuthor = new Map();
  for (const o of open) {
    const author = authorOf.get(String(o._id.id));
    if (!author) continue;
    byAuthor.set(author, (byAuthor.get(author) ?? 0) + o.count);
  }
  const want = req.query.userId ? String(req.query.userId) : null;
  const rows = [...byAuthor.entries()]
    .filter(([userId]) => !want || userId === want)
    .map(([userId, count]) => ({ userId, open: count }));
  res.status(200).json({ success: true, data: rows });
});
