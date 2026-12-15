import { Router } from 'express';

import {
  checkUsernameAvailability,
  searchUsers,
  updatePrivacy,
  getMyPrivacy,
  getUsernameSuggestions,
  deleteMyProfile,
  getMyProfile,
  getProfileByUserId,
  getProfileByUsername,
  getProfilesBulk,
  listProfiles,
  patchMyProfile,
  upsertMyProfile,
} from '../controllers/user.controller.js';
import { authenticate, requireRole } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import {
  privacySchema,
  updateProfileSchema,
  upsertProfileSchema,
} from '../validators/user.validator.js';

const router = Router();

// Every profile route requires a valid access token from auth-service.
router.use(authenticate);

/**
 * @openapi
 * /users:
 *   get:
 *     tags: [Users]
 *     summary: List profiles (admin only)
 *     security:
 *       - adminAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Case-insensitive match on displayName
 *     responses:
 *       200:
 *         description: Paginated profile list
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileListResponse'
 *       403:
 *         description: Caller is not an admin
 */
router.get('/', requireRole('admin'), listProfiles);

/**
 * @openapi
 * /users/me:
 *   get:
 *     tags: [Users]
 *     summary: The caller's own profile, stats bar included
 *     description: >
 *       Everything the profile header needs: name, `@username`, the job-title
 *       chip, bio, city and `createdAt` for "Joined Oct 2025" — plus the stats
 *       bar as **`stats`**, so "24 Posts · 8 Hotspots · 156 Connections" arrives
 *       with the profile instead of behind a second request.
 *
 *
 *       `stats.posts` comes from feed-service and `stats.hotspots` from
 *       hotspot-service; `stats.connections` is counted here. A count that could
 *       not be fetched is **`null`, not `0`** — show a dash. Nobody should read
 *       "0 Posts" on their own profile because feed-service was restarting. An
 *       unreachable service never fails this call, it only nulls its count.
 *
 *
 *       Replaces the old `GET /users/me/stats`, which no longer exists.
 *       Somebody else's counts are still `GET /users/{userId}/stats`.
 *
 *
 *       **`usernameMeta`** (1 Oct 2026) feeds Settings → Username: `setAt`
 *       ("Set 12 Mar 2026"), `changedAt`, `nextChangeAt` (null when a change is
 *       allowed now) and `canChange`. The first pick during onboarding does not
 *       start the 30-day clock.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Profile found, with the stats bar under `data.stats`
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileEnvelope'
 *       404:
 *         description: No profile created yet
 */
router.get('/me', getMyProfile);

/**
 * @openapi
 * /users/me:
 *   put:
 *     tags: [Users]
 *     summary: Create or replace the caller's profile
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpsertProfileRequest'
 *     description: >
 *       Legacy whole-document write. `username` follows the same rules as every
 *       other write path: a *new* value is 3–20 characters, must be free, and —
 *       after onboarding — may change once every 30 days.
 *     responses:
 *       200:
 *         description: Existing profile updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileEnvelope'
 *       201:
 *         description: Profile created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileEnvelope'
 *       400:
 *         description: Validation failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: "`USERNAME_TAKEN` or `USERNAME_CHANGE_COOLDOWN` (with `details.nextChangeAt`)"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UsernameConflictError'
 */
router.put('/me', validate(upsertProfileSchema), upsertMyProfile);

/**
 * @openapi
 * /users/me:
 *   patch:
 *     tags: [Users]
 *     summary: Partially update the caller's profile
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpsertProfileRequest'
 *     description: >
 *       Same username rules as `PUT /users/me` — this is not a way round the
 *       30-day cooldown.
 *     responses:
 *       200:
 *         description: Profile updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProfileEnvelope'
 *       404:
 *         description: No profile to update
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: "`USERNAME_TAKEN` or `USERNAME_CHANGE_COOLDOWN`"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UsernameConflictError'
 */
router.patch('/me', validate(updateProfileSchema), patchMyProfile);

/**
 * @openapi
 * /users/me:
 *   delete:
 *     tags: [Users]
 *     summary: "Deprecated — use POST /users/me/account-deletion"
 *     deprecated: true
 *     description: >
 *       **Deprecated (1 Oct 2026).** The Delete account screen uses
 *       `GET`/`POST /users/me/account-deletion`, which checks the hosting and
 *       balance blockers and cleans up across every service.
 *
 *
 *       This older route still works exactly as before: it erases the profile row
 *       in this service and nothing else — no blocker check, nothing told to
 *       hotspot-, feed-, notification- or auth-service, cards/connections/KYC left
 *       behind. Kept only so an older client does not break.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       204:
 *         description: Profile row deleted
 *       404:
 *         description: No profile to delete
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.delete('/me', deleteMyProfile);

/**
 * @openapi
 * /users/username-available:
 *   get:
 *     tags: [Users]
 *     summary: Check whether a username is free
 *     description: >
 *       Powers the "Available" chip on profile creation step 2 of 5 and on
 *       Settings → Username. When the name is taken, returns up to three
 *       alternatives that are confirmed free (each ≤ 20 characters). The
 *       caller's own current username reads as available (`isCurrent: true`),
 *       so re-saving an unchanged profile does not flag the field — even a
 *       grandfathered handle longer than 20.
 *
 *
 *       **New usernames are 3–20 characters** (was 30). `canChange` /
 *       `nextChangeAt` say whether the caller may change their username *now*
 *       (once every 30 days after onboarding; the first pick is free), so the
 *       Save button can be greyed before the user types anything.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: u
 *         required: true
 *         schema: { type: string, minLength: 3, maxLength: 20 }
 *         example: aman_sharma
 *         description: Letters, numbers, dots and underscores only
 *     responses:
 *       200:
 *         description: Availability result
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UsernameAvailability'
 *       400:
 *         description: Username missing or malformed (including longer than 20)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/username-available', checkUsernameAvailability);

/**
 * @openapi
 * /users/search:
 *   get:
 *     tags: [Users]
 *     summary: Find people by name or username
 *     description: >
 *       The header magnifier's people half, and the "Tag people" picker on the
 *       create-post screen.
 *
 *
 *       Private accounts appear in results. That is deliberate: you have to be
 *       able to find someone before you can ask to connect with them. What stays
 *       hidden is their content, not their existence — each card carries
 *       `visibility` so the client can label it, and their posts are filtered by
 *       feed-service.
 *
 *
 *       The query is regex-escaped before it reaches the database, so a caller
 *       cannot inject a pattern that pins the CPU.
 *
 *
 *       Each row carries `connectionState` (the Connect button) and `interests`
 *       (step-5 categories, labels resolved) — the same `PersonCard` as the
 *       people section of GET /search, which shares this filter.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema: { type: string, minLength: 2 }
 *         example: aman
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Matching person cards
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PersonCardPage'
 *       400:
 *         description: Query shorter than 2 characters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/search', searchUsers);

/**
 * @openapi
 * /users/me/privacy:
 *   patch:
 *     tags: [Users]
 *     summary: Update privacy & safety settings
 *     description: >
 *       Every field is optional; send only what changed (the screens write each
 *       toggle as it is flipped). Settings → Privacy & safety maps as:
 *       **"Public profile"** = `visibility` (`public`/`private`),
 *       **"Show me on the map"** = `discoverableNearby`. Chat reads
 *       `messagesFrom` and `readReceipts` through
 *       `GET /internal/users/{userId}/privacy`. (13 Oct 2026: `showJoinedHotspots`,
 *       `gatePhone`, `gateEmail` and `joinRequestsFrom` were removed — sent now,
 *       they are ignored; card phone/email are always connections-only.) The MESSAGES section
 *       (13 Oct 2026): **"Who can message me"** = `messagesFrom`,
 *       **"Read receipts"** = `readReceipts` (default true — chat),
 *       **"Show online status"** = `shareStatus` — the dot (`isOnline`) is
 *       only ever sent to accepted connections; everyone else always gets false.
 *
 *
 *       New accounts are **private** by default — a new user has not decided
 *       yet, and defaulting to public would publish their first posts to
 *       strangers before they knew the setting existed.
 *
 *
 *       Going **private** also asks feed-service to downgrade this account's
 *       existing `public` posts to `connections`. Without that step, "my profile
 *       is private" would be false for everything posted beforehand.
 *
 *
 *       Going **public** does *not* re-publish them. Narrowing access
 *       automatically is safe; widening it on a settings toggle is not — posts
 *       written for connections were written for connections, and would have to
 *       be re-shared deliberately.
 *
 *
 *       `propagated: false` in the response means feed-service could not be
 *       reached, so older public posts may still be public. It is surfaced
 *       rather than swallowed for exactly that reason.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/PrivacyUpdateRequest'
 *     responses:
 *       200:
 *         description: Updated, with what happened to existing posts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PrivacyResponse'
 *       400:
 *         description: No setting sent, or a value of the wrong type
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No profile yet
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   get:
 *     tags: [Users]
 *     summary: Settings → Privacy & safety, in one read
 *     description: >
 *       Every privacy setting (see the PATCH for what each means) plus the two
 *       SAFETY row counts: `blockedCount` ("Blocked users 4", people *you*
 *       blocked) and `hiddenHotspotsCount` ("Hidden hotspots 2", from
 *       hotspot-service). `hiddenHotspotsCount` is **null** when
 *       hotspot-service could not be reached — draw a dash; the rest of the
 *       screen still works.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Settings and counts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PrivacySettingsResponse'
 *       404:
 *         description: No profile yet
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.patch('/me/privacy', validate(privacySchema), updatePrivacy);
router.get('/me/privacy', getMyPrivacy);

/**
 * @openapi
 * /users/bulk:
 *   get:
 *     tags: [Users]
 *     summary: Public profile cards for several accounts
 *     description: >
 *       Lets other services render names and avatars — the hotspot host card and
 *       the participant avatar stack — without reaching into this service's
 *       database. Returns publicly safe fields only, and omits ids with no
 *       profile rather than erroring, since skipping the wizard is normal.
 *
 *
 *       **Deleted and blocked accounts are placeholders, not omissions** (1 Oct
 *       2026) — a review, payment or past hotspot elsewhere still has to print a
 *       name. Both carry `hidden: true` and nothing identifying (no username,
 *       photo, bio, job title or presence). A deleted account reads
 *       `displayName: "Deleted user"`, `deleted: true`; a block in either
 *       direction reads a neutral `"Chum user"`, so neither side can tell who
 *       blocked whom. Every normal row carries `hidden: false`. Filter on
 *       `hidden` to drop them from lists.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: ids
 *         required: true
 *         schema: { type: string }
 *         example: '66b1f0c2e1a4f2a1b8c9d0e1,66b1f0c2e1a4f2a1b8c9d0e2'
 *         description: Comma-separated account ids, at most 100
 *     responses:
 *       200:
 *         description: Profile cards
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/BulkProfileResponse'
 *       400:
 *         description: ids missing, or more than 100 supplied
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/bulk', getProfilesBulk);

/**
 * @openapi
 * /users/username-suggestions:
 *   get:
 *     tags: [Users]
 *     summary: Suggest usernames from a full name
 *     description: >
 *       Powers the "Auto-suggested based on your name" hint under the username
 *       field on step 2. Every returned handle is checked against the
 *       collection first, so a suggestion is never already taken.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: name
 *         required: true
 *         schema: { type: string, minLength: 2 }
 *         example: Aman Sharma
 *     responses:
 *       200:
 *         description: Up to five free usernames, each 3–20 characters
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     suggestions:
 *                       type: array
 *                       items: { type: string }
 *                       example: ['aman_sharma', 'aman.sharma', 'amansharma']
 *       400:
 *         description: Name missing or too short
 */
router.get('/username-suggestions', getUsernameSuggestions);

/**
 * @openapi
 * /users/by-username/{username}:
 *   get:
 *     tags: [Users]
 *     summary: Resolve a Share Profile link — the receiving end of screen 89
 *     description: >
 *       `GET /users/me/share` hands out `{baseUrl}/u/{handle}`, where `handle`
 *       is the username. Nothing resolved that back to an account until now —
 *       `GET /users/{userId}` takes an auth-service id, not a username, so
 *       opening a shared link or scanning the QR had nowhere to go.
 *
 *
 *       Same three-payload rule as `GET /users/{userId}` — see that route for
 *       what the owner, public and restricted views each contain. A scanned
 *       link is a stranger until proven otherwise, so this never returns the
 *       owner view for anyone but the profile's own account.
 *
 *
 *       Looked up case-insensitively — `username` is stored lowercase, and a
 *       link retyped or auto-capitalised by a share sheet still resolves.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: username
 *         required: true
 *         schema: { type: string }
 *         example: alex-rivera
 *     responses:
 *       200:
 *         description: Owner, public or restricted view — check `restricted`
 *       404:
 *         description: >
 *           No profile with that username — also a deleted account, a block in
 *           either direction, or an old username after a change (no redirect).
 *           Same message for all of them, on purpose.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/by-username/:username', getProfileByUsername);

/**
 * @openapi
 * /users/{userId}:
 *   get:
 *     tags: [Users]
 *     summary: Another user's profile header
 *     description: >
 *       Three payloads, chosen by who is asking:
 *
 *
 *       * **yourself** — the owner view, the same body as `GET /users/me` without
 *         `stats`.
 *
 *       * **a public account** — the publicly safe view: name, `@username`,
 *         avatar, bio, job title, verified badge, online dot, `createdAt`, and
 *         `city` **only** if that person has "Show location on profile" on.
 *
 *       * **a private account you are not connected to** — the identity card
 *         only: `userId`, `displayName`, `username`, `avatarUrl`, `visibility`,
 *         `identityVerified`, `isOnline`, `createdAt`, and **`restricted: true`**.
 *         No bio, no job title, no city. Draw the locked state off `restricted`
 *         rather than off empty fields — a bio nobody wrote and a bio being
 *         withheld look identical otherwise.
 *
 *
 *       **No caller but the owner ever receives coordinates.**
 *       `location.coordinates` and `location.point` are owner-only fields; this
 *       endpoint returns a `city` at most. It previously answered with the owner
 *       view for every caller, which put the exact pinned spot of any account,
 *       private ones included, in reach of any signed-in stranger.
 *
 *
 *       A private account answers **200, not 403**. A stranger has to be able to
 *       tell they found the right person before pressing Connect.
 *       `GET /users/{userId}/connections` does refuse — a name is not an
 *       enumeration of somebody's circle.
 *
 *       `connectionState` drives the header's Connect button, same values as
 *       `GET /users/{userId}/connect`: `none` (Connect), `requested` (you asked,
 *       waiting: Requested / Withdraw), `awaiting_your_approval` (they asked
 *       you: Accept / Decline), `connected` (Message; `connectedAt` is set).
 *       `connectionRequestId` is set only for `awaiting_your_approval`: the id
 *       for `POST /users/me/connections/requests/{requestId}/accept|decline`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *         description: The auth-service account id
 *     responses:
 *       200:
 *         description: Owner, public or restricted view — check `restricted`
 *       404:
 *         description: >
 *           Profile not found — also a deleted account or a block in either
 *           direction (same answer, so a block is never revealed)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:userId', getProfileByUserId);

export default router;
