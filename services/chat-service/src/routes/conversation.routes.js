import { Router } from 'express';

import { getConversation, listConversations, startDirect } from '../controllers/conversation.controller.js';
import { postMute } from '../controllers/group.controller.js';
import {
  deleteConversation,
  postAccept,
  postArchive,
  postDecline,
  postPin,
  postReportPerson,
  postWithdraw,
} from '../controllers/request.controller.js';
import { getMessages, getSeenBy, postMessage, postRead } from '../controllers/message.controller.js';
import { getPins, getSearch, getSharedMedia, getStarred, putPins } from '../controllers/messageActions.controller.js';
import { deleteScheduled, getScheduled, patchScheduled, postScheduled, postStopRepeating } from '../controllers/scheduled.controller.js';
import { closeTopic, getTopics, muteTopic, patchTopic, postTopic, reopenTopic } from '../controllers/topic.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  archiveSchema,
  createScheduledSchema,
  createTopicSchema,
  pinSchema,
  replacePinsSchema,
  markReadSchema,
  muteTopicSchema,
  sendMessageSchema,
  startDirectSchema,
  updateScheduledSchema,
  updateTopicSchema,
} from '../validators/conversation.validator.js';
import { muteSchema, reportSchema } from '../validators/group.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /conversations:
 *   get:
 *     tags: [Conversations]
 *     summary: The inbox
 *     description: >
 *       One person's chats — 1:1, groups and hotspot groups in one list —
 *       pinned first, then newest message first.
 *
 *
 *       **Tabs** (`filter`): `all` = accepted chats and requests you sent, not
 *       archived; `unread` = all with unread messages; `requests` = chats
 *       someone not connected to you started; `archived` = archived chats;
 *       `sent` = message requests you sent that are still waiting
 *       (requestState pending_out, Requests → Sent tab, `counts.sent`).
 *       A 1:1 nobody has written in yet is in no tab.
 *
 *
 *       **Category chip** (`category`): a category slug or id. A group sits
 *       under its own category; a 1:1 under the interest you share with the
 *       other person, else their first interest, else none (All only).
 *
 *
 *       **Search** (`q`): matches name, username, group title and the
 *       last-message text. Returns one slice of up to `limit` rows,
 *       `nextCursor` always null.
 *
 *
 *       **counts** are for the active chip and every tab at once, so the header
 *       and tab badges come from one call. `unread` counts chats,
 *       `unreadMessages` counts messages — the designs use both.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: filter, schema: { type: string, enum: [all, unread, requests, archived, sent], default: all } }
 *       - { in: query, name: category, schema: { type: string }, description: Category slug or id }
 *       - { in: query, name: q, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string }, description: nextCursor from the previous page }
 *     responses:
 *       200:
 *         description: A page of rows
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/InboxPage' }
 *       400:
 *         description: "VALIDATION_FAILED (bad filter, limit, page sent) or INVALID_CURSOR"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/', listConversations);

/**
 * @openapi
 * /conversations/direct:
 *   post:
 *     tags: [Conversations]
 *     summary: Open a 1:1 chat (create it the first time)
 *     description: >
 *       Every "Message" entry point calls this: New Chat, a profile's Message
 *       button, a group member's Message. Idempotent — the existing chat comes
 *       back with 200 and `created: false`.
 *
 *
 *       A new chat stays out of both inboxes until its first message.
 *
 *
 *       Not connected and their "Who can message me" is Everyone: the chat is a
 *       request — `requestState: pending_out` for you, `pending_in` for them.
 *       Connected: `accepted` on both sides. A pending chat between two people
 *       who have since connected turns `accepted` when either opens it.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId]
 *             properties:
 *               userId: { type: string, description: The other person }
 *     responses:
 *       200:
 *         description: The chat already existed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ConversationEnvelope' }
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ConversationEnvelope' }
 *       400:
 *         description: "CANNOT_MESSAGE_SELF, VALIDATION_FAILED"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: "BLOCKED (either side), MESSAGES_RESTRICTED (their setting is Nobody, or Connections and you are not one; details.messagesFrom says which)"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: USER_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/direct', validate(startDirectSchema), startDirect);

/**
 * @openapi
 * /conversations/{conversationId}:
 *   get:
 *     tags: [Conversations]
 *     summary: One inbox row
 *     description: >
 *       The same shape as a row of GET /conversations. Used for the thread
 *       header, and to refresh a row after a `conversation.updated` event.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The row
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data: { $ref: '#/components/schemas/Conversation' }
 *       404:
 *         description: CONVERSATION_NOT_FOUND (also when you are not a member)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:conversationId', getConversation);

/**
 * @openapi
 * /conversations/{conversationId}/topics:
 *   get:
 *     tags: [Topics]
 *     summary: The topics row
 *     description: >
 *       General first, then the rest in the order they were made. Each topic
 *       carries your unread count (the dot), whether you muted it, and
 *       `actions[]` — what you may do to it (`rename`, `close` / `reopen`,
 *       `mute` / `unmute`). `canCreate` says whether to show "+ Topic".
 *
 *
 *       Who may: in a 1:1 either person; in a group, create = admins,
 *       rename / close = the topic's creator or an admin; in a hotspot chat
 *       the host. General is never renamed or closed.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Topics
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicList' }
 *       404:
 *         description: CONVERSATION_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   post:
 *     tags: [Topics]
 *     summary: Create a topic
 *     description: >
 *       Name 1–30 characters, unique in the chat (any case; "General" is
 *       taken). At most 20 topics per chat, General included. Writes a
 *       `topic_created` system line into the new topic and sends
 *       `topic.created`; with `notifyMembers` (default true) members get a push.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name: { type: string, maxLength: 30, example: 'Football Sunday' }
 *               description: { type: string, maxLength: 200 }
 *               notifyMembers: { type: boolean, default: true }
 *     responses:
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicEnvelope' }
 *       400:
 *         description: VALIDATION_FAILED
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: "ADMIN_ONLY, REQUEST_NOT_ACCEPTED, READ_ONLY"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: "TOPIC_NAME_TAKEN, TOPIC_LIMIT_REACHED (details.maxTopics)"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:conversationId/topics', getTopics);
router.post('/:conversationId/topics', validate(createTopicSchema), postTopic);

/**
 * @openapi
 * /conversations/{conversationId}/topics/{topicId}:
 *   patch:
 *     tags: [Topics]
 *     summary: Rename a topic, or change its description
 *     description: >
 *       A rename writes a `topic_renamed` system line ({ from, to }) into the
 *       topic. Sending the same name changes nothing and announces nothing.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, maxLength: 30 }
 *               description: { type: string, maxLength: 200, description: 'Empty string clears it' }
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicEnvelope' }
 *       403:
 *         description: "GENERAL_TOPIC_LOCKED, ADMIN_ONLY"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: TOPIC_NAME_TAKEN
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/:conversationId/topics/:topicId', validate(updateTopicSchema), patchTopic);

/**
 * @openapi
 * /conversations/{conversationId}/topics/{topicId}/close:
 *   post:
 *     tags: [Topics]
 *     summary: Close a topic
 *     description: >
 *       History stays readable; sending is refused with TOPIC_CLOSED until it is
 *       reopened. Writes a `topic_closed` system line. Topics are never deleted.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Closed (or already was)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicEnvelope' }
 *       403:
 *         description: "GENERAL_TOPIC_LOCKED, ADMIN_ONLY"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /conversations/{conversationId}/topics/{topicId}/reopen:
 *   post:
 *     tags: [Topics]
 *     summary: Reopen a closed topic
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Open (or already was)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicEnvelope' }
 *       403:
 *         description: "GENERAL_TOPIC_LOCKED, ADMIN_ONLY"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/:conversationId/topics/:topicId/close', closeTopic);
router.post('/:conversationId/topics/:topicId/reopen', reopenTopic);

/**
 * @openapi
 * /conversations/{conversationId}/topics/{topicId}/mute:
 *   post:
 *     tags: [Topics]
 *     summary: Mute or unmute one topic, for you only
 *     description: >
 *       On / off, no duration (13 Oct). A muted topic — or a muted chat —
 *       sends you no push; messages still arrive and count as unread. Anyone,
 *       General included. Your other devices get `topic.updated`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [muted]
 *             properties:
 *               muted: { type: boolean }
 *     responses:
 *       200:
 *         description: The topic, with your `muted`
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/TopicEnvelope' }
 */
router.post('/:conversationId/topics/:topicId/mute', validate(muteTopicSchema), muteTopic);

/**
 * @openapi
 * /conversations/{conversationId}/messages:
 *   get:
 *     tags: [Messages]
 *     summary: A page of one topic, newest first
 *     description: >
 *       Scroll back by passing `nextCursor` as `cursor`. Without `topicId` the
 *       page is from General. Messages older than your "delete chat" are not
 *       returned. Opening a thread marks it delivered to you, so the sender's
 *       single tick turns double.
 *
 *
 *       `status` is set on your own messages only: `sent`, `delivered`,
 *       `seen`. `receipts` says how far the other person has got, so ticks on
 *       older pages can be drawn without asking again; `readUpTo` is null when
 *       either of you has read receipts off, or the chat is an unaccepted
 *       request.
 *
 *
 *       Slice 6a: every message has `sender`, `replyTo`, `forwarded`,
 *       `reactions`, `myReaction`, `starred`, `pinned`; messages you deleted
 *       for yourself are left out. `after` (a `newerCursor` from GET
 *       /messages/{id}/around) reads the page just newer than it instead,
 *       still newest first, with the next `newerCursor`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: query, name: topicId, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: after, schema: { type: string }, description: 'Slice 6a: newer than this cursor; not with cursor' }
 *     responses:
 *       200:
 *         description: Messages
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/MessagePage' }
 *       404:
 *         description: CONVERSATION_NOT_FOUND, TOPIC_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   post:
 *     tags: [Messages]
 *     summary: Send a text message
 *     description: >
 *       Make a `clientMessageId` on the phone and send it; a retry with the
 *       same one returns the first message (200) instead of a second bubble.
 *
 *
 *       In a request you started (`pending_out`) one message goes through until
 *       they accept; the next is `REQUEST_PENDING`. A request someone sent you
 *       (`pending_in`) cannot be answered until it is accepted (slice 5):
 *       `REQUEST_NOT_ACCEPTED`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: 'Slice 6b: text, or one of attachmentIds / location / poll / story'
 *             properties:
 *               text: { type: string, maxLength: 4000 }
 *               clientMessageId: { type: string, maxLength: 64, example: 'c-1739431234567-42' }
 *               topicId: { type: string, description: 'Defaults to General' }
 *               replyToMessageId: { type: string, description: 'Slice 6a: the message this answers (same chat, any topic)' }
 *               attachmentIds: { type: array, maxItems: 5, items: { type: string }, description: 'Slice 6b: ids from POST /chat/uploads; text = caption (photos / videos only)' }
 *               location: { type: object, description: 'Slice 6b: { lat, lng, address?, city?, country?, source: auto|search }; no text' }
 *               poll: { type: object, description: 'Slice 6b: { question (120), options (2–6, 60 each, all different), allowMultiple }; no text' }
 *               story: { type: object, description: 'Slice 6b: { storyId } — a reply to the other person''s story; text required; 1:1 only' }
               card: { type: object, description: '#88: { cardId } — one of your own published cards; text is an optional note. Errors: CARD_NOT_FOUND (404), CARD_NOT_LIVE (400). The message comes back kind card with card { cardId, slug, ownerId, kind, title, name, headline, photoUrl, colour }; open it with GET /cards/slug/{slug}?via=chat' }
 *     responses:
 *       200:
 *         description: Already sent (same clientMessageId)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/MessageEnvelope' }
 *       201:
 *         description: Sent
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/MessageEnvelope' }
 *       400:
 *         description: "VALIDATION_FAILED (empty, over 4000, bad topicId, two kinds of content); 6b: MIXED_ATTACHMENTS, TOO_MANY_FILES, STORY_REPLY_DIRECT_ONLY, STORY_NOT_THEIRS"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       403:
 *         description: "BLOCKED, REQUEST_PENDING, REQUEST_NOT_ACCEPTED, MESSAGES_RESTRICTED, READ_ONLY, TOPIC_CLOSED"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: "CONVERSATION_NOT_FOUND, TOPIC_NOT_FOUND, MESSAGE_NOT_FOUND (reply), ATTACHMENT_NOT_FOUND, STORY_NOT_FOUND; 409 ATTACHMENT_USED"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:conversationId/messages', getMessages);
router.post('/:conversationId/messages', validate(sendMessageSchema), postMessage);

/**
 * @openapi
 * /conversations/{conversationId}/read:
 *   post:
 *     tags: [Messages]
 *     summary: Mark read
 *     description: >
 *       Up to `upToMessageId`, or everything when it is left out. With
 *       `topicId` only that topic; without, every topic. Returns the unread
 *       that is left. The other person gets `receipt.read` only when both of
 *       you have read receipts on and the chat is not an unaccepted request.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               topicId: { type: string }
 *               upToMessageId: { type: string }
 *     responses:
 *       200:
 *         description: Unread left
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     unreadCount: { type: integer, example: 0 }
 *                     topicUnread: { type: object, additionalProperties: { type: integer } }
 *                     readUpTo: { type: string, format: date-time }
 *       404:
 *         description: CONVERSATION_NOT_FOUND, TOPIC_NOT_FOUND, MESSAGE_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/:conversationId/read', validate(markReadSchema), postRead);

/**
 * @openapi
 * /conversations/{conversationId}/messages/{messageId}/seen-by:
 *   get:
 *     tags: [Messages]
 *     summary: Who has read your message (groups)
 *     description: >
 *       `seen` and `delivered` lists with names and times, for one of your own
 *       messages. Members with read receipts off, or blocked either way, are
 *       not listed; `hiddenCount` says how many. Times are when that person's
 *       read / delivered point reached this message or later.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: messageId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { seen: [{ userId, displayName, avatarUrl, at }], delivered: [...], hiddenCount, memberCount }" }
 *       403:
 *         description: NOT_YOUR_MESSAGE
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: MESSAGE_NOT_FOUND, CONVERSATION_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:conversationId/messages/:messageId/seen-by', getSeenBy);

/**
 * @openapi
 * /conversations/{conversationId}/messages/search:
 *   get:
 *     tags: [Message actions]
 *     summary: Search messages in one chat
 *     description: >
 *       Every topic, or one with `topicId`. Case-insensitive match on the
 *       message text (6b adds captions, file names and poll questions to what
 *       is matched). Newest first; each result has its `topic` and the
 *       `message` (with `sender`). `total` counts all matches. Jump to one
 *       with GET /messages/{id}/around.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: query, name: q, required: true, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: topicId, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { q, total, results: [{ topic: { id, name, isGeneral, closed }, message }], nextCursor }" }
 *       400: { description: VALIDATION_FAILED (no q) }
 */
router.get('/:conversationId/messages/search', getSearch);

/**
 * @openapi
 * /conversations/{conversationId}/starred:
 *   get:
 *     tags: [Message actions]
 *     summary: Your starred messages in this chat
 *     description: "Newest first, every topic. Same result shape as search. `starredCount` is also on GET /conversations/{id}."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { results: [{ topic, message }], starredCount, nextCursor }" }
 */
router.get('/:conversationId/starred', getStarred);

/**
 * @openapi
 * /conversations/{conversationId}/media:
 *   get:
 *     tags: [Media]
 *     summary: Shared Media — Media, Links, Docs
 *     description: >
 *       One chat, every topic, newest first; paged by message (a message with
 *       3 photos gives 3 items). `media` = photos and videos, `docs` =
 *       documents, `links` = URLs found in messages (title fills in a few
 *       seconds after sending; null when the page had none or could not be read).
 *       `counts` are for the three tab labels.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: query, name: type, schema: { type: string, enum: [media, links, docs], default: media } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { type, counts: { media, links, docs }, items: [{ messageId, topicId, createdAt, sender, caption?, attachment? | url, domain, title }], nextCursor }" }
 */
router.get('/:conversationId/media', getSharedMedia);
/**
 * @openapi
 * /conversations/{conversationId}/scheduled:
 *   post:
 *     tags: [Scheduling]
 *     summary: Schedule a text message (once, daily or weekly)
 *     description: >
 *       `sendAt` is an ISO time with offset, after now and at most 365 days
 *       ahead; `timezone` the phone's IANA zone (a repeat keeps that local time,
 *       and weekly the same weekday). Goes to `topicId`, else General. Limits:
 *       10 active per chat (5 of them repeating), 50 in all — 409 SCHEDULE_LIMIT
 *       with `details.scope` chat / repeat / person. Refused up front where a
 *       send would be (READ_ONLY, TOPIC_CLOSED, REQUEST_NOT_ACCEPTED, BLOCKED).
 *       Only you see it; your devices get `scheduled.created`. When it is sent:
 *       `message.new` to the chat as usual, and `scheduled.sent` to you; if the
 *       send is refused then (you left, were blocked, the topic closed…) it is
 *       cancelled and you get `scheduled.cancelled` with that code as `reason`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [text, sendAt, timezone]
 *             properties:
 *               text: { type: string, maxLength: 4000 }
 *               sendAt: { type: string, example: '2026-10-15T08:00:00+05:30' }
 *               timezone: { type: string, example: 'Asia/Kolkata' }
 *               repeat: { type: string, enum: [none, daily, weekly], default: none }
 *               topicId: { type: string }
 *               clientScheduleId: { type: string }
 *     responses:
 *       201: { description: "data: { id, conversationId, topicId, text, sendAt, timezone, repeat, status, cancelReason, sentCount, lastSentAt, lastMessageId, createdAt, updatedAt, created }" }
 *       400: { description: "VALIDATION_FAILED (timezone, sendAt format), SEND_TIME_PAST, SEND_TIME_TOO_FAR" }
 *       403: { description: "READ_ONLY, TOPIC_CLOSED, REQUEST_NOT_ACCEPTED, BLOCKED" }
 *       409: { description: "SCHEDULE_LIMIT (details: { scope, max })" }
 *   get:
 *     tags: [Scheduling]
 *     summary: Your active scheduled messages in this chat, soonest first
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { scheduled: [...], counts: { active, repeating }, limits: { perChat, repeatingPerChat, perPerson } }" }
 */
router.post('/:conversationId/scheduled', validate(createScheduledSchema), postScheduled);
router.get('/:conversationId/scheduled', getScheduled);

/**
 * @openapi
 * /conversations/{conversationId}/scheduled/{scheduledId}:
 *   patch:
 *     tags: [Scheduling]
 *     summary: Edit a scheduled message (only what has not been sent)
 *     description: Any of text, sendAt, timezone, repeat. Same time rules and limits. `scheduled.updated` to your devices.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: scheduledId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the scheduled message" }
 *       404: { description: SCHEDULED_NOT_FOUND }
 *       409: { description: "SCHEDULED_NOT_ACTIVE (sent or cancelled), SCHEDULE_LIMIT" }
 *   delete:
 *     tags: [Scheduling]
 *     summary: Cancel it
 *     description: "`scheduled.cancelled` with reason CANCELLED to your devices."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: scheduledId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the scheduled message, status cancelled" }
 */
router.patch('/:conversationId/scheduled/:scheduledId', validate(updateScheduledSchema), patchScheduled);
router.delete('/:conversationId/scheduled/:scheduledId', deleteScheduled);

/**
 * @openapi
 * /conversations/{conversationId}/scheduled/{scheduledId}/stop-repeating:
 *   post:
 *     tags: [Scheduling]
 *     summary: Stop repeating — the next one still goes, then it is done
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: scheduledId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the scheduled message, repeat none" }
 */
router.post('/:conversationId/scheduled/:scheduledId/stop-repeating', postStopRepeating);


/**
 * @openapi
 * /conversations/{conversationId}/topics/{topicId}/pins:
 *   get:
 *     tags: [Message actions]
 *     summary: The pinned bar of a topic, in order
 *     description: >
 *       Pins of messages you deleted for yourself are not listed but still
 *       take a slot (`count` includes them; `max` is 3).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { topicId, max, count, pins: [{ pinnedBy, pinnedAt, message }] }" }
 *   put:
 *     tags: [Message actions]
 *     summary: Replace or reorder the pins in one call
 *     description: >
 *       `messageIds` (0–3, all from this topic) become the bar, in this order.
 *       Pins that stay keep who pinned them. Everyone gets `message.updated`
 *       per change (`pinned`, `unpinned`, or one `reordered`), each with the
 *       new `pins`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *       - { in: path, name: topicId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [messageIds], properties: { messageIds: { type: array, maxItems: 3, items: { type: string } } } }
 *     responses:
 *       200: { description: "Same as GET" }
 *       400: { description: "VALIDATION_FAILED (more than 3), SYSTEM_MESSAGE" }
 *       403: { description: "READ_ONLY, REQUEST_NOT_ACCEPTED, BLOCKED" }
 *       404: { description: "MESSAGE_NOT_FOUND (not in this topic), TOPIC_NOT_FOUND" }
 */
router.get('/:conversationId/topics/:topicId/pins', getPins);
router.put('/:conversationId/topics/:topicId/pins', validate(replacePinsSchema), putPins);

/**
 * @openapi
 * /conversations/{conversationId}/mute:
 *   post:
 *     tags: [Conversations]
 *     summary: Mute or unmute a chat for yourself
 *     description: >
 *       On / off, no duration (13 Oct). Muted: no push for any message in it;
 *       messages still arrive and count as unread. Any kind of chat. Your
 *       other devices get `conversation.updated` with reason `muted`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [muted]
 *             properties:
 *               muted: { type: boolean }
 *     responses:
 *       200: { description: "data: { muted }" }
 */
router.post('/:conversationId/mute', validate(muteSchema), postMute);

/**
 * @openapi
 * /conversations/{conversationId}/accept:
 *   post:
 *     tags: [Requests]
 *     summary: Accept a message request (receiver)
 *     description: >
 *       Both sides become accepted; read receipts work from here; a
 *       request_accepted system line goes into General; both get
 *       conversation.updated with reason request_accepted.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { requestState: accepted }" }
 *       403:
 *         description: BLOCKED
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: NOT_A_REQUEST (details.requestState)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /conversations/{conversationId}/decline:
 *   post:
 *     tags: [Requests]
 *     summary: Decline a message request (receiver), silently
 *     description: >
 *       Gone from your Requests. The sender is not told - they keep seeing
 *       Delivered, and anything they write later (even after withdrawing and
 *       asking again) reaches you nowhere, until you connect or you accept
 *       after all. Deleting a request is the same as declining it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { declined: true }" }
 *       409:
 *         description: NOT_A_REQUEST
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /conversations/{conversationId}/withdraw:
 *   post:
 *     tags: [Requests]
 *     summary: Withdraw (Unsend) your request (sender)
 *     description: Any time before it is accepted. The request and its message are removed from both sides.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { withdrawn: true, messagesRemoved }" }
 *       409:
 *         description: NOT_A_REQUEST
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/:conversationId/accept', postAccept);
router.post('/:conversationId/decline', postDecline);
router.post('/:conversationId/withdraw', postWithdraw);

/**
 * @openapi
 * /conversations/{conversationId}/report:
 *   post:
 *     tags: [Requests]
 *     summary: Report the other person in a 1:1
 *     description: >
 *       Same 6 reasons as a group report. From a request it also declines it,
 *       and the request's message is attached for the moderator. Groups use
 *       POST /groups/{id}/report.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, enum: [spam, harassment, hate_speech, inappropriate_content, misinformation, something_else] }
 *               details: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: "data: { reported: true, requestDeclined }" }
 *       400:
 *         description: NOT_A_DIRECT_CHAT, VALIDATION_FAILED
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /conversations/{conversationId}/archive:
 *   post:
 *     tags: [Conversations]
 *     summary: Archive or unarchive a chat (any kind)
 *     description: Archiving also unpins. A new message brings it back to the inbox unless it is muted.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [archived], properties: { archived: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { archived }" }
 * /conversations/{conversationId}/pin:
 *   post:
 *     tags: [Conversations]
 *     summary: Pin or unpin a chat at the top of the inbox
 *     description: At most 3 pinned chats. An archived chat cannot be pinned.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [pinned], properties: { pinned: { type: boolean } } }
 *     responses:
 *       200: { description: "data: { pinned }" }
 *       409:
 *         description: "PIN_LIMIT_REACHED (details.maxPinned), CHAT_ARCHIVED"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/:conversationId/report', validate(reportSchema), postReportPerson);
router.post('/:conversationId/archive', validate(archiveSchema), postArchive);
router.post('/:conversationId/pin', validate(pinSchema), postPin);

/**
 * @openapi
 * /conversations/{conversationId}:
 *   delete:
 *     tags: [Conversations]
 *     summary: Delete a 1:1 for yourself
 *     description: >
 *       Everything up to now is gone for you for good; the chat leaves your
 *       inbox and comes back, empty, with the next message either of you sends.
 *       The other person keeps their copy. A request you received is declined.
 *       Groups: leave instead (USE_LEAVE).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: conversationId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { deleted: true, clearedAt }" }
 *       400:
 *         description: USE_LEAVE
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.delete('/:conversationId', deleteConversation);

export default router;
