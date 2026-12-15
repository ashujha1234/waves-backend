import { Router } from 'express';

import { getBroadcasts, postBroadcast } from '../controllers/scheduled.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { broadcastSchema } from '../validators/conversation.validator.js';

/** Slice 7: broadcast — one text, many 1:1 chats. */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * /broadcasts:
 *   post:
 *     tags: [Scheduling]
 *     summary: Send one text to up to 100 connections, each as a normal 1:1 message
 *     description: >
 *       Opens the 1:1 where there is none. Recipients see an ordinary message
 *       (13 Oct decision #9). Only your accepted connections; anyone who
 *       cannot get it is `skipped` with the code a normal send would get
 *       (NOT_CONNECTED, BLOCKED, MESSAGES_RESTRICTED, REQUEST_PENDING, …).
 *       10 broadcasts an hour; send a `clientBroadcastId` so a retry does not
 *       send twice. Text only, 500 characters.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text, recipientIds]
 *             properties:
 *               text: { type: string, maxLength: 500 }
 *               recipientIds: { type: array, maxItems: 100, items: { type: string } }
 *               clientBroadcastId: { type: string }
 *     responses:
 *       201: { description: "data: { id, text, sent, skipped, results: [{ userId, conversationId, status: sent|skipped, code, messageId }], createdAt, created }" }
 *       400: { description: "VALIDATION_FAILED (no text, over 500, no recipients, over 100)" }
 *       429: { description: "BROADCAST_LIMIT (details: { max, retryAfterSeconds })" }
 *   get:
 *     tags: [Scheduling]
 *     summary: Your recent broadcasts, newest first
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "data: { broadcasts: [same as POST] }" }
 */
router.post('/', validate(broadcastSchema), postBroadcast);
router.get('/', getBroadcasts);

export default router;
