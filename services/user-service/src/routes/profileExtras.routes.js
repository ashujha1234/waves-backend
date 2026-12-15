import { Router } from 'express';

import { deleteMyAccount, getAccountDeletionPreview } from '../controllers/accountDeletion.controller.js';
import { getMutualCounts } from '../controllers/connection.controller.js';
import {
  deactivateAccount,
  getMyInviteLink,
  getMyShareLink,
  getStats,
  heartbeat,
  reactivateAccount,
  reverseGeocodeLocation,
  saveEditProfileScreen,
} from '../controllers/user.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { accountDeletionSchema, deactivateSchema, editProfileSchema } from '../validators/user.validator.js';

/**
 * The parts of the profile screen that are not the profile document itself: the
 * share sheet, the presence dot, another person's stats bar, the account's own
 * state, and the one Save that covers the whole of Edit Profile.
 *
 * The caller's own counts are **not** here — they ride along on `GET /users/me`
 * as `stats`, because that screen draws the header and the counts at once.
 *
 * Its own router, mounted at `/users` **before** user.routes.js, because
 * `/users/:userId` in that file would swallow every two-segment path here. Same
 * reason host tools sit in front of hotspot routes.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /users/me/share:
 *   get:
 *     tags: [Users]
 *     summary: Share Profile
 *     description: >
 *       Uses the username when there is one — that is the half of the link a
 *       recipient recognises — and the account id when there is not.
 *
 *
 *       **8 Sep 2026:** no longer refuses on a private profile. That 409 held
 *       while the receiving end (`GET /users/by-username/{username}`) gave a
 *       private target the bare identity card — the link would look fine until
 *       tapped, then refuse. It no longer refuses either: the restricted view
 *       now carries bio, job title and location too, so a private account's
 *       link opens to real content. The response carries `visibility` so a
 *       client can still say "only your name and photo show" on a private
 *       account's share sheet if it wants to.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Share payload
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ShareLink'
 *       404:
 *         description: No profile yet (`code` NOT_FOUND, "Create a profile first")
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me/share', getMyShareLink);

/**
 * @openapi
 * /users/me/invite:
 *   get:
 *     tags: [Users]
 *     summary: Invite Friends — my app invite link (chat slice 8)
 *     description: >
 *       The link, share text and QR payload for bringing friends to the app.
 *       Same handle as /users/me/share (username, else account id), so it
 *       never changes. Who signed up through it is not tracked yet.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "data: { code, url, deepLink, text, qrPayload, avatarUrl }"
 *       404:
 *         description: No profile yet
 */
router.get('/me/invite', getMyInviteLink);

/**
 * @openapi
 * /users/me/profile:
 *   patch:
 *     tags: [Users]
 *     summary: Save the whole Edit Profile screen at once
 *     description: >
 *       The wizard writes each step through its own PUT — `/users/me/basic`,
 *       `/professional`, `/interests` — which is right for a wizard. Edit Profile
 *       has a single Save button over all three sections, and three requests
 *       behind one button means a half-saved profile the moment the second fails,
 *       with no sensible way to say which half landed.
 *
 *
 *       Nested sections merge field by field: sending `professional.jobTitle` does
 *       not clear the company. Arrays are the deliberate exception — `skills` and
 *       `interests` arrive as the complete list the editor is showing, because
 *       merging those would make removal impossible.
 *
 *
 *       Also carries the three Privacy toggles this same screen draws —
 *       `privacy.showLocation`, `privacy.discoverableNearby`,
 *       `privacy.showConnectionCount` (edit profile 2.png) — behind the same
 *       Save button as everything else on this screen. **7 Sep 2026:** this used
 *       to say those toggles were saved immediately via a separate
 *       `PATCH /users/me/privacy` call; the current design puts them under this
 *       screen's own Save, so they moved here. `visibility` and `shareStatus`
 *       are not on this screen and still live on `/me/privacy`, unchanged. The
 *       avatar is still its own upload, not part of this payload.
 *
 *
 *       **Username (1 Oct 2026):** a *new* value must be 3–20 characters (an
 *       unchanged grandfathered longer handle is accepted as-is), and once
 *       onboarding is finished it may change once every 30 days — a change inside
 *       the window is **409 `USERNAME_CHANGE_COOLDOWN`** with
 *       `details.nextChangeAt`, and nothing else in the request is saved. The old
 *       handle is released immediately; `GET /users/by-username/{old}` stops
 *       resolving.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/EditProfileRequest'
 *     responses:
 *       200:
 *         description: The saved profile
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileEnvelope'
 *       400:
 *         description: Validation failed (including a new username over 20 characters)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: "`USERNAME_TAKEN` (taken in the meantime) or `USERNAME_CHANGE_COOLDOWN`"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UsernameConflictError'
 */
router.patch('/me/profile', validate(editProfileSchema), saveEditProfileScreen);

/**
 * @openapi
 * /users/me/presence/heartbeat:
 *   post:
 *     tags: [Users]
 *     summary: Keep the green dot lit
 *     description: >
 *       Call while the app is in the foreground, at the interval the response
 *       gives back in `onlineWindowMs` — set by the server so it can change
 *       without an app update.
 *
 *
 *       Presence is stored as a timestamp and published only as a boolean.
 *       "Last seen 4 minutes ago" on a stranger's profile is a surveillance
 *       feature; a dot that is on or off is not. Somebody who has switched off
 *       `shareStatus` reads as offline, indistinguishably from actually being
 *       offline — which is the point of switching it off.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Recorded, with the window length }
 */
router.post('/me/presence/heartbeat', heartbeat);

/**
 * @openapi
 * /users/me/deactivate:
 *   post:
 *     tags: [Users]
 *     summary: Deactivate the account
 *     description: >
 *       The red link at the foot of Edit Profile. **This is not delete.** The
 *       profile is hidden; the account, its posts, its hotspot history and its
 *       connections all survive, and `POST /users/me/reactivate` brings it back.
 *       Deleting for good is `POST /users/me/account-deletion`.
 *
 *
 *       Visibility is forced to private and propagated to feed-service, because a
 *       deactivated profile whose posts kept circulating in Explore would be
 *       deactivated in name only. The previous visibility is returned so a client
 *       can offer to restore it — reactivation does not restore it automatically,
 *       for the same reason turning a profile public again does not re-publish old
 *       posts. Widening access is a choice, never a side effect.
 *
 *
 *       Requires `{ "confirm": true }`, so an action this consequential cannot
 *       happen on a mis-routed tap.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Deactivated }
 *       409: { description: Already deactivated }
 */
router.post('/me/deactivate', validate(deactivateSchema), deactivateAccount);

/**
 * @openapi
 * /users/me/reactivate:
 *   post:
 *     tags: [Users]
 *     summary: Reactivate the account
 *     description: >
 *       Leaves the profile **private**. Reopening it is the account holder's call.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Reactivated }
 *       409: { description: Already active }
 */
router.post('/me/reactivate', reactivateAccount);

/**
 * @openapi
 * /users/me/account-deletion:
 *   get:
 *     tags: [Account deletion]
 *     summary: What deleting would remove, and whether it is allowed yet
 *     description: >
 *       Everything the Delete account screen draws before the button is pressed.
 *
 *
 *       **`willLose`** is the YOU WILL LOSE box: `cards` ("All your DID cards and
 *       shared links"), `joinedHotspots` and `hostedHotspots` ("5 joined
 *       hotspots and 2 you host"), `connections`, `groups` (always **null** —
 *       there is no groups feature to count; draw the line without a number) and
 *       `unwithdrawnBalance` ("₹3,200 in unwithdrawn balance").
 *
 *
 *       **`blockers`** is the "Cancel your hotspots first" sheet: every hosted
 *       live/upcoming hotspot someone has joined (title, date, joined count,
 *       money held, cover), plus `unwithdrawnBalance` when it is above zero.
 *       `canDelete` is false while either is non-empty; `reasons` names which
 *       (`hosted_hotspots`, `unwithdrawn_balance`).
 *
 *
 *       Counts that belong to hotspot-service come from its internal account
 *       summary. If it cannot be reached this is a **503**
 *       (`DELETION_CHECK_UNAVAILABLE`) — the screen cannot honestly say
 *       "you can delete" without it.
 *
 *
 *       `deletion` is non-null when an earlier attempt stopped part-way; the POST
 *       resumes it.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Preview
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountDeletionPreviewResponse'
 *       503:
 *         description: hotspot-service unreachable — nothing can be promised
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   post:
 *     tags: [Account deletion]
 *     summary: Delete my account — permanently
 *     description: >
 *       Body must be exactly `{ "confirm": "DELETE" }` — case-sensitive, the
 *       "Type DELETE to confirm" field. Anything else is a **400**.
 *
 *
 *       Re-checks the blockers first (hotspot-service; **503** if it cannot be
 *       asked — never deletes blind) and answers **409
 *       `ACCOUNT_DELETION_BLOCKED`** with the same `blockers` body as the GET if
 *       any remain.
 *
 *
 *       Then runs, in order: hotspot-service cleanup (requests and waitlist
 *       cancelled, seats released with the usual refund, unjoined hosted
 *       hotspots cancelled, reviews anonymised) → feed-service (posts removed,
 *       stories deleted) → notification-service (inbox deleted) → this service
 *       (cards, connections, requests, blocks, search history and KYC documents
 *       deleted; profile scrubbed to "Deleted user", username freed) →
 *       auth-service (sessions revoked, email freed) **last**.
 *
 *
 *       **Resumable.** Each finished step is recorded. If one fails the answer is
 *       **502 `ACCOUNT_DELETION_INCOMPLETE`** naming `failedStep`; nothing that
 *       already ran is undone or repeated, and sending the same POST again
 *       continues from that step. A finished deletion answers 200 again with
 *       `alreadyDeleted: true`. A second POST while one is still running is
 *       **409 `ACCOUNT_DELETION_IN_PROGRESS`**.
 *
 *
 *       Payments, refunds, payouts and reviews are kept in their services and
 *       show the account as "Deleted user". After success the access token
 *       still verifies until it expires, but auth-service has revoked the
 *       refresh token — sign the user out.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AccountDeletionRequest'
 *     responses:
 *       200:
 *         description: Deleted (or already was)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountDeletionResult'
 *       400:
 *         description: confirm was not exactly "DELETE"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: >
 *           `ACCOUNT_DELETION_BLOCKED` (hosted hotspots with people joined, or an
 *           unwithdrawn balance — `details.blockers`), or
 *           `ACCOUNT_DELETION_IN_PROGRESS`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountDeletionBlockedError'
 *       502:
 *         description: A step failed part-way — retry the same POST to continue
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AccountDeletionIncompleteError'
 *       503:
 *         description: hotspot-service unreachable for the blocker check — nothing was deleted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me/account-deletion', getAccountDeletionPreview);
router.post('/me/account-deletion', validate(accountDeletionSchema), deleteMyAccount);

/**
 * @openapi
 * /users/me/mutuals:
 *   get:
 *     tags: [Connections]
 *     summary: Mutual connection counts for a set of accounts
 *     description: >
 *       The "12 mutuals" line, in batch. One aggregation over the connection
 *       graph, because a request list renders a dozen cards at once and a lookup
 *       per card would be a dozen round trips for one screen.
 *
 *
 *       Read by hotspot-service for its join-request cards. Every requested id
 *       appears in the response, so an absent key never has to be interpreted.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: ids
 *         required: true
 *         schema: { type: string }
 *         description: Comma-separated account ids, at most 100
 *     responses:
 *       200: { description: An object keyed by userId }
 */
router.get('/me/mutuals', getMutualCounts);

/**
 * @openapi
 * /users/geocode/reverse:
 *   get:
 *     tags: [Users]
 *     summary: Turn coordinates into a city
 *     description: >
 *       The "Auto-detected" chip beside Location on Edit Profile.
 *
 *
 *       Returns the **city only** — never the street address the provider gave
 *       back. The profile stores a city, and passing the full result through would
 *       put a precise home address one careless assignment away from a public
 *       field.
 *
 *
 *       Writes nothing. It tells the client what the coordinates look like; the
 *       save goes through `PATCH /users/me/profile`. A lookup that also wrote
 *       would mean opening the screen with location permission granted silently
 *       changed the profile.
 *
 *
 *       **503** when no provider is configured for the deployment — there is no
 *       fallback better than saying so, and a guessed city written onto somebody's
 *       profile is worse than an empty field.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: lat, required: true, schema: { type: number } }
 *       - { in: query, name: lng, required: true, schema: { type: number } }
 *     responses:
 *       200: { description: City, country and a ready-made label }
 *       503: { description: No geocoding provider configured }
 */
router.get('/geocode/reverse', reverseGeocodeLocation);

/**
 * @openapi
 * /users/{userId}/stats:
 *   get:
 *     tags: [Users]
 *     summary: Another person's stats bar
 *     description: >
 *       The same three counts as the `stats` block on `GET /users/me`, under that
 *       person's privacy settings and the viewer's own access. Posts and hotspots
 *       are counted by their owning services with the caller's token, so a
 *       stranger's "Posts" figure counts what they can actually see.
 *
 *
 *       Still its own route, unlike the caller's own counts: the other-profile
 *       screen loads its tab strip separately, and other services read these
 *       numbers without wanting the profile document.
 *
 *
 *       **A private account answers with its counts** — deliberately, and unlike
 *       `GET /users/{userId}/connections`, which refuses with 403. Three numbers
 *       say how *much* there is; the endpoints that would say *what* each apply
 *       their own privacy rules and hand a stranger nothing. "24 Posts" above a
 *       locked tab is the whole point of a locked tab.
 *
 *
 *       Counts-only is a contract: this response carries `posts`, `hotspots` and
 *       `connections` and nothing identifying. Profile fields live on
 *       `GET /users/{userId}`, which restricts a private account to the identity
 *       card.
 *
 *
 *       A count that could not be fetched comes back as **`null`, not `0`** —
 *       show a dash. `connections` is **omitted** when the owner has switched off
 *       "Show connection count"; `connectionsHidden` says so.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The three counts }
 *       404: { description: 'No profile — also a deleted account, or a block in either direction (same answer, on purpose)' }
 */
router.get('/:userId/stats', getStats);

export default router;
