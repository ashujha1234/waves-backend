import { Router } from 'express';

import {
  getBlockedIds,
  getConnectedWith,
  getInterestCategories,
  getInterestImages,
  getPrivacySettings,
  getProfilePreview,
  setPresence,
} from '../controllers/internal.controller.js';
import {
  internalCreateChatTicket,
  internalListUserTickets,
  internalUpdateChatTicket,
} from '../controllers/support.controller.js';
import { getCardPreview } from '../controllers/card.controller.js';
import { internalFileContent, internalFilePreview } from '../controllers/sharedFile.controller.js';
import { internalAddStrike, internalGetStrikes } from '../controllers/adminUsers.controller.js';
import { internalAuth } from '../middlewares/internalAuth.js';

/**
 * Service-to-service only: an `X-Internal-Key` header, not a user token. The
 * gateway does not route /internal, so these are reachable only on the service
 * port from inside the stack.
 */
const router = Router();

router.use(internalAuth);

/**
 * @openapi
 * /internal/users/{userId}/blocked-ids:
 *   get:
 *     tags: [Internal]
 *     summary: Everyone hidden from this user by a block, either direction
 *     description: >
 *       The union of the people this user blocked **and** the people who blocked
 *       them. A block is enforced symmetrically, so filter on the whole set.
 *       An unknown userId answers an empty list.
 *
 *
 *       Called by other services, never by a client. Authenticated with
 *       `X-Internal-Key`.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Blocked ids
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InternalBlockedIdsResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/blocked-ids', getBlockedIds);

/**
 * @openapi
 * /internal/users/{userId}/privacy:
 *   get:
 *     tags: [Internal]
 *     summary: The privacy settings other services enforce
 *     description: >
 *       `messagesFrom`, `readReceipts` and `shareStatus` (chat) and `visibility`.
 *       A user with no profile row gets the schema defaults: everyone / true /
 *       true / private.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Settings
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InternalPrivacyResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/privacy', getPrivacySettings);

/**
 * @openapi
 * /internal/profiles/preview/{username}:
 *   get:
 *     tags: [Internal]
 *     summary: A public profile's link-preview card (for the gateway's /u page)
 *     description: >
 *       Only an active, public profile answers; private, deactivated, deleted
 *       and unknown are the same 404.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *       - { in: path, name: username, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { displayName, username, avatarUrl, bio }" }
 *       404: { description: Not found, or not public }
 */
router.get('/profiles/preview/:username', getProfilePreview);

/**
 * @openapi
 * /internal/cards/preview/{slug}:
 *   get:
 *     tags: [Internal]
 *     summary: A shared card for the gateway's /c page (BE-4)
 *     description: >
 *       The stranger view: public rows only, phone/email never, gated lists what
 *       a connection would see. Draft, archived, reach connections, owner not
 *       active, and unknown slugs are the same 404. No userId, not counted as a view.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: card (stranger view) + owner { displayName, username, avatarUrl }" }
 *       404: { description: Not available }
 */
router.get('/cards/preview/:slug', getCardPreview);

/**
 * @openapi
 * /internal/files/preview/{code}:
 *   get:
 *     tags: [Internal]
 *     summary: A shared file for the gateway's /f/{code} page
 *     description: 200 live share (no owner userId), 410 FILE_EXPIRED / FILE_STOPPED with the name, 404 unknown.
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The file }
 *       404: { description: Unknown }
 *       410: { description: Expired or stopped }
 * /internal/files/content/{code}:
 *   get:
 *     tags: [Internal]
 *     summary: The bytes of a live shared file, streamed by the gateway's /f/{code}/download
 *     parameters:
 *       - { in: path, name: code, required: true, schema: { type: string } }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The file }
 *       404: { description: Unknown }
 *       410: { description: Expired or stopped }
 */
router.get('/files/preview/:code', internalFilePreview);
router.get('/files/content/:code', internalFileContent);

/**
 * @openapi
 * /internal/users/{userId}/connected:
 *   get:
 *     tags: [Internal]
 *     summary: Are two users connected, and is either blocking the other?
 *     description: >
 *       `blocked` is either direction. `connected` is always false when
 *       `blocked` is true. Asking about yourself answers false / false.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - { in: query, name: with, required: true, schema: { type: string }, description: The other userId }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Relationship
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InternalConnectedResponse'
 *       400:
 *         description: "`with` missing"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/connected', getConnectedWith);

/**
 * @openapi
 * /internal/users/{userId}/interest-categories:
 *   get:
 *     tags: [Internal]
 *     summary: The interest categories a user picked, in their order
 *     description: >
 *       `{ id, slug, label }` per category, inactive ones left out. Used by
 *       chat-service to file a 1:1 chat under an inbox category chip. No
 *       profile answers an empty list.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Categories }
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId/interest-categories', getInterestCategories);

/**
 * @openapi
 * /internal/catalog/interest-images:
 *   get:
 *     tags: [Internal]
 *     summary: Current image URL of every activity (hotspot-service URL refresh)
 *     description: >
 *       `{ id, slug, imageUrl }` per interest, inactive ones included.
 *       hotspot-service uses it to rewrite the activity image URL frozen on each
 *       hotspot after storage moves (e.g. local disk to Azure).
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Interest images }
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/catalog/interest-images', getInterestImages);

/**
 * @openapi
 * /internal/presence:
 *   post:
 *     tags: [Internal]
 *     summary: Mark users online or offline (chat-service's socket)
 *     description: >
 *       chat-service calls this so the app needs no heartbeat of its own.
 *       `online: true` stamps `lastSeenAt` (on socket open, then every couple
 *       of minutes while the socket stays open); `online: false` clears it when
 *       the person's last socket closes, unless a stamp newer than `at` is
 *       already there. Who sees the dot is unchanged: "Show online status" and
 *       connections only.
 *     parameters:
 *       - { in: header, name: X-Internal-Key, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userIds, online]
 *             properties:
 *               userIds: { type: array, items: { type: string }, minItems: 1, maxItems: 1000 }
 *               online: { type: boolean }
 *               at: { type: string, format: date-time, description: When chat-service saw the change. Defaults to now. }
 *     responses:
 *       200: { description: "Recorded: `{ updated, onlineWindowMs }`" }
 *       400:
 *         description: Bad body
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing or wrong internal key
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/presence', setPresence);

// Chat with support — chat-service keeps the conversation, the ticket lives here.
router.post('/support/chat-tickets', internalCreateChatTicket);
router.patch('/support/chat-tickets/:ref', internalUpdateChatTicket);
router.get('/support/users/:userId/tickets', internalListUserTickets);

// AD-4: strike from a hotspot cancelled by an admin decision.
router.post('/admin/users/:userId/strike', internalAddStrike);
router.get('/admin/users/:userId/strikes', internalGetStrikes);

export default router;
