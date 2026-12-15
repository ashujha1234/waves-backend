import { Router } from 'express';

import { contextChanged, removeAuthorPosts, syncAuthorVisibility } from '../controllers/internal.controller.js';
import { reportedAuthors } from '../controllers/adminUsersInternal.controller.js';
import {
  assignContentCase,
  decideContentCase,
  getContentCase,
  listContentCases,
} from '../controllers/adminContentInternal.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';
import { validate } from '../middlewares/validate.js';
import { authorVisibilitySchema } from '../validators/post.validator.js';

const router = Router();

// Service-to-service only: an X-Internal-Key header, not a user token.
router.use(internalAuth);

/**
 * @openapi
 * /internal/authors/{userId}/visibility:
 *   post:
 *     tags: [Internal]
 *     summary: A profile's visibility changed
 *     description: >
 *       Called by user-service, never by a client — authenticated with the shared
 *       `X-Internal-Key` header rather than a bearer token, because the caller is
 *       a service acting on a decision already authorised elsewhere and the
 *       operation touches every post by that author.
 *
 *
 *       **public → private** re-stamps `authorVisibility` *and* downgrades every
 *       existing `public` post to `connections`. Leaving old public posts
 *       readable by strangers would make "my profile is private" false.
 *
 *
 *       **private → public** re-stamps `authorVisibility` only. Posts written
 *       for connections stay that way — a settings toggle must never
 *       retroactively publish content. The asymmetry is deliberate: narrowing
 *       access automatically is safe, widening it is not.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - in: header
 *         name: X-Internal-Key
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [visibility]
 *             properties:
 *               visibility: { type: string, enum: [public, private] }
 *     responses:
 *       200:
 *         description: Counts of what changed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     postsRestamped: { type: integer }
 *                     postsDowngradedToConnections: { type: integer }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/authors/:userId/visibility', validate(authorVisibilitySchema), syncAuthorVisibility);

/**
 * @openapi
 * /internal/authors/{userId}/posts:
 *   delete:
 *     tags: [Internal]
 *     summary: An account was removed
 *     description: >
 *       Marks that author's posts removed so they stop appearing in other
 *       people's feeds. Soft rather than hard: other people's comments and likes
 *       still reference them, and a hard delete would leave those dangling.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - in: header
 *         name: X-Internal-Key
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Count of posts removed }
 *       401: { description: Missing or wrong internal key }
 */
router.delete('/authors/:userId/posts', removeAuthorPosts);

/**
 * @openapi
 * /internal/users/{userId}/context-changed:
 *   post:
 *     tags: [Internal]
 *     summary: Drop this user's cached feed context (connections / blocks changed)
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, dropped }" }
 */
router.post('/users/:userId/context-changed', contextChanged);

// Admin console Users (AD-3) — read by user-service.
router.get('/admin/reported-authors', reportedAuthors);

// AD-8 Content queue (reported posts and comments) — read and decided by user-service /admin/content.
router.get('/admin/content-cases', listContentCases);
router.get('/admin/content-cases/:caseId', getContentCase);
router.post('/admin/content-cases/:caseId/assign', assignContentCase);
router.post('/admin/content-cases/:caseId/decision', decideContentCase);

export default router;
