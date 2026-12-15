import { Router } from 'express';

import {
  deleteComment,
  listReplies,
  toggleCommentLike,
} from '../controllers/comment.controller.js';
import { reportComment } from '../controllers/engagement.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { likeToggleSchema, reportSchema } from '../validators/post.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /comments/{commentId}/replies:
 *   get:
 *     tags: [Comments]
 *     summary: Replies under one comment
 *     description: >
 *       The full thread, oldest first, because a conversation reads forwards.
 *       `GET /posts/{id}/comments` already embeds the first few replies under
 *       each comment — come here for the rest, when `hasMoreReplies` is true.
 *
 *
 *       Cursor-paginated, not offset-paginated: a thread grows from the bottom
 *       while it is being read, and `skip` would repeat or drop a row every time
 *       someone replies. `page` is refused with a **400** for that reason.
 *
 *
 *       Pass the previous response's `nextCursor`, or the `repliesCursor` the
 *       comment list handed back with its preview — that one continues from the
 *       last reply already on screen instead of re-fetching it.
 *       `nextCursor: null` means the end of the thread.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: cursor
 *         description: nextCursor from the previous page, or repliesCursor from the comment list
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 50 }
 *     responses:
 *       200:
 *         description: Replies
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     replies:
 *                       type: array
 *                       items: { $ref: '#/components/schemas/Comment' }
 *                     nextCursor:
 *                       type: string
 *                       nullable: true
 *                       description: null at the end of the thread
 *                     limit: { type: integer }
 *                     maxLimit: { type: integer }
 *                     total:
 *                       type: integer
 *                       description: The parent's replyCount — every reply in the thread
 *       400:
 *         description: Invalid cursor, or `page` was sent to a cursor-paginated list
 *       404:
 *         description: Comment not found, or its post is not visible to you
 */
router.get('/:commentId/replies', listReplies);

/**
 * @openapi
 * /comments/{commentId}/like:
 *   post:
 *     tags: [Comments]
 *     summary: Like or unlike a comment
 *     description: >
 *       The heart on the comment row, both directions on one endpoint:
 *       `{ "like": true }` likes, `{ "like": false }` un-likes. There is no
 *       DELETE half. Idempotent, guarded by a unique index on (comment, user)
 *       the same way post likes are.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [like]
 *             properties:
 *               like:
 *                 type: boolean
 *                 description: true to like, false to unlike
 *     responses:
 *       200:
 *         description: Current like state
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     liked: { type: boolean }
 *                     likeCount: { type: integer }
 *                     changed: { type: boolean }
 */
router.post('/:commentId/like', validate(likeToggleSchema), toggleCommentLike);

/**
 * @openapi
 * /comments/{commentId}:
 *   delete:
 *     tags: [Comments]
 *     summary: Delete a comment
 *     description: >
 *       Allowed for the comment's author and for the post's author — moderating
 *       replies on your own post is normal.
 *
 *
 *       Deleting a top-level comment takes its replies with it, and the post's
 *       "Comments (N)" drops by the whole thread rather than by one.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Deleted
 *       403:
 *         description: Neither the comment's author nor the post's author
 */
router.delete('/:commentId', deleteComment);

/**
 * @openapi
 * /comments/{commentId}/report:
 *   post:
 *     tags: [Moderation]
 *     summary: Report a comment
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: commentId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 enum: [spam, harassment, nudity, violence, hate_speech, misinformation, other]
 *               note: { type: string }
 *     responses:
 *       201:
 *         description: Reported
 *       200:
 *         description: Already reported by you
 */
router.post('/:commentId/report', validate(reportSchema), reportComment);

export default router;
