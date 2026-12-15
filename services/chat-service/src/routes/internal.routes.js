import { Router } from 'express';

import {
  assignContentCase,
  decideContentCase,
  getContentCase,
  listContentCases,
} from '../controllers/adminContentInternal.controller.js';
import { getUserGroupsInternal } from '../controllers/group.controller.js';
import { getJoinPreviewInternal } from '../controllers/groupJoin.controller.js';
import { postHotspotAnnouncement, postHotspotSync } from '../controllers/hotspotChat.controller.js';
import { postStoryLike } from '../controllers/messageActions.controller.js';
import { postBlockChange, postUserChanged } from '../controllers/request.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';
import { adminMessageToUser, consoleSetStatus, consoleSupportStats, consoleThread } from '../services/support.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { validate } from '../middlewares/validate.js';
import { blockChangeSchema, hotspotAnnouncementSchema, hotspotSyncSchema, storyLikeSchema } from '../validators/conversation.validator.js';

/**
 * Service-to-service only: an `X-Internal-Key` header, not a user token. The
 * gateway does not route /internal, so these are reachable only on the service
 * port from inside the stack.
 */
const router = Router();
router.use(internalAuth);

/**
 * @openapi
 * /internal/blocks:
 *   post:
 *     tags: [Internal]
 *     summary: A block was made or lifted (from user-service)
 *     description: >
 *       Drops both people's cached rules so the block bites at once, and sends
 *       `conversation.updated` (reason `blocked` / `unblocked`) to both if they
 *       have a 1:1.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [blockerId, blockedId, blocked]
 *             properties:
 *               blockerId: { type: string }
 *               blockedId: { type: string }
 *               blocked: { type: boolean }
 *               blockedAt: { type: string, format: date-time, nullable: true }
 *     responses:
 *       200: { description: "data: { ok, conversationId }" }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/blocks', validate(blockChangeSchema), postBlockChange);

/**
 * @openapi
 * /internal/users/{userId}/changed:
 *   post:
 *     tags: [Internal]
 *     summary: "user-service: this person's privacy (messagesFrom, readReceipts) or connections changed"
 *     description: >
 *       Drops chat-service's short cache of that person's rules, so "Who can
 *       message me" and a new / removed connection apply at once instead of
 *       after USER_LOOKUP_CACHE_SECONDS.
 *     security: [{ internalKey: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { ok: true }" }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/users/:userId/changed', postUserChanged);

/**
 * @openapi
 * /internal/story-likes:
 *   post:
 *     tags: [Internal]
 *     summary: Someone liked a story (from feed-service)
 *     description: >
 *       Puts a "liked your story" message (`story_ref`, action `like`) in the
 *       1:1 between liker and author, opening it if needed (connections only).
 *       Once per story per liker; no push (feed-service rang the bell). A
 *       blocked pair, or an author whose messagesFrom refuses the liker, gets
 *       nothing (4xx answer; feed-service ignores it).
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [likerId, authorId, story]
 *             properties:
 *               likerId: { type: string }
 *               authorId: { type: string }
 *               story: { type: object, properties: { id: { type: string }, mediaType: { type: string }, thumbnailUrl: { type: string }, expiresAt: { type: string } } }
 *               liker: { type: object, properties: { displayName: { type: string }, username: { type: string }, avatarUrl: { type: string } } }
 *     responses:
 *       200: { description: "data: { conversationId, messageId, created }" }
 */
router.post('/story-likes', validate(storyLikeSchema), postStoryLike);

/**
 * @openapi
 * /internal/hotspot-chat/sync:
 *   post:
 *     tags: [Internal]
 *     summary: A hotspot changed — settle its group chat (from hotspot-service)
 *     description: >
 *       Seat, details or status changed. chat-service reads the hotspot and its
 *       going members back (GET hotspot-service /internal/hotspots/{id}/chat)
 *       and adds / removes members, follows name / time / place (new pinned
 *       "Meet here" line), and goes read-only on cancel or removal. Makes the
 *       group the first time someone is in it.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [hotspotId], properties: { hotspotId: { type: string }, reason: { type: string }, create: { type: boolean, description: 'Make the group even with no seated members (sent on publish)' } } }
 *     responses:
 *       200: { description: "data: { conversationId | null, memberCount }" }
 */
router.post('/hotspot-chat/sync', validate(hotspotSyncSchema), postHotspotSync);

/**
 * @openapi
 * /internal/hotspot-chat/announcements:
 *   post:
 *     tags: [Internal]
 *     summary: A host announcement — also a host message in the group (decision 20)
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [hotspotId, hostUserId, text], properties: { hotspotId: { type: string }, hostUserId: { type: string }, text: { type: string }, host: { type: object } } }
 *     responses:
 *       200: { description: "data: { conversationId, messageId }" }
 *       403: { description: "NOT_HOST, READ_ONLY" }
 */
router.post('/hotspot-chat/announcements', validate(hotspotAnnouncementSchema), postHotspotAnnouncement);

/**
 * @openapi
 * /internal/users/{userId}/groups:
 *   get:
 *     tags: [Internal]
 *     summary: A person's chat groups with member ids (from hotspot-service)
 *     description: >
 *       Feeds the Groups tab of a hotspot's Invite people screen. Plain groups
 *       only (no hotspot chats), groups the person has not left, most recent
 *       message first, max 50.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: [{ id, title, avatarUrl, memberCount, memberIds }]" }
 */
router.get('/users/:userId/groups', getUserGroupsInternal);

/**
 * @openapi
 * /internal/groups/join/{code}/preview:
 *   get:
 *     tags: [Internal]
 *     summary: An invite link's public preview (for the gateway's /g page)
 *     description: >
 *       Group name, avatar, type and member count for an active invite code.
 *       A revoked, replaced or unknown code is 404 LINK_INVALID.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { title, avatarUrl, groupType, memberCount }" }
 *       404: { description: LINK_INVALID }
 */
router.get('/groups/join/:code/preview', getJoinPreviewInternal);

/**
 * AD-4: console admin writes to a user through their support chat.
 * body { userId, adminId, text (1-2000), clientMessageId? }
 */
router.post(
  '/support/admin-message',
  asyncHandler(async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    const { userId, adminId } = req.body ?? {};
    if (!userId || !adminId || !text || text.length > 2000) {
      throw new ApiError(400, 'userId, adminId and text (1-2000) are required', undefined, 'VALIDATION_FAILED');
    }
    const data = await adminMessageToUser({ userId: String(userId), adminId: String(adminId), text, clientMessageId: req.body?.clientMessageId });
    res.status(201).json({ success: true, data });
  })
);


// AD-14 Support dashboard: read a support chat, move its ticket, tiles.
router.get(
  '/support/conversations/:id/thread',
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: await consoleThread({ conversationId: req.params.id, since: req.query.since, until: req.query.until, limit: req.query.limit }) });
  })
);
router.post(
  '/support/conversations/:id/status',
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: await consoleSetStatus({ adminId: String(req.body?.adminId ?? ''), conversationId: req.params.id, status: req.body?.status }) });
  })
);
router.get(
  '/support/stats',
  asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, data: await consoleSupportStats({ since: req.query.since }) });
  })
);

// AD-8 Content queue (reported people in 1:1 chats, reported groups) — read and decided by user-service /admin/content.
router.get('/admin/content-cases', listContentCases);
router.get('/admin/content-cases/:caseId', getContentCase);
router.post('/admin/content-cases/:caseId/assign', assignContentCase);
router.post('/admin/content-cases/:caseId/decision', decideContentCase);

export default router;
