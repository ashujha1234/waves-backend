import { Router } from 'express';

import {
  deleteCalls,
  deleteOneCall,
  deleteReminder,
  getActiveCall,
  getCalls,
  getOneCall,
  getReminders,
  patchCall,
  postCall,
  postDecline,
  postEnd,
  postHeartbeat,
  postInvite,
  postJoin,
  postRating,
  postRemind,
  postToken,
} from '../controllers/call.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  inviteCallSchema,
  joinCallSchema,
  rateCallSchema,
  remindCallSchema,
  startCallSchema,
  updateCallSchema,
} from '../validators/call.validator.js';

/** Slice 9: voice and video calls. Signalling here; audio and video over Agora. */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * components:
 *   schemas:
 *     Call:
 *       type: object
 *       description: >
 *         One call as the viewer sees it. `direction` (outgoing | incoming |
 *         missed) and `result` are the viewer's own. `participants[].agoraUid`
 *         maps a video tile back to a person. `agora` is only in the response
 *         of the person it is for (start, accept, join), never in events or lists.
 *       properties:
 *         id: { type: string }
 *         conversationId: { type: string }
 *         channel: { type: string, example: call_6a9f... }
 *         media: { type: string, enum: [voice, video] }
 *         isGroup: { type: boolean }
 *         status: { type: string, enum: [ringing, ongoing, ended] }
 *         endReason: { type: string, nullable: true, enum: [completed, cancelled, no_answer, declined, busy, blocked] }
 *         direction: { type: string, enum: [outgoing, incoming, missed] }
 *         result: { type: string, description: "caller: answered | ringing | no_answer | declined | busy | cancelled | blocked; others: answered | ringing | missed | declined | busy | full" }
 *         myState: { type: string, enum: [ringing, joined, left, declined, missed, busy, full] }
 *         myAgoraUid: { type: integer }
 *         myRingUntil: { type: string, format: date-time, nullable: true }
 *         myRating: { type: integer, nullable: true }
 *         initiator: { type: object, description: "{ userId, displayName, avatarUrl, hidden }" }
 *         peer: { type: object, nullable: true, description: "1:1 only: the other person" }
 *         group: { type: object, nullable: true, description: "{ title, avatarUrl, fromDirect } — fromDirect: a 1:1 call people were added to (no title)" }
 *         participants: { type: array, items: { type: object, description: "{ userId, displayName, avatarUrl, hidden, state, agoraUid, isInitiator, joinedAt, leftAt }" } }
 *         joinedCount: { type: integer }
 *         ringingCount: { type: integer }
 *         maxParticipants: { type: integer, example: 8 }
 *         heartbeatSeconds: { type: integer, example: 20 }
 *         startedAt: { type: string, format: date-time }
 *         answeredAt: { type: string, format: date-time, nullable: true }
 *         endedAt: { type: string, format: date-time, nullable: true }
 *         durationSec: { type: integer }
 *     AgoraJoin:
 *       type: object
 *       description: >
 *         joinChannel(token, channel, uid). `token` is null while the server has
 *         no AGORA_APP_CERTIFICATE (an Agora project in testing mode), and
 *         `appId` null while it has no AGORA_APP_ID (development: everything
 *         but audio / video can be tested).
 *       properties:
 *         appId: { type: string, nullable: true }
 *         channel: { type: string }
 *         uid: { type: integer }
 *         token: { type: string, nullable: true }
 *         expiresAt: { type: string, format: date-time, nullable: true }
 */

/**
 * @openapi
 * /calls:
 *   post:
 *     tags: [Calls]
 *     summary: Start a voice or video call from a 1:1, group or hotspot group chat
 *     description: >
 *       Rings everyone else in the chat for 30 s (13 Oct decision #6): socket
 *       `call.ringing` and a phone push. Someone already on a call is not rung
 *       (`myState`/participant state `busy`, `call.busy` to you); a 1:1 to a
 *       busy person ends at once with `endReason: busy`. Group members either
 *       side of a block with you are not rung. A hotspot group (host +
 *       confirmed guests) is a group call: `isGroup` true, `group.title` the
 *       hotspot name, `group.avatarUrl` its cover (2 Dec 2026). Not in
 *       read-only chats (ended / cancelled hotspot) or unaccepted requests. Send `clientCallId` so a retry does not
 *       ring twice. Join Agora with `agora` right away.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [conversationId, media]
 *             properties:
 *               conversationId: { type: string }
 *               media: { type: string, enum: [voice, video] }
 *               clientCallId: { type: string }
 *     responses:
 *       201: { description: "data: Call + { agora: AgoraJoin, created: true }" }
 *       200: { description: "the same clientCallId again: the call already started, created: false" }
 *       403: { description: "BLOCKED, REQUEST_NOT_ACCEPTED, READ_ONLY" }
 *       404: { description: CONVERSATION_NOT_FOUND }
 *       409: { description: "ALREADY_IN_CALL (details.callId), NOBODY_TO_CALL" }
 *       503: { description: "CALLS_NOT_CONFIGURED (production without Agora keys)" }
 *   get:
 *     tags: [Calls]
 *     summary: Your call log, newest first
 *     description: >
 *       Ended calls you were part of, without the ones you removed. `q`
 *       matches the other people's names (as they were on the call) and a
 *       group's title. `filter=missed`: calls you did not answer.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: filter, schema: { type: string, enum: [all, missed], default: all } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "data: { calls: [Call], nextCursor, meta fields, q, filter }" }
 *   delete:
 *     tags: [Calls]
 *     summary: Clear call log (for you only)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { cleared }" }
 */
router.post('/', validate(startCallSchema), postCall);
router.get('/', getCalls);
router.delete('/', deleteCalls);

/**
 * @openapi
 * /calls/active:
 *   get:
 *     tags: [Calls]
 *     summary: The call ringing for you or that you are in — or, with conversationId, the one going on in that chat
 *     description: >
 *       Open the app on this after a call push or a restart. With
 *       `conversationId`: the live call in that chat, for a group header's
 *       "3 in call" (join it with POST /calls/{id}/join).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: conversationId, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { call: Call | null }" }
 */
router.get('/active', getActiveCall);

/**
 * @openapi
 * /calls/reminders:
 *   get:
 *     tags: [Calls]
 *     summary: Your "Remind me" reminders still to come
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { reminders: [{ id, callId, conversationId, caller, media, isGroup, title, remindAt, status }] }" }
 * /calls/reminders/{reminderId}:
 *   delete:
 *     tags: [Calls]
 *     summary: Cancel a reminder
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: reminderId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the reminder, status cancelled" }
 *       404: { description: REMINDER_NOT_FOUND }
 */
router.get('/reminders', getReminders);
router.delete('/reminders/:reminderId', deleteReminder);

/**
 * @openapi
 * /calls/{callId}:
 *   get:
 *     tags: [Calls]
 *     summary: One call (a participant, or a member of the group it is in)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: Call" }
 *       404: { description: CALL_NOT_FOUND }
 *   patch:
 *     tags: [Calls]
 *     summary: Switch voice ↔ video for everyone (call.updated, reason media)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [media], properties: { media: { type: string, enum: [voice, video] } } }
 *     responses:
 *       200: { description: "data: Call" }
 *       409: { description: "NOT_IN_CALL, CALL_ENDED" }
 *   delete:
 *     tags: [Calls]
 *     summary: Remove one call from your log
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { callId, removed: true }" }
 *       404: { description: "CALL_NOT_FOUND (also a call still going on)" }
 */
router.get('/:callId', getOneCall);
router.patch('/:callId', validate(updateCallSchema), patchCall);
router.delete('/:callId', deleteOneCall);

/**
 * @openapi
 * /calls/{callId}/accept:
 *   post:
 *     tags: [Calls]
 *     summary: Answer a call ringing for you
 *     description: >
 *       The first 8 in (the caller included) are in; the 9th gets CALL_FULL.
 *       Everyone gets `call.participant_joined` (and `call.accepted` on the
 *       first answer); your other phones get `call.answered_elsewhere` with the
 *       `deviceId` you send — stop ringing unless it is yours. Retrying returns
 *       the same join info.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { deviceId: { type: string } } }
 *     responses:
 *       200: { description: "data: Call + { agora: AgoraJoin }" }
 *       403: { description: BLOCKED }
 *       409: { description: "NOT_RINGING, CALL_ENDED, CALL_FULL, ALREADY_IN_CALL" }
 * /calls/{callId}/join:
 *   post:
 *     tags: [Calls]
 *     summary: Join (or rejoin) a group call that is going on
 *     description: >
 *       For a group member who declined, missed or left it, or was not rung
 *       (joined the group later). Same answer as accept.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: Call + { agora: AgoraJoin }" }
 *       409: { description: "NOT_RINGING (a 1:1, or nobody answered yet), CALL_ENDED, CALL_FULL, ALREADY_IN_CALL" }
 */
router.post('/:callId/accept', validate(joinCallSchema), postJoin);
router.post('/:callId/join', validate(joinCallSchema), postJoin);

/**
 * @openapi
 * /calls/{callId}/decline:
 *   post:
 *     tags: [Calls]
 *     summary: Decline a call ringing for you (stops it on all your phones)
 *     description: A 1:1 ends (`declined`); a group call goes on for the others.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: Call" }
 *       409: { description: NOT_RINGING }
 * /calls/{callId}/end:
 *   post:
 *     tags: [Calls]
 *     summary: Hang up
 *     description: >
 *       The caller before any answer: cancelled (`call.cancelled`; the ringing
 *       ones get a missed call). A 1:1: ended for both (`call.ended`). A group
 *       call: you leave (`call.participant_left`); it ends when fewer than two
 *       are in and nobody rings. While it rings for you, the same as decline.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: Call" }
 */
router.post('/:callId/decline', postDecline);
router.post('/:callId/end', postEnd);

/**
 * @openapi
 * /calls/{callId}/invite:
 *   post:
 *     tags: [Calls]
 *     summary: Add people to a call you are in (a 1:1 call becomes a group call)
 *     description: >
 *       Your accepted connections, or members of the group the call is in.
 *       Each is rung (`call.ringing`) or skipped with ALREADY_IN_CALL, BUSY,
 *       BLOCKED, NOT_CONNECTED. The others get `call.updated` (reason participants).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [userIds], properties: { userIds: { type: array, maxItems: 7, items: { type: string } } } }
 *     responses:
 *       200: { description: "data: { call: Call, results: [{ userId, status: ringing|skipped, code }] }" }
 *       409: { description: "NOT_IN_CALL, CALL_ENDED, CALL_FULL" }
 */
router.post('/:callId/invite', validate(inviteCallSchema), postInvite);

/**
 * @openapi
 * /calls/{callId}/token:
 *   post:
 *     tags: [Calls]
 *     summary: A fresh Agora token (on onTokenPrivilegeWillExpire)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: AgoraJoin" }
 *       409: { description: "NOT_IN_CALL, CALL_ENDED" }
 * /calls/{callId}/heartbeat:
 *   post:
 *     tags: [Calls]
 *     summary: I am still on the call — send every heartbeatSeconds (20) while in it
 *     description: >
 *       Someone silent for 60 s (app killed, network gone) is taken out of the
 *       call. The socket event `call.heartbeat` `{ callId }` does the same.
 *       Answers how the call stands: hang up if `status` is ended.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { status, myState, endReason }" }
 */
router.post('/:callId/token', postToken);
router.post('/:callId/heartbeat', postHeartbeat);

/**
 * @openapi
 * /calls/{callId}/rating:
 *   post:
 *     tags: [Calls]
 *     summary: Rate the call 1–5 (Call Ended screen); again = replace
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [stars], properties: { stars: { type: integer, minimum: 1, maximum: 5 } } }
 *     responses:
 *       200: { description: "data: { callId, rating }" }
 *       409: { description: "NOT_IN_CALL (never joined), CALL_NOT_OVER (still in it)" }
 * /calls/{callId}/remind:
 *   post:
 *     tags: [Calls]
 *     summary: Remind me to call back (declines the ring if it still rings)
 *     description: >
 *       After `minutes` (default 60): socket `call.reminder`, a bell row and a
 *       phone push. One per call; asking again moves it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: callId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { minutes: { type: integer, minimum: 1, maximum: 1440, default: 60 } } }
 *     responses:
 *       200: { description: "data: { id, callId, conversationId, caller, media, isGroup, title, remindAt, status }" }
 *       409: { description: "NOT_RINGING (your own call, or you answered it)" }
 */
router.post('/:callId/rating', validate(rateCallSchema), postRating);
router.post('/:callId/remind', validate(remindCallSchema), postRemind);

export default router;
