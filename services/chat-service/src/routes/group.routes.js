import { Router } from 'express';

import {
  deleteGroupRoute,
  deleteMember,
  getGroupInfo,
  getMembers,
  patchGroup,
  postAdmin,
  deleteAdmin,
  postGroup,
  postGroupPhoto,
  postLeave,
  postMembers,
  postReport,
} from '../controllers/group.controller.js';
import {
  deleteInvite,
  deleteJoinRequest,
  deleteLink,
  getInvites,
  getJoinPreview,
  getJoinRequests,
  getLink,
  postApproveRequest,
  postDeclineRequest,
  postInvites,
  postJoin,
  postLink,
} from '../controllers/groupJoin.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { handleUploadErrors, uploadGroupPhoto } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  addMembersSchema,
  createGroupSchema,
  leaveGroupSchema,
  reportSchema,
  updateGroupSchema,
  sendInvitesSchema,
} from '../validators/group.validator.js';

/**
 * Groups (slice 4). A group is a conversation of kind `group`: its id is the
 * conversation id, so the thread, topics and read endpoints under
 * /conversations/{id} work on it unchanged.
 */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * /groups:
 *   post:
 *     tags: [Groups]
 *     summary: Create a group
 *     description: >
 *       You become its admin. `memberIds` must be your accepted connections and
 *       not blocked either way; anyone else is left out and listed in
 *       `skipped` with a reason (NOT_CONNECTED, BLOCKED, SELF). The group
 *       appears in every member's inbox at once, with a `group_created`
 *       system line in General. Members get a "Group activity" push.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, memberIds]
 *             properties:
 *               name: { type: string, maxLength: 50, example: 'Weekend Hikers' }
 *               description: { type: string, maxLength: 300 }
 *               groupType: { type: string, enum: [open, private], default: private }
 *               category: { type: string, description: 'Category slug or id from /catalog/interest-categories' }
 *               memberIds: { type: array, items: { type: string }, minItems: 1 }
 *               muted: { type: boolean, description: 'Mute it for yourself from the start' }
 *     responses:
 *       201:
 *         description: "data: { group, skipped }"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/GroupCreated' }
 *       400:
 *         description: "VALIDATION_FAILED, NO_VALID_MEMBERS (details.skipped), INVALID_CATEGORY, GROUP_FULL"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/', validate(createGroupSchema), postGroup);

// --- slice 8a: invite link, join, join requests, invites --------------------------

/**
 * @openapi
 * /groups/join/{code}:
 *   get:
 *     tags: [Invites]
 *     summary: Join-link preview (before joining)
 *     description: >
 *       Any signed-in person with the link. `state`: can_join (Open), can_request
 *       (Private), requested (waiting for admins), member. 404 INVITE_LINK_INVALID
 *       when revoked or replaced.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { conversationId, title, description, avatarUrl, category, groupType, memberCount, state, requestId }" }
 *       404: { description: INVITE_LINK_INVALID }
 *   post:
 *     tags: [Invites]
 *     summary: Open the link — join (Open) or ask to join (Private)
 *     description: >
 *       201 joined (Open group; `member.added` to everyone, system line
 *       `member_joined` via link). 202 request sent (Private; admins get
 *       `join_request.new` and a bell row + push of type `chat_group_join_request`,
 *       one row per request: subject.id = requestId, meta groupName + conversationId
 *       + requestId, deepLink `/notifications` — Approve / Reject sit on the row).
 *       200 already a member. 400 GROUP_FULL.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { conversationId, state: member }" }
 *       201: { description: "data: { conversationId, state: member }" }
 *       202: { description: "data: { conversationId, state: requested, requestId }" }
 */
router.get('/join/:code', getJoinPreview);
router.post('/join/:code', postJoin);

/**
 * @openapi
 * /groups/join/{code}/request:
 *   delete:
 *     tags: [Invites]
 *     summary: Take back my join request
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { withdrawn: true, requestId, conversationId }; admins get join_request.resolved (withdrawn)" }
 *       404: { description: "JOIN_REQUEST_NOT_FOUND, INVITE_LINK_INVALID (link revoked — use DELETE /chat/join-requests/{requestId})" }
 */
router.delete('/join/:code/request', deleteJoinRequest);

/**
 * @openapi
 * /groups/{groupId}/invite-link:
 *   get:
 *     tags: [Invites]
 *     summary: The group's active invite link (admins)
 *     description: "`link` null when there is none. One link at a time; no expiry."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { link: { code, url, deepLink, createdBy, createdAt, joins: directly|by_request } | null, groupType }" }
 *       403: { description: ADMIN_ONLY }
 *   post:
 *     tags: [Invites]
 *     summary: Make a new link (the old one stops working)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: "data: { link, groupType }" }
 *   delete:
 *     tags: [Invites]
 *     summary: Revoke the link
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { link: null, revoked: true }" }
 */
router.get('/:groupId/invite-link', getLink);
router.post('/:groupId/invite-link', postLink);
router.delete('/:groupId/invite-link', deleteLink);

/**
 * @openapi
 * /groups/{groupId}/join-requests:
 *   get:
 *     tags: [Invites]
 *     summary: Pending join requests (admins), oldest first
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { requests: [{ id, userId, displayName, username, avatarUrl, hidden, via, status, createdAt }], count }" }
 */
router.get('/:groupId/join-requests', getJoinRequests);

/**
 * @openapi
 * /groups/{groupId}/join-requests/{requestId}/approve:
 *   post:
 *     tags: [Invites]
 *     summary: Approve (they join) — or POST …/decline
 *     description: >
 *       First admin wins; a second gets 409 JOIN_REQUEST_RESOLVED with who did
 *       it. All admins and the requester get `join_request.resolved`. The
 *       requester also gets a bell row + push `chat_group_request_decided`
 *       (meta.status approved | declined; deepLink `/chat/{groupId}` if approved).
 *       Every admin's `chat_group_join_request` row gets meta.state approved | declined.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: path, name: requestId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { requestId, status: approved|declined }" }
 *       400: { description: GROUP_FULL }
 *       409: { description: "JOIN_REQUEST_RESOLVED (details: { status, resolvedBy })" }
 */
router.post('/:groupId/join-requests/:requestId/approve', postApproveRequest);
router.post('/:groupId/join-requests/:requestId/decline', postDeclineRequest);

/**
 * @openapi
 * /groups/{groupId}/invites:
 *   post:
 *     tags: [Invites]
 *     summary: Invite people by name (admins) — they accept or decline
 *     description: >
 *       Your accepted connections, nobody blocked. Unlike POST /groups/{id}/members
 *       nobody joins without saying yes. Inviting someone again re-sends it.
 *       Each invitee gets `invite.new` and a bell row + push of type
 *       `chat_group_invite` (deepLink `/notifications`, meta groupName +
 *       conversationId + inviteId — Accept / Decline sit on the row). Results per person:
 *       invited, or skipped with SELF / ALREADY_MEMBER / BLOCKED / NOT_CONNECTED.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [userIds], properties: { userIds: { type: array, maxItems: 50, items: { type: string } } } }
 *     responses:
 *       200: { description: "data: { invited, results: [{ userId, status: invited|skipped, inviteId?, reason? }] }" }
 *   get:
 *     tags: [Invites]
 *     summary: Pending invites of this group (admins)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { invites: [{ id, conversationId, status, sentAt, invitee, inviter, group }] }" }
 */
router.post('/:groupId/invites', validate(sendInvitesSchema), postInvites);
router.get('/:groupId/invites', getInvites);

/**
 * @openapi
 * /groups/{groupId}/invites/{inviteId}:
 *   delete:
 *     tags: [Invites]
 *     summary: Cancel a pending invite (admins); the invitee gets invite.cancelled
 *     description: The invitee's `chat_group_invite` bell row for this group is removed.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: path, name: inviteId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { cancelled: true }" }
 */
router.delete('/:groupId/invites/:inviteId', deleteInvite);


/**
 * @openapi
 * /groups/{groupId}:
 *   get:
 *     tags: [Groups]
 *     summary: Group info and settings
 *     description: >
 *       Name, description, photo, type, category, created date, member and
 *       online counts, your role and mute, `actions[]` (what you may do), and
 *       the first 8 members (admins first, then you) each with their own
 *       `actions[]`. `onlineCount` counts only members you may see online —
 *       your connections with Show online status on.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The group
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/GroupEnvelope' }
 *       404:
 *         description: GROUP_NOT_FOUND (also when you are not a member)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     tags: [Groups]
 *     summary: Edit name, description, type or category (admins)
 *     description: A new name writes a `group_renamed` system line. Empty description clears it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, maxLength: 50 }
 *               description: { type: string, maxLength: 300 }
 *               groupType: { type: string, enum: [open, private] }
 *               category: { type: string }
 *     responses:
 *       200:
 *         description: The group
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/GroupEnvelope' }
 *       403:
 *         description: ADMIN_ONLY
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   delete:
 *     tags: [Groups]
 *     summary: Delete the group (admins)
 *     description: Every member loses the chat; they get `conversation.updated` with reason `deleted`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { deleted: true }" }
 *       403:
 *         description: ADMIN_ONLY
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:groupId', getGroupInfo);
router.patch('/:groupId', validate(updateGroupSchema), patchGroup);
router.delete('/:groupId', deleteGroupRoute);

/**
 * @openapi
 * /groups/{groupId}/photo:
 *   post:
 *     tags: [Groups]
 *     summary: Set the group photo (admins)
 *     description: Multipart, one image in a field named `photo` (jpeg, png, webp, heic; 10 MB).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               photo: { type: string, format: binary }
 *     responses:
 *       200:
 *         description: The group, with the new avatarUrl
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/GroupEnvelope' }
 *       400:
 *         description: UNSUPPORTED_FILE_TYPE, FILE_TOO_LARGE
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/:groupId/photo', uploadGroupPhoto, handleUploadErrors, postGroupPhoto);

/**
 * @openapi
 * /groups/{groupId}/members:
 *   get:
 *     tags: [Groups]
 *     summary: Members page
 *     description: >
 *       Admins first, then by when they joined; 30 a page. `q` searches names
 *       and returns one slice (no cursor). Each row has `actions[]` — what you
 *       may do to that person (message, viewProfile, makeAdmin, remove).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 30, maximum: 50 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "data: { members, nextCursor, total }"
 *   post:
 *     tags: [Groups]
 *     summary: Add members (admins)
 *     description: >
 *       Your connections only. Returns who was added and who was skipped with
 *       a reason (NOT_CONNECTED, BLOCKED, ALREADY_MEMBER, SELF). Someone who
 *       left earlier comes back without the old history.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userIds]
 *             properties:
 *               userIds: { type: array, items: { type: string } }
 *     responses:
 *       200: { description: "data: { added: [userId], skipped: [{ userId, reason }] }" }
 *       403:
 *         description: ADMIN_ONLY
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/:groupId/members', getMembers);
router.post('/:groupId/members', validate(addMembersSchema), postMembers);

/**
 * @openapi
 * /groups/{groupId}/members/{userId}:
 *   delete:
 *     tags: [Groups]
 *     summary: Remove a member (admins; admins can remove admins)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { removed, memberCount }" }
 *       400:
 *         description: USE_LEAVE (yourself)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: MEMBER_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /groups/{groupId}/admins/{userId}:
 *   post:
 *     tags: [Groups]
 *     summary: Make a member admin (admins)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, role: admin }" }
 *   delete:
 *     tags: [Groups]
 *     summary: Dismiss as admin (admins; yourself too) — one admin always stays
 *     description: >
 *       The member stays in the group as a normal member. Everyone gets the
 *       system line `admin_removed` and `conversation.updated` (members).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, role: member }" }
 *       403: { description: NOT_ADMIN }
 *       404: { description: MEMBER_NOT_FOUND }
 *       409: { description: "LAST_ADMIN (they are the only admin)" }
 */
router.delete('/:groupId/members/:userId', deleteMember);
router.post('/:groupId/admins/:userId', postAdmin);
router.delete('/:groupId/admins/:userId', deleteAdmin);

/**
 * @openapi
 * /groups/{groupId}/leave:
 *   post:
 *     tags: [Groups]
 *     summary: Leave the group
 *     description: >
 *       The last admin, with others still in, must send `newAdminId` (a
 *       member); without it the answer is NEW_ADMIN_REQUIRED with
 *       `details.candidates`. Promotion and leaving happen in this one call.
 *       The last person out ends the group (`groupDeleted: true`).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               newAdminId: { type: string }
 *     responses:
 *       200: { description: "data: { left, groupDeleted, newAdminId }" }
 *       400:
 *         description: NEW_ADMIN_REQUIRED, MEMBER_NOT_FOUND
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 * /groups/{groupId}/report:
 *   post:
 *     tags: [Groups]
 *     summary: Report the group
 *     description: One open report per person per group; reporting again updates it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: groupId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, enum: [spam, harassment, hate_speech, inappropriate_content, misinformation, something_else] }
 *               details: { type: string, maxLength: 500, description: 'For "Something else"' }
 *     responses:
 *       200: { description: "data: { reported: true }" }
 */
router.post('/:groupId/leave', validate(leaveGroupSchema), postLeave);
router.post('/:groupId/report', validate(reportSchema), postReport);

export default router;
