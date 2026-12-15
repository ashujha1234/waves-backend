import { Router } from 'express';

import { blockUser, listMyBlocks, unblockUser } from '../controllers/block.controller.js';
import { authenticate } from '../middlewares/authenticate.js';

/**
 * Settings → Privacy & safety → Blocked users, and the Block action itself.
 *
 * Mounted at `/users` ahead of every other `/users` router, for the same reason
 * connection routes are: `/users/:userId` in user.routes.js would otherwise
 * swallow `/users/me/blocks`.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /users/me/blocks:
 *   get:
 *     tags: [Blocking]
 *     summary: Blocked users — the people I blocked
 *     description: >
 *       Settings → Blocked users. Newest block first. Only the people **this
 *       caller** blocked — nobody is ever told who blocked them.
 *
 *
 *       Cursor-paginated like the connection list: send `meta.nextCursor` back
 *       as `cursor`; `nextCursor: null` is the end; `page` is refused (400).
 *       `q` filters by name or username ("Search blocked users").
 *       `meta.total` counts the current filter; `meta.blockedTotal` is the
 *       unfiltered number for the "4 BLOCKED" heading.
 *
 *
 *       A blocked account that was later deleted still lists, as "Deleted user"
 *       with no username or photo, so it can be unblocked.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 120 }, description: Name or username }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *     responses:
 *       200:
 *         description: Blocked users
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/BlockedUserPage'
 *       400:
 *         description: Malformed limit or cursor, `page` sent, or q too long
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me/blocks', listMyBlocks);

/**
 * @openapi
 * /users/{userId}/block:
 *   post:
 *     tags: [Blocking]
 *     summary: Block someone
 *     description: >
 *       **Idempotent** — blocking somebody already blocked answers 200 with the
 *       original `blockedAt` (a new block is 201).
 *
 *
 *       Removes any connection between the two and any pending request in
 *       either direction. Unblocking does **not** bring it back.
 *
 *
 *       From then on, in **either** direction: `GET /users/{userId}`,
 *       `/users/by-username/{username}` and `/users/{userId}/stats` answer 404
 *       as if the profile did not exist; both are left out of search,
 *       suggestions and each other's connection lists; mutual counts read 0;
 *       `POST /users/{userId}/connect` is 404; `/cards/slug/{slug}` and
 *       `/cards/resolve` are 404; `/users/bulk` returns a neutral placeholder
 *       (`hidden: true`, "Chum user").
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Already blocked — nothing changed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/BlockResponse'
 *       201:
 *         description: Blocked
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/BlockResponse'
 *       400:
 *         description: Tried to block yourself
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such profile (or it was deleted)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Blocking]
 *     summary: Unblock someone
 *     description: >
 *       Idempotent — unblocking somebody who is not blocked answers 200 with
 *       `wasBlocked: false`. Removes only **your** block; if they also blocked
 *       you, theirs stands. The previous connection is not restored
 *       ("You'll both need to connect again").
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Not blocked any more
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnblockResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:userId/block', blockUser);
router.delete('/:userId/block', unblockUser);

export default router;
