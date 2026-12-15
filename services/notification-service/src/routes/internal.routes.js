import { Router } from 'express';

import { internalPush } from '../controllers/device.controller.js';
import { getUserPreferences, ingest, purgeUser, resolve, retract } from '../controllers/notification.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';
import { validate } from '../middlewares/validate.js';
import { ingestSchema, pushSchema, resolveSchema, retractSchema } from '../validators/notification.validator.js';

const router = Router();

// Service-to-service only: an X-Internal-Key header, not a user token.
router.use(internalAuth);

/**
 * @openapi
 * /internal/notifications:
 *   post:
 *     tags: [Internal]
 *     summary: Write a notification
 *     description: >
 *       Called by user-service, feed-service and hotspot-service. **Never by a
 *       client** — a user must not be able to fabricate a notification for
 *       somebody else, which is why this is guarded by the shared
 *       `X-Internal-Key` rather than a bearer token, and why the route is not
 *       exposed through the public gateway.
 *
 *
 *       Three things it refuses:
 *
 *
 *       - **A muted type.** If the recipient paused notifications, or switched off
 *         the toggle that governs this type, nothing is written (not even a group
 *         bump) and the answer is 200 with `created: false`,
 *         `reason: muted_by_preference` and `mutedBy` naming the switch. Critical
 *         types (every `security.*`: password, email, two-step, backup codes,
 *         phone) are never muted.
 *
 *       - **Self-notification.** Liking your own post should not light up your own
 *         bell. Checked here rather than in every caller, because four services
 *         would each have to remember.
 *
 *       - **Duplicates, when `groupKey` is supplied.** If an unread row already
 *         exists with that key, its `groupCount` is incremented instead of a new
 *         row being inserted — so "5 people liked your post" is one row. Only
 *         unread rows collapse: once seen, the next like is new information.
 *
 *
 *       `actor` and `subject` are snapshots the caller assembles. This service
 *       cannot verify that a name really belongs to that account, and calling
 *       user-service on every write to check would cost a round trip for nothing.
 *
 *
 *       Always answers 2xx for a well-formed request. Callers treat this as fire
 *       and forget — a like that succeeded must not report failure because its
 *       notification could not be written.
 *     parameters:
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
 *             required: [userId, type]
 *             properties:
 *               userId: { type: string, description: 'Who this is for' }
 *               type:
 *                 type: string
 *                 example: post_liked
 *                 description: One of NOTIFICATION_TYPES; anything else is a 400
 *               actor:
 *                 type: object
 *                 properties:
 *                   userId: { type: string }
 *                   displayName: { type: string }
 *                   username: { type: string }
 *                   avatarUrl: { type: string }
 *               subject:
 *                 type: object
 *                 properties:
 *                   kind: { type: string, enum: [post, comment, story, hotspot, connection, conversation] }
 *                   id: { type: string }
 *                   preview: { type: string, maxLength: 160 }
 *                   imageUrl: { type: string }
 *               deepLink: { type: string, example: '/posts/66b1f0c2e1a4f2a1b8c9d0e1' }
 *               groupKey:
 *                 type: string
 *                 description: 'Supply to collapse repeats, e.g. post_liked:<postId>'
 *     responses:
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/IngestResult' }
 *       200:
 *         description: Grouped into an existing row, or skipped (self-notification, or muted by the recipient's preferences)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/IngestResult' }
 *       400:
 *         description: Unknown type or malformed body
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/notifications', validate(ingestSchema), ingest);

/**
 * @openapi
 * /internal/notifications/retract:
 *   post:
 *     tags: [Internal]
 *     summary: Take back notifications for an undone event
 *     description: >
 *       Deletes the recipient's rows of this type whose subject.id matches —
 *       e.g. the connection_request row after the request was withdrawn or
 *       declined. Read or unread alike. Idempotent.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId, type, subjectId]
 *             properties:
 *               userId: { type: string }
 *               type: { type: string, example: connection_request }
 *               subjectId: { type: string }
 *     responses:
 *       200: { description: "data: { removed }" }
 *       400: { description: Unknown type or missing field }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/notifications/retract', validate(retractSchema), retract);

/**
 * @openapi
 * /internal/notifications/resolve:
 *   post:
 *     tags: [Internal]
 *     summary: Mark notifications for a settled event
 *     description: >
 *       Sets meta.state on the recipient's rows of this type whose subject.id
 *       matches — e.g. the connection_request row after the request was
 *       accepted, so the app shows "Connected" instead of Accept / Decline.
 *       chat-service (24 Nov 2026): `chat_group_invite` → accepted ("Joined");
 *       `chat_group_join_request` (subjectId = requestId) → approved | declined.
 *       The row is kept. Idempotent.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId, type, subjectId, state]
 *             properties:
 *               userId: { type: string }
 *               type: { type: string, example: connection_request }
 *               subjectId: { type: string }
 *               state: { type: string, enum: [accepted, approved, declined] }
 *     responses:
 *       200: { description: "data: { resolved }" }
 *       400: { description: Unknown type, unknown state or missing field }
 *       401: { description: Missing or wrong internal key }
 */
router.post('/notifications/resolve', validate(resolveSchema), resolve);

/**
 * @openapi
 * /internal/users/{userId}/notifications:
 *   delete:
 *     tags: [Internal]
 *     summary: Remove everything for a deleted account
 *     description: Deletes every notification, the Settings → Notifications row and the push tokens. Idempotent.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - in: header
 *         name: X-Internal-Key
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: What was removed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/PurgeResult' }
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.delete('/users/:userId/notifications', purgeUser);

/**
 * @openapi
 * /internal/users/{userId}/preferences:
 *   get:
 *     tags: [Internal]
 *     summary: Someone's notification preferences
 *     description: >
 *       For a service that wants to check before doing work to build a
 *       notification. Not required — ingest enforces the same switches itself.
 *       Defaults when the user never changed anything (or does not exist).
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - in: header
 *         name: X-Internal-Key
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Preferences, defaults filled in
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/NotificationPreferencesResponse' }
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/users/:userId/preferences', getUserPreferences);

/**
 * @openapi
 * /internal/push:
 *   post:
 *     tags: [Internal]
 *     summary: Push to people's phones (FCM / APNs VoIP) — chat-service rings calls with it
 *     description: >
 *       `kind: call` rings (Android high-priority data, iOS VoIP), `alert` shows
 *       a notification from data.title / data.body, `data` is silent. Answers
 *       202 at once; sending happens after. Dead tokens are removed.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userIds, data]
 *             properties:
 *               userIds: { type: array, items: { type: string } }
 *               data: { type: object, additionalProperties: { type: string } }
 *               kind: { type: string, enum: [call, alert, data], default: data }
 *               ttlSeconds: { type: integer, default: 60 }
 *               collapseKey: { type: string }
 *     responses:
 *       202: { description: "data: { devices, configured: { fcm, apnsVoip } }" }
 */
router.post('/push', validate(pushSchema), internalPush);

export default router;
