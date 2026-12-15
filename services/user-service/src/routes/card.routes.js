import { Router } from 'express';

import {
  createCard,
  deleteCard,
  getCardShare,
  getMyCard,
  getMyCardSummary,
  getPublicCard,
  listMyCards,
  resolveCard,
  updateCard,
  uploadCardPhoto,
  addGalleryPhoto,
  removeGalleryPhoto,
} from '../controllers/card.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { handleUploadErrors, requireFile, uploadImage } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  closeBusiness,
  getBusinessCheck,
  submitBusinessCheck,
  updateBusinessCheck,
} from '../controllers/businessVerification.controller.js';
import { reportCard } from '../controllers/cardReport.controller.js';
import { getCardStats, getTeamMemberStats } from '../controllers/cardStats.controller.js';
import { getCompanyPage } from '../controllers/companyPage.controller.js';
import {
  getSavedCard,
  listSavedCards,
  markSavedCardSeen,
  removeSavedCard,
  saveCard,
  updateSavedCard,
} from '../controllers/savedCard.controller.js';
import {
  acceptInvite,
  declineInvite,
  getInviteQr,
  inviteMember,
  joinByQr,
  leaveTeam,
  listMyInvites,
  listMyTeamCards,
  listTeam,
  previewTeamJoin,
  removeMember,
  resendInvite,
  updateMember,
} from '../controllers/team.controller.js';
import {
  attachBadge,
  dropBadge,
  listMyWorkEmails,
  moveBadgeHere,
  sendCode,
  verifyCode,
} from '../controllers/workEmail.controller.js';
import {
  attachBadgeSchema,
  businessCheckSchema,
  businessCheckUpdateSchema,
  createCardSchema,
  moveWorkEmailSchema,
  cardReportSchema,
  saveCardSchema,
  teamInviteSchema,
  teamMemberUpdateSchema,
  updateSavedCardSchema,
  sendWorkEmailSchema,
  updateCardSchema,
  verifyWorkEmailSchema,
} from '../validators/card.validator.js';

/**
 * Digital ID Studio — "Design, edit and share your cards".
 *
 * Mounted at `/cards` rather than under `/users/me`, because a card has a public
 * life of its own: `GET /cards/{slug}` is opened by people who are not the owner
 * and may not have an account relationship with them. Nesting the whole feature
 * under `/users/me` would have meant the shared-card route living somewhere that
 * reads as "my own profile".
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /cards/me:
 *   get:
 *     tags: [Cards]
 *     summary: My cards
 *     description: >
 *       The studio list, active first. Includes fields marked private, which
 *       `GET /cards/{slug}` withholds — the owner is the one person who should see
 *       everything on their own card.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Cards (active first, then newest), with total and active counts in meta. Not paginated.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MyCardsResponse'
 *       401:
 *         description: Missing or bad token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   post:
 *     tags: [Cards]
 *     summary: Create a card
 *     description: >
 *       `fields` is an ordered list of `{ kind, label, value }` rather than a
 *       fixed set of columns. What goes on a card is the owner's choice — two
 *       emails, no phone, three links — and columns would decide that for them.
 *       `kind` is what lets the client pick an icon and a keyboard.
 *
 *
 *       Card Studio (3 Dec 2026): `kind` is general | company | professional |
 *       business (default general). `status: "draft"` saves a half-made card that
 *       never resolves; `published` (default) needs `general.activity` on a
 *       General card and `work.company` on a Company or Business card, else 400
 *       CARD_INCOMPLETE. Each row has `visibility` public | connect | hidden.
 *       `title` may be left out — it is taken from the activity or company.
 *       `badge` is set by the server only. A user's first live card becomes
 *       primary; `isPrimary: true` makes this one primary and clears the others.
 *       At most 5 live (published, switched-on) cards: a 6th published card is
 *       409 CARD_LIMIT with details { allowance, active }. Drafts do not count.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201: { description: The new card (owner view) }
 *       400: { description: VALIDATION_FAILED or CARD_INCOMPLETE (details name the missing keys) }
 *       409: { description: CARD_LIMIT (all 5 slots used) or CARD_PRIMARY_BUSY (another request changed the primary card at the same moment; retry) }
 */
router.get('/me', listMyCards);
router.post('/me', validate(createCardSchema), createCard);

/**
 * @openapi
 * /cards/me/summary:
 *   get:
 *     tags: [Cards]
 *     summary: Just the counts, for the profile block
 *     description: >
 *       "3 active cards" on the Digital ID Studio row. Its own endpoint because
 *       that block renders on every profile open and needs two integers — shipping
 *       every card with every field to print one line of text would send a
 *       person's whole contact book to draw it. `allowance` (5) and `free`
 *       drive the "3 of 5 used" bar.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: "{ total, active, drafts, allowance, free }" }
 */
router.get('/me/summary', getMyCardSummary);

/**
 * @openapi
 * /cards/resolve:
 *   get:
 *     tags: [Cards]
 *     summary: Turn a scanned code into an account id
 *     description: >
 *       What hotspot-service calls when a host points the camera at an attendee's
 *       card on the check-in screen.
 *
 *
 *       Returns **only** the userId. The host is admitting somebody to an event;
 *       they have no business receiving the email addresses and phone numbers on
 *       the rest of the card, and an endpoint that returned the whole thing "for
 *       convenience" would hand them over on every scan.
 *
 *
 *       Accepts any shape a QR might legitimately hold — a deep link, a share URL,
 *       or the bare slug — because deciding which is which belongs here, where
 *       cards live, rather than in the scanner. Inactive cards do not resolve,
 *       which is what makes switching a card off mean something.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: code, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The owner's userId }
 *       404: { description: 'Unknown or switched-off card, or a block in either direction between scanner and card owner (same answer)' }
 */
router.get('/resolve', resolveCard);

/**
 * @openapi
 * /cards/work-email:
 *   get:
 *     tags: [Cards]
 *     summary: My verified work emails (BE-5)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: "data: [{ email, domain, verifiedAt, expiresAt, expired }]" }
 * /cards/work-email/send:
 *   post:
 *     tags: [Cards]
 *     summary: Send a 6-digit code to a work email (BE-5)
 *     description: >
 *       Free-mail domains are refused (422 FREE_MAIL). When `company` is sent the
 *       address's domain must fit it, else 422 DOMAIN_MISMATCH with
 *       details { domain, suggestedCompany }. A new code replaces the old one.
 *       Limits: 60 s between sends (429 RESEND_TOO_SOON { retryAfterSec }),
 *       10 sends a day per account and 5 per address (429 DAILY_LIMIT), and no
 *       sends during a wrong-code lock (429 TOO_MANY_TRIES { retryAfterSec }).
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, example: 'riya@zerodha.com' }
 *               company: { type: string, nullable: true, example: 'Zerodha' }
 *     responses:
 *       200: { description: "data: { email, resendInSec: 60, expiresInSec: 600 }" }
 *       400: { description: VALIDATION_FAILED }
 *       422: { description: FREE_MAIL or DOMAIN_MISMATCH }
 *       429: { description: RESEND_TOO_SOON, DAILY_LIMIT or TOO_MANY_TRIES }
 *       503: { description: MAIL_UNAVAILABLE }
 * /cards/work-email/verify:
 *   post:
 *     tags: [Cards]
 *     summary: Check the code; optionally put the badge on a card (BE-5)
 *     description: >
 *       Right code → the address is this account's for a year. With `cardId`
 *       (a Company, Professional or Business card) the badge goes on that card.
 *       Re-verifying refreshes the badge on every card that carries it.
 *       If another account holds the address, 409 EMAIL_IN_USE, then
 *       POST /cards/work-email/move within 10 minutes.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, code]
 *             properties:
 *               email: { type: string }
 *               code: { type: string, example: '482913' }
 *               cardId: { type: string }
 *     responses:
 *       200: { description: "data: { email, domain, verifiedAt, expiresAt, expired, card }" }
 *       400: { description: "WRONG_CODE { triesLeft } or VALIDATION_FAILED" }
 *       404: { description: cardId not yours }
 *       409: { description: "EMAIL_IN_USE { canMove, moveWithinSec } or CARD_KIND (General card)" }
 *       410: { description: CODE_EXPIRED (none sent, other address, or past 10 minutes) }
 *       429: { description: "TOO_MANY_TRIES { retryAfterSec } — 5 wrong codes lock for 15 minutes" }
 * /cards/work-email/move:
 *   post:
 *     tags: [Cards]
 *     summary: Move a badge from another account here (BE-5)
 *     description: >
 *       Only after a verify answered EMAIL_IN_USE, within 10 minutes. The other
 *       account's cards lose the badge and it gets a card_badge_moved notification.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string }
 *               cardId: { type: string }
 *     responses:
 *       200: { description: Same as verify }
 *       409: { description: CODE_REQUIRED or CARD_KIND }
 */
/**
 * @openapi
 * /cards/saved:
 *   get:
 *     tags: [Cards]
 *     summary: Received / saved cards — newest first (BE-8)
 *     description: >
 *       Each item carries the card as I may see it now (stranger or connection
 *       rows), or with unavailable true the last version I saw (owner archived,
 *       deleted, or a block). changes / hasUpdate say what moved since I last
 *       looked ("what changed"). q searches name, role, card title, activity,
 *       company, city, note, where we met and detail rows.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer } }
 *       - { in: query, name: limit, schema: { type: integer } }
 *     responses:
 *       200: { description: "data: [{ id, slug, team, via, where, note, savedAt, seenAt, unavailable, card, changes: [{ label, was, now, same }], hasUpdate, changedAt }], meta: { total, saved, limitSaved }" }
 *   post:
 *     tags: [Cards]
 *     summary: Save a card someone shared (BE-8)
 *     description: Already saved → 200 with alreadySaved true. Team cards can be saved too.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               slug: { type: string, description: Slug or the whole scanned code / link }
 *               code: { type: string }
 *               via: { type: string, enum: [qr, link, hotspot, nearby, chat] }
 *               where: { type: string, example: Aryan Stadium }
 *               note: { type: string }
 *     responses:
 *       201: { description: The saved card }
 *       200: { description: Already saved }
 *       404: { description: Card not available }
 *       409: { description: OWN_CARD or SAVED_LIMIT (500) }
 * /cards/saved/{id}:
 *   get:
 *     tags: [Cards]
 *     summary: One saved card (BE-8)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The saved card }
 *       404: { description: Not mine / not found }
 *   patch:
 *     tags: [Cards]
 *     summary: Note / where we met (BE-8)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { note: { type: string }, where: { type: string } } }
 *     responses:
 *       200: { description: The saved card }
 *   delete:
 *     tags: [Cards]
 *     summary: Remove from Received (BE-8) — the owner is not told
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       204: { description: Removed }
 * /cards/saved/{id}/seen:
 *   post:
 *     tags: [Cards]
 *     summary: I have seen what changed — clears hasUpdate (BE-8)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The saved card, hasUpdate false }
 */
router.get('/saved', listSavedCards);
router.post('/saved', validate(saveCardSchema), saveCard);
router.get('/saved/:id', getSavedCard);
router.patch('/saved/:id', validate(updateSavedCardSchema), updateSavedCard);
router.delete('/saved/:id', removeSavedCard);
router.post('/saved/:id/seen', markSavedCardSeen);

/**
 * @openapi
 * /cards/team-invites:
 *   get:
 *     tags: [Cards]
 *     summary: Team invites waiting for me (BE-7)
 *     description: Matched by account or by my verified phone; only unexpired invites from live businesses.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: "data: [{ id, name, role, invitedAt, inviteExpiresAt, owner, preview (team card) }]" }
 * /cards/team-invites/{memberId}/accept:
 *   post:
 *     tags: [Cards]
 *     summary: Accept — the team card is issued (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The team card; owner gets card_team_joined }
 *       404: { description: Not my invite }
 *       409: { description: NOT_INVITED or ALREADY_ON_TEAM }
 *       410: { description: INVITE_EXPIRED (24 hours passed, or the business card is gone) }
 * /cards/team-invites/{memberId}/decline:
 *   post:
 *     tags: [Cards]
 *     summary: Decline — the owner is told, no reason shared (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { id, status: declined }" }
 * /cards/team-cards:
 *   get:
 *     tags: [Cards]
 *     summary: My team cards — separate from my own cards, not in the 5-card allowance (BE-7)
 *     description: >
 *       Each is the Business card as strangers see it (name, logo, theme, public
 *       rows, Verified business) with my name and role, plus team { memberId,
 *       businessCardId, business, joinedAt } and live (false while the business card is off).
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: "data: [team card]" }
 * /cards/team-cards/{memberId}/leave:
 *   post:
 *     tags: [Cards]
 *     summary: Leave the team (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { id, status: left }; owner gets card_team_left" }
 * /cards/team-join/{token}:
 *   get:
 *     tags: [Cards]
 *     summary: What a scanned invite QR is for (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { business, logoUrl, verified, expiresAt, owner }" }
 *       404: { description: INVITE_NOT_FOUND }
 *       410: { description: INVITE_EXPIRED }
 *   post:
 *     tags: [Cards]
 *     summary: Join by the invite QR — joined straight away as Team member (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The team card }
 *       409: { description: ALREADY_ON_TEAM, CANNOT_INVITE_SELF, BUSINESS_NOT_VERIFIED or TEAM_FULL }
 *       410: { description: INVITE_EXPIRED }
 */
router.get('/team-invites', listMyInvites);
router.post('/team-invites/:memberId/accept', acceptInvite);
router.post('/team-invites/:memberId/decline', declineInvite);
router.get('/team-cards', listMyTeamCards);
router.post('/team-cards/:memberId/leave', leaveTeam);
router.get('/team-join/:token', previewTeamJoin);
router.post('/team-join/:token', joinByQr);

/**
 * @openapi
 * /cards/companies/{domain}:
 *   get:
 *     tags: [Cards]
 *     summary: Company page - people with a verified work email at a domain (BE-13)
 *     description: >
 *       Live Company / Professional cards with an in-date Work email badge at the
 *       domain, reach everyone, listOnCompanyPage not off; one row a person;
 *       blocks hide both ways. Live at 3 people - before that only the people on
 *       it see who is there (others get the count, people []). The email itself
 *       is never shown.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: domain, required: true, schema: { type: string, example: zerodha.com } }
 *     responses:
 *       200: { description: "data: { domain, name, industry, city, count, threshold: 3, live, mine, people: [{ userId, you, slug, name, username, avatarUrl, photoUrl, jobTitle, department, city, experience, badge: { domain, verifiedAt, expiresAt } }] }" }
 *       400: { description: Not a domain }
 */
router.get('/companies/:domain', getCompanyPage);

router.get('/work-email', listMyWorkEmails);
router.post('/work-email/send', validate(sendWorkEmailSchema), sendCode);
router.post('/work-email/verify', validate(verifyWorkEmailSchema), verifyCode);
router.post('/work-email/move', validate(moveWorkEmailSchema), moveBadgeHere);

/**
 * @openapi
 * /cards/{id}:
 *   get:
 *     tags: [Cards]
 *     summary: One of my cards
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The card }
 *       404: { description: Not yours, or not there }
 *   patch:
 *     tags: [Cards]
 *     summary: Edit a card
 *     description: >
 *       `fields` is replaced wholesale rather than merged — the editor sends the
 *       list it is showing, and a merge would make deleting a row impossible
 *       because the absent row would read as "unchanged".
 *
 *
 *       `isActive: false` retires a card: links already handed out stop resolving
 *       and the contents are kept. That is a different intention from
 *       `DELETE /cards/{id}`, and both exist because "I have left that job" and "I
 *       typed this by mistake" want different outcomes. `isActive: true` restores.
 *
 *
 *       `theme`, `general` and `work` are merged key by key (send only what
 *       changed; send null to clear the whole block). `status: "published"`
 *       publishes a draft; a published card cannot go back to draft (409
 *       CARD_ALREADY_PUBLISHED). `isPrimary: true` on a draft or archived card is
 *       409 CARD_NOT_LIVE. Archiving the primary card hands primary to the newest
 *       live card. One primary per user is enforced by a unique index. Publishing a draft or restoring (`isActive: true`) takes a
 *       slot: 409 CARD_LIMIT when all 5 are in use.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The saved card (owner view) }
 *       400: { description: VALIDATION_FAILED or CARD_INCOMPLETE }
 *       409: { description: CARD_ALREADY_PUBLISHED, CARD_NOT_LIVE, CARD_LIMIT or CARD_PRIMARY_BUSY }
 *   delete:
 *     tags: [Cards]
 *     summary: Delete a card for good
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       204: { description: Gone }
 */
router.get('/:id', getMyCard);
router.patch('/:id', validate(updateCardSchema), updateCard);
router.delete('/:id', deleteCard);

/**
 * @openapi
 * /cards/{id}/photo:
 *   post:
 *     tags: [Cards]
 *     summary: Set the card's photo
 *     description: >
 *       Deliberately not the profile avatar — Edit Profile says as much: "This is
 *       your main photo. Card photos are set in DID Studio." A professional card
 *       and a social one may reasonably want different pictures, and forcing both
 *       to the avatar would make the studio pointless.
 *
 *
 *       multipart, field `file`. JPG/PNG/WebP.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: The card, with photoUrl }
 */
router.post('/:id/photo', uploadImage, handleUploadErrors, requireFile, uploadCardPhoto);

/**
 * @openapi
 * /cards/{id}/photos:
 *   post:
 *     tags: [Cards]
 *     summary: Add a photo to a business card gallery
 *     description: multipart, field `file`. JPG/PNG/WebP. Business cards only, up to 6 (409 GALLERY_FULL).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: "The card, with photos: [url]" }
 * /cards/{id}/photos/{index}:
 *   delete:
 *     tags: [Cards]
 *     summary: Remove one gallery photo (0-based index in photos)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: index, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: The card }
 */
router.post('/:id/photos', uploadImage, handleUploadErrors, requireFile, addGalleryPhoto);
router.delete('/:id/photos/:index', removeGalleryPhoto);

/**
 * @openapi
 * /cards/{id}/share:
 *   get:
 *     tags: [Cards]
 *     summary: Link and QR payload for one card
 *     description: >
 *       The slug in the link is **random**, not derived from the title.
 *       `aayushi-work` would be guessable, and a card link is handed to strangers —
 *       enumerable URLs would turn "share my card" into "publish my contact
 *       details to anybody who counts upwards".
 *
 *
 *       Stamps `lastSharedAt`. Sharing is something the owner did and opening is
 *       something a recipient did; recording them as one event would make the
 *       studio's "last shared" meaningless.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: url, deepLink and qrPayload }
 *       409: { description: The card is switched off }
 */
router.get('/:id/share', getCardShare);

/**
 * @openapi
 * /cards/{id}/stats:
 *   get:
 *     tags: [Cards]
 *     summary: Card activity - views, QR scans, saves, connects (BE-11)
 *     description: >
 *       Owner only, numbers only (never who). A view is a person a day; a scan is
 *       a camera scan (QR or hotspot check-in) a person a day; connects are people
 *       who became connections after first seeing this card. Counted from
 *       3 Dec 2026. Days are India days.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: days, schema: { type: integer, enum: [7, 30], default: 7 } }
 *     responses:
 *       200: { description: "data: { cardId, days, totals: { views, scans, saves, connects, people }, period: { from, to, views, scans, saves, connects }, daily: [{ day, views, scans }], sources: [{ via, label, detail, views }] }" }
 *       404: { description: Not my card }
 */
router.get('/:id/stats', getCardStats);

/**
 * @openapi
 * /cards/{id}/badge:
 *   post:
 *     tags: [Cards]
 *     summary: Put a verified work email's badge on this card (BE-5)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [email], properties: { email: { type: string } } }
 *     responses:
 *       200: { description: The card (owner view) with badge }
 *       409: { description: EMAIL_NOT_VERIFIED (not yours, or expired) or CARD_KIND }
 *   delete:
 *     tags: [Cards]
 *     summary: Drop the badge — the card shows Self-declared (BE-5)
 *     description: The address stays verified and can be put back without a new code.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The card (owner view), badge null }
 */
router.post('/:id/badge', validate(attachBadgeSchema), attachBadge);
router.delete('/:id/badge', dropBadge);

/**
 * @openapi
 * /cards/{id}/business-verification:
 *   get:
 *     tags: [Cards]
 *     summary: Business check state for a Business card (BE-6)
 *     description: >
 *       status none | pending | approved | needs_changes | closed, plus verified
 *       (approved name still the card's work.company and not past expiresAt),
 *       the details sent, the reviewer's note when needs_changes, and the reminder toggle.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { status, verified, businessName, phone, link, note, reason, submittedAt, approvedName, checkedAt, expiresAt, recheckReminder }" }
 *       409: { description: CARD_KIND (not a Business card) }
 *   post:
 *     tags: [Cards]
 *     summary: Send the business for review — first check, send again, edit, yearly re-check (BE-6)
 *     description: >
 *       "Show us the business online": name, phone, one public page showing both.
 *       No documents. A person checks it. The name becomes the card's
 *       work.company. A request already waiting is replaced. A current badge
 *       keeps showing during a re-check until it expires.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [businessName, phone, link]
 *             properties:
 *               businessName: { type: string, example: 'Bloom Salon' }
 *               phone: { type: string, example: '+91 98200 12345' }
 *               link: { type: string, example: 'instagram.com/bloomsalon' }
 *     responses:
 *       201: { description: State, status pending }
 *       400: { description: VALIDATION_FAILED }
 *       409: { description: CARD_KIND or CARD_NOT_LIVE (archived) }
 *   patch:
 *     tags: [Cards]
 *     summary: Remind me 30 days before the yearly re-check (BE-6)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [recheckReminder], properties: { recheckReminder: { type: boolean } } }
 *     responses:
 *       200: { description: State }
 *       409: { description: NO_BUSINESS_CHECK }
 * /cards/{id}/business/close:
 *   post:
 *     tags: [Cards]
 *     summary: The business has closed (BE-6)
 *     description: Badge removed, any review dropped; the card stays live as Self-declared. Cannot be undone (verify again from scratch).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The card (owner view) }
 *       409: { description: CARD_KIND }
 */
router.get('/:id/business-verification', getBusinessCheck);
router.post('/:id/business-verification', validate(businessCheckSchema), submitBusinessCheck);
router.patch('/:id/business-verification', validate(businessCheckUpdateSchema), updateBusinessCheck);
router.post('/:id/business/close', closeBusiness);

/**
 * @openapi
 * /cards/{id}/team:
 *   get:
 *     tags: [Cards]
 *     summary: Your team — joined, invited, expired invites (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: [{ id, name, role, phone, via, status joined|invited|expired, invitedAt, inviteExpiresAt, joinedAt, memberUserId }], meta: { joined, invited, expired, verified }" }
 *       409: { description: CARD_KIND }
 * /cards/{id}/team/invites:
 *   post:
 *     tags: [Cards]
 *     summary: Invite by phone — 24 hours to accept (BE-7)
 *     description: >
 *       Only a live, verified Business card. The invite reaches whoever holds
 *       that verified phone on Chum (push + GET /cards/team-invites), now or
 *       after they sign up with it — reachedOnChum says which. Role defaults to "Team member".
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phone, name]
 *             properties:
 *               phone: { type: string, example: '+91 98220 41567' }
 *               name: { type: string, example: 'Riya' }
 *               role: { type: string, example: 'Senior stylist' }
 *     responses:
 *       201: { description: The member row + reachedOnChum }
 *       400: { description: INVALID_PHONE or VALIDATION_FAILED }
 *       409: { description: BUSINESS_NOT_VERIFIED, ALREADY_ON_TEAM, CANNOT_INVITE_SELF, TEAM_FULL (100) or CARD_KIND }
 * /cards/{id}/team/invites/{memberId}/resend:
 *   post:
 *     tags: [Cards]
 *     summary: Send the invite again — another 24 hours (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The member row }
 *       409: { description: NOT_INVITED or BUSINESS_NOT_VERIFIED }
 *       429: { description: "RESEND_TOO_SOON { retryAfterSec } (60 s)" }
 * /cards/{id}/team/{memberId}:
 *   patch:
 *     tags: [Cards]
 *     summary: Change a member's role (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [role], properties: { role: { type: string } } }
 *     responses:
 *       200: { description: The member row }
 *       409: { description: NOT_ON_TEAM }
 *   delete:
 *     tags: [Cards]
 *     summary: Cancel an invite, or remove a member (BE-7)
 *     description: A removed member's team card stops showing the business at once and they get card_team_removed.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "The row, status cancelled or removed" }
 *       409: { description: NOT_ON_TEAM }
 * /cards/{id}/team/invite-qr:
 *   post:
 *     tags: [Cards]
 *     summary: The business's invite QR — one code, 24 hours (BE-7)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { token, qrPayload: chum://team/join/<token>, issuedAt, expiresAt, business }" }
 *       409: { description: BUSINESS_NOT_VERIFIED }
 */
router.get('/:id/team', listTeam);
router.post('/:id/team/invites', validate(teamInviteSchema), inviteMember);
router.post('/:id/team/invites/:memberId/resend', resendInvite);
router.post('/:id/team/invite-qr', getInviteQr);
router.patch('/:id/team/:memberId', validate(teamMemberUpdateSchema), updateMember);
router.delete('/:id/team/:memberId', removeMember);

/**
 * @openapi
 * /cards/{id}/team/{memberId}/stats:
 *   get:
 *     tags: [Cards]
 *     summary: One team member's card activity, for the Business card owner (BE-7, BE-11)
 *     description: >
 *       Same shape as /cards/{id}/stats, counted on the team card's own slug. Saves = saved
 *       copies of that team card; connects = people who connected with the member after
 *       seeing it. A member who has not joined yet gets zeros.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: memberId, required: true, schema: { type: string } }
 *       - { in: query, name: days, schema: { type: integer, enum: [7, 30], default: 7 } }
 *     responses:
 *       200: { description: "data: { cardId, memberId, days, totals: { views, scans, saves, connects, people }, period: { from, to, views, scans, saves, connects }, daily, sources }" }
 *       404: { description: Not my card, or not on this card's team }
 *       409: { description: CARD_KIND (not a Business card) }
 */
router.get('/:id/team/:memberId/stats', getTeamMemberStats);

/**
 * @openapi
 * /cards/slug/{slug}:
 *   get:
 *     tags: [Cards]
 *     summary: Open a shared card
 *     description: >
 *       What the recipient of a card link or QR sees. Only **active** cards
 *       resolve, which is what makes switching a card off do something to links
 *       already in circulation.
 *
 *
 *       Fields marked private are withheld: those are for cards handed over in
 *       person, not for anyone holding the URL.
 *
 *
 *       **Phone and email are for connections**, always (a fixed rule since
 *       13 Oct 2026; it used to be two Privacy & safety toggles). A viewer who is not the
 *       owner and not connected gets those rows **omitted**, and `gated` names
 *       the kinds held back (`["phone"]`, `["phone","email"]`) so the client can
 *       say "Connect to see phone number". `gated` is `[]` when nothing was
 *       withheld, and only ever lists kinds this card actually has.
 *
 *
 *       A block in either direction between viewer and owner, or a deleted
 *       owner, is a 404 identical to an unknown slug.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *       - { in: query, name: via, schema: { type: string, enum: [qr, link, nearby, hotspot, saved, chat] }, description: "How it was opened - shapes the owner's card_scanned notice (BE-10); default link" }
 *     responses:
 *       200:
 *         description: The card and its owner's name
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PublicCardResponse'
 *       404:
 *         description: Unknown or switched-off card, a blocked pair, or a deleted owner
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/slug/:slug', getPublicCard);

/**
 * @openapi
 * /cards/slug/{slug}/report:
 *   post:
 *     tags: [Cards]
 *     summary: Report this card (BE-9)
 *     description: >
 *       Only a card you can open. One report per person per card; again answers
 *       200 with alreadyReported true. The owner is never told who reported.
 *       Reasons, in the app's order - impersonation (Pretending to be someone),
 *       spam (Spam or scam), offensive (Offensive content), other (Something else).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, enum: [impersonation, spam, offensive, other] }
 *               note: { type: string, maxLength: 500 }
 *     responses:
 *       201: { description: "data: { id, status: open, alreadyReported: false }" }
 *       200: { description: Already reported }
 *       404: { description: Card not available }
 *       409: { description: OWN_CARD }
 */
router.post('/slug/:slug/report', validate(cardReportSchema), reportCard);

export default router;
