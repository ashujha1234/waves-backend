import { Router } from 'express';

import {
  getReportedPost,
  listReports,
  restorePost,
  reviewReport,
  takedownComment,
  takedownPost,
} from '../controllers/admin.controller.js';
import { permissionByPath, requireConsole } from '../middlewares/adminAccess.js';
import { auditRoutes } from '../middlewares/adminAudit.js';
import { authenticate, requireRole } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { reviewReportSchema, takedownSchema } from '../validators/post.validator.js';

const router = Router();

// Admin accounts are created with POST /auth/admin on auth-service.
// AD-1: console session + role permission (middlewares/adminAccess.js).
router.use(
  authenticate,
  requireRole('admin'),
  requireConsole,
  permissionByPath([
    { prefix: '/reports', permission: 'reports' },
    { prefix: '/posts', permission: 'reports' },
    { prefix: '/comments', permission: 'reports' },
  ]),
  // AD-2: every successful change goes to the audit log.
  auditRoutes('feed-service', [
    { method: 'PATCH', path: '/reports/:id', action: 'feed_report.decided', summary: (req) => (req.body?.status === 'dismissed' ? 'Dismissed post report' : 'Actioned post report'), category: 'moderation', reversible: true, targetType: 'feed_report', reasonField: 'reviewNote' },
    { method: 'POST', path: '/posts/:id/takedown', action: 'post.taken_down', summary: 'Took down post', tone: 'danger', category: 'moderation', reversible: true, targetType: 'post', reasonField: 'reason' },
    { method: 'POST', path: '/posts/:id/restore', action: 'post.restored', summary: 'Restored post', tone: 'success', category: 'moderation', reversible: true, targetType: 'post' },
    { method: 'POST', path: '/comments/:id/takedown', action: 'comment.taken_down', summary: 'Took down comment', tone: 'danger', category: 'moderation', targetType: 'comment', reasonField: 'reason' },
  ])
);

/**
 * @openapi
 * /admin/reports:
 *   get:
 *     tags: [Admin]
 *     summary: Moderation queue
 *     description: >
 *       Grouped by target, so one badly-received post is a single row with a
 *       report count rather than fifty rows to work through. Busiest first.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [open, actioned, dismissed], default: open } }
 *       - { in: query, name: targetType, schema: { type: string, enum: [post, comment] } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200: { description: Grouped reports }
 *       403: { description: Caller is not an admin }
 */
router.get('/reports', listReports);

/**
 * @openapi
 * /admin/reports/{id}:
 *   patch:
 *     tags: [Admin]
 *     summary: Action or dismiss one report
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [actioned, dismissed] }
 *               reviewNote: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: Recorded }
 *       404: { description: Report not found }
 */
router.patch('/reports/:id', validate(reviewReportSchema), reviewReport);

/**
 * @openapi
 * /admin/posts/{id}:
 *   get:
 *     tags: [Admin]
 *     summary: A reported post in full, with every report against it
 *     description: A decision should not be made on a snippet.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Post and reports }
 *       404: { description: Post not found }
 */
router.get('/posts/:id', getReportedPost);

/**
 * @openapi
 * /admin/posts/{id}/takedown:
 *   post:
 *     tags: [Admin]
 *     summary: Remove a post
 *     description: >
 *       Soft, unlike an author deleting their own. The row stays so the
 *       decision, reason and reviewer are on record, and so the same post cannot
 *       be quietly re-reported as if nothing happened.
 *
 *
 *       Every read path filters on `status: active`, so a removed post
 *       disappears from the feed, Explore, search and its share link at once.
 *       Open reports against it are marked actioned.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, minLength: 3, maxLength: 500 }
 *     responses:
 *       200: { description: Removed }
 *       404: { description: Post not found }
 */
router.post('/posts/:id/takedown', validate(takedownSchema), takedownPost);

/**
 * @openapi
 * /admin/posts/{id}/restore:
 *   post:
 *     tags: [Admin]
 *     summary: Undo a takedown
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Restored }
 *       404: { description: Post not found }
 */
router.post('/posts/:id/restore', restorePost);

/**
 * @openapi
 * /admin/comments/{id}/takedown:
 *   post:
 *     tags: [Admin]
 *     summary: Remove a comment
 *     description: Also decrements the post's comment count, but only the first time.
 *     security: [{ adminAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 *       404: { description: Comment not found }
 */
router.post('/comments/:id/takedown', takedownComment);

export default router;
