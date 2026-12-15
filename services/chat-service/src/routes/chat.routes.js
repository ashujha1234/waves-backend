import { Router } from 'express';

import {
  deleteMyJoinRequest,
  getMyInvites,
  getMyJoinRequests,
  postAcceptInvite,
  postDeclineInvite,
} from '../controllers/groupJoin.controller.js';
import { getHotspotChat } from '../controllers/hotspotChat.controller.js';
import { getForwardTargets, postUploads } from '../controllers/messageActions.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { enforcePerKindLimits, handleUploadErrors, uploadAttachments } from '../middlewares/upload.js';

/** `/chat/*`: chat-wide reads that belong to no one conversation. */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * /chat/forward-targets:
 *   get:
 *     tags: [Message actions]
 *     summary: Who the "Forward to" picker lists
 *     description: >
 *       `groups` (groups and hotspot groups, with member count), `recent`
 *       (your 1:1 chats, newest first) and `people` (connections with no chat
 *       yet — forward with `userIds`). Read-only chats, requests and blocked
 *       people are left out. `q` filters by name / username / title. Each
 *       list is cut at `limit`; not paginated.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: "data: { groups: [{ conversationId, kind, title, avatarUrl, memberCount }], recent: [{ conversationId, userId, displayName, username, avatarUrl }], people: [{ conversationId: null, userId, … }], maxTargets: 5 }" }
 */
router.get('/forward-targets', getForwardTargets);

/**
 * @openapi
 * /chat/uploads:
 *   post:
 *     tags: [Media]
 *     summary: Upload files for a message (step one)
 *     description: >
 *       Multipart, field `files`: 1–5 photos, or one video, one voice note or
 *       one document — one kind per call. Answers with attachment ids; send the
 *       message with `attachmentIds` (and a `clientMessageId`) next. A retry of
 *       the send reuses the ids. Uploads no message uses within 24 hours are
 *       deleted.
 *
 *
 *       Types: jpg png webp heic heif gif; mp4 mov webm avi mkv 3gp m4v;
 *       m4a aac mp3 ogg wav; pdf doc docx xls xlsx ppt pptx txt zip. A part
 *       sent as application/octet-stream is typed by its file extension.
 *       Limits: photo 10 MB, video 50 MB, voice 10 MB, document 25 MB.
 *
 *
 *       Optional form fields: `fromCamera` (true / false) — the "Camera" tag;
 *       `durationMs` and `waveform` (JSON array of up to 64 numbers 0–1) for a
 *       voice note. The server measures duration and size itself where it can
 *       and takes a video's thumbnail; `thumbnailUrl` / `durationMs` are null
 *       when it could not.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               files: { type: array, items: { type: string, format: binary } }
 *               fromCamera: { type: boolean }
 *               durationMs: { type: integer }
 *               waveform: { type: string, example: '[0.2,0.6,0.9,0.4]' }
 *     responses:
 *       201: { description: "data: { attachments: [{ id, kind, url, thumbnailUrl, mimeType, sizeBytes, name, width, height, durationMs, waveform, fromCamera }] }" }
 *       400: { description: "NO_FILES, UNSUPPORTED_FILE_TYPE, FILE_TOO_LARGE, TOO_MANY_FILES, MIXED_ATTACHMENTS, VALIDATION_FAILED (waveform, durationMs)" }
 */
router.post('/uploads', uploadAttachments, handleUploadErrors, enforcePerKindLimits, postUploads);

/**
 * @openapi
 * /chat/invites:
 *   get:
 *     tags: [Invites]
 *     summary: Group invites waiting for me, newest first
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { invites: [{ id, conversationId, status, sentAt, inviter, group: { id, title, avatarUrl, memberCount, groupType } }], count }" }
 */
router.get('/invites', getMyInvites);

/**
 * @openapi
 * /chat/invites/{inviteId}/accept:
 *   post:
 *     tags: [Invites]
 *     summary: Accept a group invite (join) — or POST …/decline
 *     description: >
 *       Accept sets meta.state = accepted on the invitee's `chat_group_invite`
 *       bell row; decline removes that row.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: inviteId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { status: accepted|declined, conversationId }" }
 *       403: { description: "BLOCKED (the inviter and you are blocked now)" }
 *       404: { description: "INVITE_NOT_FOUND, GROUP_NOT_FOUND" }
 *       409: { description: "INVITE_RESOLVED (already answered or cancelled)" }
 */
router.post('/invites/:inviteId/accept', postAcceptInvite);
router.post('/invites/:inviteId/decline', postDeclineInvite);

/**
 * @openapi
 * /chat/join-requests:
 *   get:
 *     tags: [Invites]
 *     summary: My pending join requests (Private groups I asked to join), newest first
 *     description: >
 *       For the "My Join Requests" section next to group invites. Requests to
 *       groups that were deleted are left out. Max 50, not paginated.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { requests: [{ id, conversationId, status: pending, via, createdAt, group: { id, title, avatarUrl, memberCount, groupType } }], count }" }
 */
router.get('/join-requests', getMyJoinRequests);

/**
 * @openapi
 * /chat/join-requests/{requestId}:
 *   delete:
 *     tags: [Invites]
 *     summary: Take back my join request by its id
 *     description: >
 *       Same as DELETE /groups/join/{code}/request, but needs no invite link,
 *       (both remove the admins' `chat_group_join_request` bell rows for it),
 *       so it still works after the admins revoke or replace the link. Admins
 *       and you get `join_request.resolved` with status withdrawn.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: requestId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { withdrawn: true, requestId, conversationId }" }
 *       404: { description: "JOIN_REQUEST_NOT_FOUND (not yours, not pending, or already answered)" }
 */
router.delete('/join-requests/:requestId', deleteMyJoinRequest);

/**
 * @openapi
 * /chat/hotspots/{hotspotId}:
 *   get:
 *     tags: [Invites]
 *     summary: Open a hotspot's group chat (host entry point too)
 *     description: >
 *       Makes the group if it does not exist yet and brings its members up to
 *       date, then returns the inbox row (with "hotspot": name, times, place,
 *       cover, status, readOnly and why), plus `hotspot.host` { userId,
 *       displayName, username, avatarUrl } and `onlineCount` (other members
 *       online that you may see online — same rule as GET /conversations/{id})
 *       for the header "Host: <name> · M online". Members: the host and people
 *       with a confirmed (going) seat; anyone else 403 NOT_A_HOTSPOT_MEMBER.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: hotspotId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: the conversation row (kind hotspot) with hotspot" }
 *       403: { description: NOT_A_HOTSPOT_MEMBER }
 *       404: { description: HOTSPOT_NOT_FOUND }
 */
router.get('/hotspots/:hotspotId', getHotspotChat);

export default router;
