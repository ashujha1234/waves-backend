import { Router } from 'express';

import {
  deleteMessage,
  deleteReaction,
  getAround,
  getSearchAll,
  getReactions,
  patchMessage,
  postForward,
  postPin,
  postReaction,
  postStar,
  postVote,
} from '../controllers/messageActions.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { editMessageSchema, forwardSchema, pinMessageSchema, reactionSchema, starSchema, voteSchema } from '../validators/conversation.validator.js';

/**
 * Slice 6a: actions on one message, addressed by its id alone — the message
 * knows its chat and topic. A message you cannot see (not a member, deleted
 * for you, older than your "delete chat") is MESSAGE_NOT_FOUND everywhere.
 * System lines answer SYSTEM_MESSAGE to everything except delete.
 */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * /messages/search:
 *   get:
 *     tags: [Messages]
 *     summary: Search messages in all my chats (inbox search box)
 *     description: >
 *       Text, captions, file names, poll questions and places, case-insensitive.
 *       Every chat I am in (not requests waiting for me), nothing I deleted for
 *       me or cleared. Newest first. Open a hit with GET /messages/{id}/around.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, required: true, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { q, results: [{ conversation (inbox row), topic, message }], nextCursor }" }
 *       400: { description: VALIDATION_FAILED (q missing) }
 */
router.get('/search', getSearchAll);

/**
 * @openapi
 * /messages/{messageId}/reactions:
 *   post:
 *     tags: [Message actions]
 *     summary: React (one emoji per person; a new one replaces yours)
 *     description: >
 *       Any single emoji. Everyone in the chat gets `reaction.updated`
 *       `{ conversationId, topicId, messageId, userId, emoji, reactions }`
 *       (`emoji` null = removed). Not in a read-only chat, an unaccepted
 *       request or across a block. No push.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [emoji], properties: { emoji: { type: string, example: '❤️' } } }
 *     responses:
 *       200: { description: "data: { messageId, reactions: [{ emoji, count }], myReaction }" }
 *       400: { description: "VALIDATION_FAILED (not one emoji), SYSTEM_MESSAGE" }
 *       403: { description: "READ_ONLY, REQUEST_NOT_ACCEPTED, BLOCKED" }
 *       404: { description: MESSAGE_NOT_FOUND }
 *   delete:
 *     tags: [Message actions]
 *     summary: Remove your reaction
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { messageId, reactions, myReaction: null }" }
 *   get:
 *     tags: [Message actions]
 *     summary: Who reacted
 *     description: "Everyone's reaction, newest first, with their card; `counts` for the tabs."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { messageId, total, counts: [{ emoji, count }], people: [{ userId, displayName, avatarUrl, hidden, isMine, emoji, at }] }" }
 */
router.post('/:messageId/reactions', validate(reactionSchema), postReaction);
router.delete('/:messageId/reactions', deleteReaction);
router.get('/:messageId/reactions', getReactions);

/**
 * @openapi
 * /messages/{messageId}/star:
 *   post:
 *     tags: [Message actions]
 *     summary: Star or unstar (private to you)
 *     description: "Your other devices get `message.updated` `{ change: 'starred', starred }`."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [starred], properties: { starred: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { messageId, starred, starredCount }" }
 */
router.post('/:messageId/star', validate(starSchema), postStar);

/**
 * @openapi
 * /messages/{messageId}/pin:
 *   post:
 *     tags: [Message actions]
 *     summary: Pin or unpin for everyone in the topic
 *     description: >
 *       Up to 3 per topic, any member. A fourth is 409 PIN_LIMIT with
 *       `details.pins` (current ids, in order): ask which to replace, then
 *       PUT /conversations/{id}/topics/{topicId}/pins. Everyone gets
 *       `message.updated` `{ change: 'pinned' | 'unpinned', pinned, pins }`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [pinned], properties: { pinned: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { messageId, pinned, topicId, pins: [messageId] }" }
 *       409: { description: "PIN_LIMIT (details: { max, pins })" }
 */
router.post('/:messageId/pin', validate(pinMessageSchema), postPin);

/**
 * @openapi
 * /messages/{messageId}/forward:
 *   post:
 *     tags: [Message actions]
 *     summary: Forward to up to 5 chats
 *     description: >
 *       Lands in each chat's General topic as a new message of the same kind
 *       with `forwarded: true` — no original sender (decision #10). `userIds`
 *       are connections you have no chat with yet (from GET
 *       /chat/forward-targets `people`); the chat is opened for them. Each
 *       target succeeds or is `skipped` with the code a normal send there
 *       would get. Send a `clientMessageId` so a retry does not post twice.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               conversationIds: { type: array, items: { type: string } }
 *               userIds: { type: array, items: { type: string } }
 *               clientMessageId: { type: string }
 *     responses:
 *       200: { description: "data: { sent, skipped, results: [{ conversationId | userId, conversationId, status: sent|skipped, messageId?, code? }] }" }
 *       400: { description: "VALIDATION_FAILED (none, or more than 5), SYSTEM_MESSAGE" }
 */
router.post('/:messageId/forward', validate(forwardSchema), postForward);

/**
 * @openapi
 * /messages/{messageId}/around:
 *   get:
 *     tags: [Message actions]
 *     summary: The thread around one message (jump from search, starred, a pin)
 *     description: >
 *       Same shape as a thread page (newest first) plus `anchorId`.
 *       `nextCursor` scrolls up with GET /conversations/{id}/messages?cursor=,
 *       `newerCursor` scrolls down with ?after=; null at either end.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "data: { conversationId, anchorId, topic, messages, nextCursor, newerCursor, receipts }" }
 */
router.get('/:messageId/around', getAround);

/**
 * @openapi
 * /messages/{messageId}/vote:
 *   post:
 *     tags: [Media]
 *     summary: Vote on a poll, change your vote, or take it back
 *     description: >
 *       `optionIds` is your whole choice: one id, or several when the poll
 *       allows it; `[]` takes your vote back. Everyone gets `poll.updated`
 *       `{ conversationId, topicId, messageId, userId, poll }` (counts only,
 *       no names; `myVotes` is not in it). Same rules as reactions.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [optionIds], properties: { optionIds: { type: array, items: { type: string } } } }
 *     responses:
 *       200: { description: "data: { messageId, poll: { question, allowMultiple, options: [{ id, text, votes }], voterCount, myVotes } }" }
 *       400: { description: "NOT_A_POLL, VALIDATION_FAILED (unknown option, several on a one-answer poll)" }
 *       403: { description: "READ_ONLY, REQUEST_NOT_ACCEPTED, BLOCKED" }
 */
router.post('/:messageId/vote', validate(voteSchema), postVote);

/**
 * @openapi
 * /messages/{messageId}:
 *   delete:
 *     tags: [Message actions]
 *     summary: Delete for me
 *     description: >
 *       Gone for you only; also unstarred. Your other devices get
 *       `message.deleted` `{ conversationId, topicId, messageId, forMe: true }`.
 *       Nobody else is told. There is no delete for everyone in v1.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { messageId, deleted: true }" }
 */
router.delete('/:messageId', deleteMessage);

/**
 * @openapi
 * /messages/{messageId}:
 *   patch:
 *     tags: [Message actions]
 *     summary: Edit your own text message (within 15 minutes)
 *     description: >
 *       Only the sender, only `kind: text` and not a forwarded message, and only
 *       within `CHAT_EDIT_WINDOW_MINUTES` (15) of sending. Same rules as
 *       writing (read-only chat, unaccepted request, block). Every member gets
 *       `message.updated` `{ conversationId, topicId, messageId, change: 'edited',
 *       text, links, editedAt }`; messages carry `editedAt` (null until edited) so
 *       the app can show "edited". The inbox preview follows when it was the
 *       chat's last message. Sending the same text again changes nothing
 *       (`changed: false`).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 4000 } } }
 *     responses:
 *       200: { description: "data: { conversationId, topicId, messageId, change, text, links, editedAt, changed }" }
 *       400: { description: "NOT_EDITABLE (not text, or forwarded), SYSTEM_MESSAGE, VALIDATION_FAILED" }
 *       403: { description: "NOT_YOUR_MESSAGE, EDIT_WINDOW_PASSED, READ_ONLY, REQUEST_NOT_ACCEPTED, BLOCKED" }
 *       404: { description: MESSAGE_NOT_FOUND }
 */
router.patch('/:messageId', validate(editMessageSchema), patchMessage);

export default router;
