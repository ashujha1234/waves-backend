import { Router } from 'express';

import {
  checkInAttendee,
  exportAttendees,
  getMyEntryPass,
  listAttendees,
  messageAttendees,
  promoteFromWaitlist,
  scanCheckIn,
  undoCheckIn,
  updatePayment,
} from '../controllers/attendance.controller.js';
import {
  countHostedForUser,
  createDraft,
  duplicateHotspot,
  getCreateForm,
  getHotspotBySlug,
  getPostingStatus,
  listWaitlisted,
  publishHotspot,
  recordView,
  removeHotspot,
  updateJoinPolicy,
} from '../controllers/hotspot.controller.js';
import { getInsights, settlePayout } from '../controllers/insights.controller.js';
import {
  getRecap,
  hideHotspot,
  listHidden,
  unhideAll,
  unhideHotspot,
} from '../controllers/hiddenHotspots.controller.js';
import {
  acceptInvite,
  declineInvite,
  getInviteQr,
  listInviteCandidates,
  listMyInvites,
  sendInvites,
} from '../controllers/invite.controller.js';
import {
  approveAllRequests,
  approveRequest,
  createJoinRequest,
  declineRequest,
  getMyRequestStatus,
  unapproveRequest,
  listHostRequests,
  listMyOutgoingRequests,
  listRequestsForHotspot,
  withdrawJoinRequest,
} from '../controllers/joinRequest.controller.js';
import {
  getHostSubscription,
  subscribeToHost,
  unsubscribeFromHost,
} from '../controllers/hostSubscription.controller.js';
import { createReview, deleteMyReview, listReviews } from '../controllers/review.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { strictRateLimit } from '../middlewares/rateLimit.js';
import { handleUploadErrors, uploadCover } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  checkInSchema,
  createDraftSchema,
  decideRequestsSchema,
  inviteSchema,
  joinPolicySchema,
  joinRequestSchema,
  paymentSchema,
  reviewSchema,
  scanCheckInSchema,
} from '../validators/hotspot.validator.js';

/**
 * Everything a host does to a hotspot they already made, plus the two things a
 * would-be attendee does that are not a plain join.
 *
 * Its own router, mounted at `/hotspots` **before** hotspot.routes.js. Express
 * matches in registration order, and `/hotspots/:id` in that file would happily
 * swallow `/hotspots/me/requests` and `/hotspots/by-slug/football-24aug`. Putting
 * the collection-level paths in a router that runs first makes the ordering
 * explicit instead of depending on where in a 400-line file a route happens to
 * sit.
 */
const router = Router();

router.use(authenticate);

// --- collection level (must precede /:id in hotspot.routes.js) -------------

/**
 * @openapi
 * /hotspots/drafts:
 *   post:
 *     tags: [Hotspots]
 *     summary: Park a half-filled create form
 *     description: >
 *       The draft card on the Hotspots tab — "Sunday run club · Missing: date,
 *       cover photo, max spots".
 *
 *
 *       Only `name` is required. Everything else may arrive later through
 *       `PATCH /hotspots/{id}`, and the response carries `missingForPublish` so
 *       the card can print exactly what is still outstanding. The date rules
 *       (future, ends after starts) are **not** applied here — a date typed wrong
 *       should be saveable and fixable, not rejected on the way into a draft.
 *       They are enforced by `POST /hotspots/{id}/publish`.
 *
 *
 *       The schedule is the same three form controls as on create — `date`,
 *       `startTime`, `endTime`, plus an optional `timezone`. All three or none:
 *       a start time with no date has nothing to attach to, and a draft holding
 *       half a schedule is a draft `missingForPublish` cannot describe.
 *
 *
 *       Accepts `multipart/form-data` with a `file` field as well as JSON, on the
 *       same terms as POST /hotspots — so parking a half-filled form does not
 *       lose the cover the host has already picked.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/DraftHotspotRequest'
 *         multipart/form-data:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/DraftHotspotRequest'
 *               - type: object
 *                 properties:
 *                   file:
 *                     type: string
 *                     format: binary
 *                     description: Cover photo. JPG, PNG, WebP or PDF, max 10MB.
 *                   location:
 *                     type: string
 *                     description: 'JSON string, e.g. {"name":"Aryan stadium","lat":19.076,"lng":72.8777}'
 *                   pricing:
 *                     type: string
 *                     description: 'JSON string, e.g. {"mode":"paid","totalCost":2000}'
 *     responses:
 *       201:
 *         description: >
 *           Draft created. `missingForPublish` lists what the draft card should
 *           print as still outstanding.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotEnvelope'
 *       400:
 *         description: Validation failed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
// Multipart or JSON, same as POST /hotspots — a draft can carry its cover from
// the start, so parking a half-filled form does not lose the photo already picked.
router.post('/drafts', uploadCover, handleUploadErrors, validate(createDraftSchema), createDraft);

/**
 * @openapi
 * /hotspots/me/requests:
 *   get:
 *     tags: [Join requests]
 *     summary: Join requests waiting on me, across every hotspot I host
 *     description: >
 *       The Join requests screen, and the banner above the Hotspots tab —
 *       "3 join requests waiting across 2 hotspots".
 *
 *
 *       `meta.byHotspot` is the per-hotspot filter chip row ("Football 2",
 *       "Rooftop 1") and always counts **pending**, whatever `status` the list is
 *       filtered to — a chip that changed its number when you switched to the
 *       declined tab would be lying.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, declined, expired, all], default: pending } }
 *       - { in: query, name: hotspotId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200: { description: Requests with per-hotspot chip counts }
 */
router.get('/me/requests', listHostRequests);

/**
 * @openapi
 * /hotspots/me/requests/outgoing:
 *   get:
 *     tags: [Join requests]
 *     summary: Hotspots I have asked to join — my own outbox
 *     description: >
 *       The counterpart to `/hotspots/me/requests`, which is the *host's* inbox.
 *       Two endpoints rather than one filter, because the rows have different
 *       shapes: a host's row is about a person, an attendee's is about a hotspot.
 *
 *
 *       **`declined` and `expired` are why this exists.** Both were live states
 *       somebody could be sitting in with no screen anywhere that would tell them
 *       so — a request the host said no to, and a hold that ran out overnight.
 *       Neither appeared on any list the person could open.
 *
 *
 *       Every row carries `status` **and** `effectiveStatus`. The first is what the
 *       host decided; the second folds in what happened to the seat afterwards. A
 *       hold that lapsed leaves `status: approved` forever — that is what the host
 *       decided, and the clock is what ran out — so `effectiveStatus: expired` is
 *       the one to render.
 *
 *
 *       `status=active` means "still waiting on a host, or holding a seat I have
 *       not paid for", and deliberately excludes hotspots whose hold already
 *       lapsed: without that, every expired seat would sit in the Active tab
 *       forever offering a Pay button for a place that had gone.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, pending, approved, declined, withdrawn, expired, all]
 *           default: active
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: My requests, newest first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MyRequestList'
 */
router.get('/me/requests/outgoing', listMyOutgoingRequests);

/**
 * @openapi
 * /hotspots/me/requests/approve-all:
 *   post:
 *     tags: [Join requests]
 *     summary: Approve all
 *     description: >
 *       Approves pending requests oldest first. Send `hotspotId` to limit it to
 *       one hotspot, or `requestIds` to approve a chosen set; with neither, it
 *       covers every hotspot you host.
 *
 *
 *       Approvals are applied **sequentially** because each one claims a spot.
 *       Once the spots run out, the rest are still approved but go on the
 *       **waitlist** (`data.waitlisted`) — Approve all on 12 requests for 4 spots
 *       seats 4 and queues 8, and each queued person gets the next seat that comes
 *       back with the usual 6-hour hold. `data.skipped` is now only what could not
 *       be acted on at all (the hotspot started, closed or was cancelled, or they
 *       were already on it).
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               hotspotId: { type: string, description: Limit to one hotspot. Omit for every hotspot you host. }
 *               requestIds: { type: array, items: { type: string }, description: Approve a chosen set. }
 *           example:
 *             hotspotId: 68b0c1aa11bb22cc33dd44ee
 *     responses:
 *       200: { description: What was approved and what did not fit }
 *       404: { description: Nothing pending }
 */
router.post('/me/requests/approve-all', validate(decideRequestsSchema), approveAllRequests);

/**
 * @openapi
 * /hotspots/me/invites:
 *   get:
 *     tags: [Invites]
 *     summary: Hotspot invites I have been sent
 *     description: >
 *       Open invites only — accepted and declined ones drop out. Each carries
 *       `bypassesApproval`, which is true when the hotspot is approval-mode:
 *       accepting still takes you straight in, so the button reads **Accept**,
 *       never "Request to Join".
 *
 *
 *       `hotspot.pricing` is included so the card can show what accepting will
 *       cost before it is tapped.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Open invites
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InviteList'
 */
router.get('/me/invites', listMyInvites);

/**
 * @openapi
 * /hotspots/invites/{inviteId}/accept:
 *   post:
 *     tags: [Invites]
 *     summary: Accept an invite and join
 *     description: >
 *       **Skips approval.** On an approval-mode hotspot everybody else asks the
 *       host and waits; an invitee does not, because the host already picked them
 *       by name. No join request is created — the invite is the approval.
 *
 *
 *       If the invitee had already asked the ordinary way, that pending request
 *       is settled as approved in the same call, so it does not sit in the host's
 *       queue for somebody who is already in.
 *
 *
 *       On a paid hotspot this seats them owing money: `data.payment.status` is
 *       `pending` with the amount. Accepting is not paying.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: inviteId, required: true, schema: { type: string } }
 *     responses:
 *       201:
 *         description: Joined
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InviteAccepted'
 *       404:
 *         description: No such invite for this account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: >
 *           Already declined, hotspot cancelled or started, entries closed, or
 *           full — the host invited more people than the hotspot holds.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/invites/:inviteId/accept', acceptInvite);

/**
 * @openapi
 * /hotspots/invites/{inviteId}/decline:
 *   post:
 *     tags: [Invites]
 *     summary: Decline an invite
 *     description: >
 *       Terminal. The row stays so the picker stops offering the same person and
 *       the host can see they were asked. Already accepted? Leave the hotspot
 *       instead.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: inviteId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Declined
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MessageResponse'
 *       404:
 *         description: No such invite for this account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Already accepted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/invites/:inviteId/decline', declineInvite);

/**
 * @openapi
 * /hotspots/user/{userId}/count:
 *   get:
 *     tags: [Hotspots]
 *     summary: How many hotspots this person hosts
 *     description: >
 *       The "8 Hotspots" figure in the profile stats bar, and what user-service
 *       reads to assemble `GET /users/{userId}/stats`.
 *
 *
 *       Counts hosted, not attended — the Hotspots tab beneath that number lists
 *       the ones they run: `published` (live, upcoming, past) and `completed`.
 *       Drafts, cancellations and host-deleted hotspots are excluded. **Hidden**
 *       hotspots count only when the caller is that user (own profile); for
 *       anybody else they are excluded, since hiding takes a hotspot off the
 *       public profile.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     userId: { type: string }
 *                     count: { type: integer, example: 8 }
 */
router.get('/user/:userId/count', countHostedForUser);

/**
 * @openapi
 * /hotspots/me/waitlisted:
 *   get:
 *     tags: [Participation]
 *     summary: Hotspots I am queued for but not in
 *     description: >
 *       Its own list rather than a flag on `/hotspots/me/joined`, because the two
 *       answer different questions — "where am I going" and "what am I still
 *       hoping for". Each row carries `waitlistPosition`.
 *
 *
 *       `/hotspots/me/joined` now filters to people who actually hold a spot. A
 *       waitlist place is not a plan, and listing it as joined would tell somebody
 *       they are going to something they are not.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Paginated hotspots with queue positions }
 */
router.get('/me/waitlisted', listWaitlisted);

/**
 * @openapi
 * /hotspots/me/posting-status:
 *   get:
 *     tags: [Hotspots]
 *     summary: Can I publish a hotspot right now? — the cancel limit
 *     description: >
 *       The host's standing on the cancel limit: `CANCEL_LIMIT_COUNT` (3)
 *       cancellations that affected somebody, within `CANCEL_LIMIT_WINDOW_DAYS`
 *       (30), block publishing for `CANCEL_BLOCK_DAYS` (14) from the one that
 *       completed the set. Only the host's own cancellations count, and only ones
 *       where at least one person held a seat. Deleting a cancelled hotspot does
 *       not remove it from the count.
 *
 *
 *       While `canPost` is false, `POST /hotspots`, `POST /hotspots/{id}/publish`
 *       and a published `POST /hotspots/{id}/duplicate` answer **403** with
 *       `details.reason: cancel_limit` and `details.blockedUntil`. Drafts stay
 *       open. Call this when the Create Hotspot screen opens.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Posting status
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data: { limit: 3, windowDays: 30, blockDays: 14, canPost: false, blockedUntil: "2026-10-09T10:12:00.000Z", recent: 3 }
 */
router.get('/me/posting-status', getPostingStatus);

/**
 * @openapi
 * /hotspots/me/create-form:
 *   get:
 *     tags: [Hotspots]
 *     summary: Create Hotspot screen on mount — posting status + payout accounts in one call
 *     description: >
 *       `posting` is exactly GET /hotspots/me/posting-status (`canPost` false →
 *       show why before the form is filled). `payout` is exactly GET
 *       /hotspots/me/payout-accounts — the "Where should the money go?" picker,
 *       shown only when Pricing = Paid (list `activated` + `under_review`,
 *       preselect `defaultId`; no accounts → "Add payout account"). Both older
 *       endpoints still work. `payout.paidPublishing { required, canPublishPaid }`:
 *       when `required` is true, list only `activated` accounts in the picker and,
 *       if `canPublishPaid` is false, let the host only "Save as draft" for Paid.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Posting status and payout accounts
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               data:
 *                 posting: { limit: 3, windowDays: 30, blockDays: 14, canPost: true, blockedUntil: null, recent: 1 }
 *                 payout:
 *                   accounts:
 *                     - { id: 66f6b1c2e4a1f20012ab34cd, status: activated, canReceivePayouts: true, isDefault: true, legalName: Asha Rao, settlement: { method: bank, accountLast4: "4321", ifsc: HDFC0001234, bankName: HDFC Bank } }
 *                   defaultId: 66f6b1c2e4a1f20012ab34cd
 *                   count: 1
 *                   max: 3
 *                   canAddMore: true
 *                   payoutDelayHours: 24
 */
router.get('/me/create-form', getCreateForm);

/**
 * @openapi
 * /hotspots/hosts/{hostUserId}/subscription:
 *   get:
 *     tags: [Participation]
 *     summary: Am I following this host's new hotspots?
 *     description: >
 *       The state of the **Notify me for future dates** toggle on the Waitlist
 *       screen. The same value already ships as `waitlist.notifyNewHotspots` on
 *       `GET /hotspots/{id}/requests/me` and `myWaitlist.notifyNewHotspots` on
 *       `GET /hotspots/{id}`; this is for any other screen that carries the toggle.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: hostUserId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Subscription state
 *         content:
 *           application/json:
 *             example: { success: true, data: { hostUserId: "6a93ba0d", subscribed: true } }
 *   put:
 *     tags: [Participation]
 *     summary: Notify me when this host posts a new hotspot
 *     description: >
 *       Toggle **on**. Per host, not per hotspot: from now on every hotspot this
 *       host publishes (create, publish a draft, or a published duplicate) sends a
 *       `hotspot_host_new_hotspot` notification that deep-links to it.
 *       Connections-only hotspots reach only subscribers connected to the host;
 *       private (invite-only) hotspots reach nobody. Idempotent.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: hostUserId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               source: { type: string, example: waitlist, description: Where the toggle was flipped }
 *     responses:
 *       200: { description: "Subscribed — data.subscribed is true" }
 *       400: { description: Your own host id }
 *   delete:
 *     tags: [Participation]
 *     summary: Stop notifying me about this host
 *     description: Toggle **off**. Idempotent — already off is still a 200.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: hostUserId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "Unsubscribed — data.subscribed is false" }
 */
router.get('/hosts/:hostUserId/subscription', getHostSubscription);
router.put('/hosts/:hostUserId/subscription', subscribeToHost);
router.delete('/hosts/:hostUserId/subscription', unsubscribeFromHost);

/**
 * @openapi
 * /hotspots/requests/{requestId}/approve:
 *   post:
 *     tags: [Join requests]
 *     summary: Approve one request
 *     description: >
 *       Claims a spot in one atomic update, so two approvals landing together
 *       cannot both take the last one.
 *
 *
 *       **A full hotspot queues instead of refusing.** The request is approved and
 *       the person goes on the waitlist — `participantStatus: waitlist` with
 *       `waitlistPosition` — and gets a `hotspot_waitlisted` notification. When a
 *       seat comes back (a hold lapses, someone leaves or is refunded, the host
 *       raises the spot count) the front of the queue is promoted automatically:
 *       `reserved` with the same 6-hour hold (clamped to kick-off) on a paid
 *       hotspot, `going` on a free one, plus `hotspot_waitlist_promoted`. 409 now
 *       means only that the hotspot has started, closed or been cancelled, or the
 *       person is already on it.
 *
 *
 *       **On a paid hotspot this holds the seat rather than confirming it.**
 *       `participantStatus` comes back `reserved` with a `holdExpiresAt`; the
 *       seat returns to the pool if nothing is paid by then. A free hotspot
 *       seats them outright as `going`, with no hold.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: requestId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Approved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ApprovalResult'
 *       409:
 *         description: No spots left, or already decided
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/requests/:requestId/approve', approveRequest);

/**
 * @openapi
 * /hotspots/requests/{requestId}/unapprove:
 *   post:
 *     tags: [Join requests]
 *     summary: Withdraw an approval while the seat is only held
 *     description: >
 *       Frees a held seat and puts the request back to `pending`, so the host can
 *       give the spot to somebody else. Back to pending rather than declined
 *       because the host is reversing their own action, not answering the person.
 *
 *
 *       **Refused once they have paid.** At that point removing somebody is a
 *       refund decision with a policy attached, not a one-tap admin action.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: requestId, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Approval withdrawn
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MessageResponse'
 *       409:
 *         description: Not approved, or they have already paid
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/requests/:requestId/unapprove', unapproveRequest);

/**
 * @openapi
 * /hotspots/requests/{requestId}/decline:
 *   post:
 *     tags: [Join requests]
 *     summary: Decline one request
 *     description: >
 *       The row is kept rather than deleted, which is what makes a decline stick —
 *       the same person cannot re-ask. The requester is notified, deliberately:
 *       they are waiting on an answer.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: requestId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Declined }
 */
router.post('/requests/:requestId/decline', declineRequest);

/**
 * @openapi
 * /hotspots/by-slug/{slug}:
 *   get:
 *     tags: [Hotspots]
 *     summary: Open a shared link
 *     description: >
 *       Resolves the readable half of a share link — `chum.app/h/football-24aug`.
 *       Its own route rather than letting `/hotspots/{id}` accept either, because
 *       "looks like an ObjectId" is a weak test and one endpoint guessing which
 *       kind of identifier it was handed is a bug waiting for the first host who
 *       names something accordingly.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: The hotspot }
 *       404: { description: No hotspot behind that link }
 */
router.get('/by-slug/:slug', getHotspotBySlug);

// --- one hotspot: lifecycle -----------------------------------------------

/**
 * @openapi
 * /hotspots/{id}/publish:
 *   post:
 *     tags: [Hotspots]
 *     summary: Publish a draft
 *     description: >
 *       Answers 422 with `details.missingForPublish` when something is still
 *       outstanding — the same list the draft card prints, so the copy the host
 *       reads and the rule that blocks them can never disagree. Claims the
 *       readable share slug on success.
 *
 *
 *       422 `payout_not_active` (`details.payoutAccountId`, `details.status`) when
 *       `REQUIRE_ACTIVE_PAYOUT_FOR_PAID` is on and a paid hotspot's account (picked,
 *       or the default) is not activated — offer "Save as draft". Off in
 *       development; on before launch.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Published }
 *       422: { description: "Still incomplete (`missingForPublish`), or `payout_not_active`" }
 */
router.post('/:id/publish', publishHotspot);

/**
 * @openapi
 * /hotspots/{id}/duplicate:
 *   post:
 *     tags: [Hotspots]
 *     summary: Duplicate, or run it again
 *     description: >
 *       "Duplicate hotspot — reuse these settings" in the manage sheet, and "Run
 *       this hotspot again" at the foot of Insights.
 *
 *
 *       Copies the settings and nothing else — no participants, requests, takings
 *       or funnel. Comes back as a **draft with no date**: the one thing a
 *       duplicate certainly needs is a new date, and handing back something
 *       publishable with last month's is how a past event gets re-run by accident.
 *
 *
 *       A paid duplicate published straight away (date sent): 422 `payout_not_active` (`details.payoutAccountId`, `details.status`) when
 *       `REQUIRE_ACTIVE_PAYOUT_FOR_PAID` is on and a paid hotspot's account (picked,
 *       or the default) is not activated — offer "Save as draft". Off in
 *       development; on before launch.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: >
 *               Everything omitted falls back to the original. Category, activity, tags,
 *               requirements and the cover are never settable here — they are the
 *               "carried over" chips on screen 73. Send date, startTime and endTime
 *               (all three, or none) and the copy is published; omit them and you get a
 *               draft. Optional `timezone` reads them in a zone other than the server
 *               default, exactly as on create.
 *           example:
 *             name: Rooftop music night (copy)
 *             date: '2026-09-20'
 *             startTime: '2:30PM'
 *             endTime: '5:30PM'
 *             maxSpots: 25
 *             visibility: public
 *             arriveMinutesEarly: 10
 *             location:
 *               name: Aryan stadium
 *               addressNote: Pitch 3
 *               city: Mumbai
 *               lat: 19.076
 *               lng: 72.8777
 *               locationType: paid_venue
 *             pricing:
 *               mode: paid
 *               totalCost: 2000
 *     responses:
 *       201: { description: A draft copy }
 */
router.post('/:id/duplicate', duplicateHotspot);

/**
 * @openapi
 * /hotspots/{id}/join-policy:
 *   patch:
 *     tags: [Hotspots]
 *     summary: Close entries
 *     description: >
 *       `closed: true` stops new requests while leaving everyone already in.
 *
 *
 *       **There is no join mode to set.** Every hotspot is approval-only: a
 *       request goes to the host, and the single way past that is an invitation
 *       the host sent. Sending `mode` is **rejected with 400**, not ignored —
 *       silently dropping a field a client believed it had set is how a bug
 *       survives to production.
 *
 *
 *       Closing does not touch what is already waiting. Requests stay pending and
 *       the badge keeps showing, and the host may still approve somebody they had
 *       been thinking about — this stops *new* asks, it is not a decision about
 *       the people who already asked.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [closed]
 *             properties:
 *               closed: { type: boolean }
 *           example:
 *             closed: true
 *     responses:
 *       200:
 *         description: The new policy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     mode: { type: string, example: approval, description: Always approval. }
 *                     closed: { type: boolean }
 *                     pendingRequestCount: { type: integer }
 *       400:
 *         description: '`mode` was sent, or `closed` was missing'
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.patch('/:id/join-policy', validate(joinPolicySchema), updateJoinPolicy);

/**
 * @openapi
 * /hotspots/{id}/permanent:
 *   delete:
 *     tags: [Hotspots]
 *     summary: Delete a draft, or soft-delete a finished hotspot
 *     description: >
 *       The Delete action on a card and in Settings → Hidden hotspots, which is
 *       deliberately not one operation.
 *
 *
 *       A **draft**, or a **cancelled hotspot nobody ever joined, paid for or
 *       asked about**, is deleted outright — nothing happened, there is nothing
 *       to keep (`data.deleted: true`). A **past** one, or a cancelled one with
 *       any history, is **soft-deleted** (`archivedAt`, `data.archived: true`):
 *       it disappears from the host's screens (Hotspots tab, hidden list, profile
 *       count), from discovery and search, and from the detail screen of anyone
 *       who was not on it (404); people who joined or paid still see it in their
 *       own joined history and detail. Payments, refunds, payouts and reviews are
 *       untouched. Repeating it is harmless — a second call on an already
 *       soft-deleted hotspot is 200 again, not 404. A **live or upcoming** one is
 *       refused; cancel it first. The host or an admin may call it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: >
 *           Hard delete → `data: { deleted: true }` (message "Draft discarded" or
 *           "Hotspot deleted"), no `archived` key. Soft delete →
 *           `data: { deleted: false, archived: true }`. Either way, drop the card.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: 'Removed from your list — attendance and reviews are kept' }
 *                 data:
 *                   type: object
 *                   required: [deleted]
 *                   properties:
 *                     deleted: { type: boolean, description: 'true = erased outright; false = soft-deleted' }
 *                     archived: { type: boolean, description: 'Present (true) only on a soft delete' }
 *       400:
 *         description: BAD_REQUEST — "Invalid hotspot id" (not an ObjectId)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: NOT_FOUND — no hotspot with that id
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Still live or upcoming; cancel it instead
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.delete('/:id/permanent', removeHotspot);

/**
 * @openapi
 * /hotspots/{id}/view:
 *   post:
 *     tags: [Insights]
 *     summary: Record a funnel view
 *     description: >
 *       Feeds "842 saw the hotspot · 216 opened details" on Insights. Send
 *       `stage: saw` when the card enters the viewport and `stage: openedDetails`
 *       when the detail screen opens, with the `source` that got them there.
 *
 *
 *       Deduplicated per person server-side, so a re-render loop cannot inflate
 *       the count and a host reading 842 can trust it means 842 people. The host's
 *       own views are never counted. Always 200 — an already-counted view is not
 *       an error, and `data.counted` says which it was.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               stage: { type: string, enum: [saw, openedDetails], default: saw }
 *               source: { type: string, enum: [map, feed, link, invite, direct], default: direct }
 *           example:
 *             stage: openedDetails
 *             source: map
 *     responses:
 *       200: { description: Whether this one was counted }
 */
router.post('/:id/view', recordView);

// --- one hotspot: join requests -------------------------------------------

/**
 * @openapi
 * /hotspots/{id}/requests:
 *   post:
 *     tags: [Join requests]
 *     summary: Ask to join an approval-only hotspot
 *     description: >
 *       Answers 202 — a request is not a join. No spot is held: holding capacity
 *       for unanswered requests would let a handful of speculative asks make a
 *       hotspot look full to everybody else.
 *
 *
 *       `message` is the note on the host's card ("Played 5-a-side for years,
 *       happy to bring a ball") and is optional — a host cannot make it
 *       mandatory.
 *
 *
 *       A **withdrawn** or **expired** request may be re-sent — the same row is
 *       reopened as `pending` with the new note, because one person may only ever
 *       hold one request per hotspot. An expired one is the ordinary way back in
 *       after a payment window closes. A **declined** one may not be re-sent.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               message: { type: string, maxLength: 280 }
 *               source: { type: string, enum: [map, feed, link, invite, direct] }
 *           example:
 *             message: Played 5-a-side for years, happy to bring a ball
 *             source: map
 *     responses:
 *       202: { description: Request sent }
 *       404: { description: Not found, host-deleted, blocked either way, or not visible to you }
 *       409: { description: Open-join hotspot, already on it, or previously declined }
 *   get:
 *     tags: [Join requests]
 *     summary: Requests on one hotspot
 *     description: Host only. Reached from the manage sheet's "Join requests" row.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, declined, expired, all], default: pending } }
 *     responses:
 *       200: { description: Requests }
 *   delete:
 *     tags: [Join requests]
 *     summary: Withdraw my own request
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Withdrawn }
 */
/**
 * @openapi
 * /hotspots/{id}/requests/me:
 *   get:
 *     tags: [Join requests]
 *     summary: Where my own request stands — the Request Status screen
 *     description: >
 *       The whole screen in one call: the two timestamps of the timeline, who
 *       approved it, what is owed, when the hold runs out, and which step is
 *       waiting on the viewer right now.
 *
 *
 *       **Waitlist screen:** `state: waitlisted` carries `waitlist` —
 *       `{ position, peopleAhead, spotsTaken, maxSpots, holdHours,
 *       notifyNewHotspots }` — a timeline row `waitlist` reading `now`, and
 *       `nextAction: { kind: leave_waitlist, endpoint: DELETE /hotspots/{id}/join }`.
 *       Print `position` ("#3"); stored positions keep gaps. The toggle is
 *       `PUT`/`DELETE /hotspots/hosts/{hostUserId}/subscription`.
 *
 *
 *       **Cancelled with a refund:** `nextAction.kind: view_refund` opens the
 *       Refund Status screen (`GET /hotspots/{id}/refund`), and
 *       `cancellation.reason` / `reasonLabel` carry the host's reason chip.
 *
 *
 *       **Any refund (left before the cutoff, removed by the host, cancelled):**
 *       `refundTracking` is `{ kind: view_refund, label: "Track refund", endpoint }`
 *       — the secondary "Track refund" link. After leaving, `nextAction` is
 *       "Request to Join" again, so without this the Refund Status screen had no
 *       way in. Null when there has never been a refund.
 *
 *
 *       Its own endpoint rather than `requestState` off the detail response,
 *       because the two answer different questions. The detail screen needs one
 *       word to put on a button; this is the *account* of what happened.
 *
 *
 *       **Does not require a request to exist.** Somebody who arrived via an
 *       invite, or was promoted off the waitlist, has a seat and no request — and
 *       still needs a screen that tells them where they stand. The participant row
 *       is the primary source and the request is history, which is what lets all
 *       five entry paths land here.
 *
 *
 *       `state` is one of `none`, `pending`, `approved_awaiting_payment`,
 *       `confirmed`, `waitlisted`, `expired`, `declined`, `withdrawn`, `hosting`.
 *       The seat outranks the request when they disagree: an `approved` request
 *       whose hold lapsed reports `expired`, because it is not an approval any
 *       more.
 *
 *
 *       `timeline[]` carries `state: done | now | pending | failed` per row, so the
 *       client does not have to work out which step reads "Now". The payment row is
 *       omitted entirely on a free hotspot rather than shown as satisfied.
 *
 *
 *       `nextAction` gives the primary button as an intent plus the endpoint it
 *       targets — paying, viewing a pass and re-requesting are three different
 *       routes, and a client hard-coding that mapping breaks when one moves.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: My request, its timeline, and what to do next
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RequestStatusEnvelope'
 *       404: { description: Hotspot not found, or connections-only and not visible to you }
 */
router.get('/:id/requests/me', getMyRequestStatus);

/**
 * @openapi
 * /hotspots/{id}/requests:
 *   post:
 *     tags: [Join requests]
 *     summary: Ask to join an approval-only hotspot
 *     description: >
 *       Answers 202 — a request is not a join. No spot is held: holding capacity
 *       for unanswered requests would let a handful of speculative asks make a
 *       hotspot look full to everybody else.
 *
 *
 *       `message` is the note on the host's card ("Played 5-a-side for years,
 *       happy to bring a ball") and is optional — a host cannot make it
 *       mandatory. A withdrawn request may be re-sent; a **declined** one may not.
 *
 *
 *       This is the endpoint behind the "Request to Join" screen, and it is the
 *       *only* way in for an uninvited person: every hotspot is approval-only, so
 *       `POST /hotspots/{id}/join` always refuses. A design still labelling this
 *       button "Join Hotspot" is describing a flow that does not exist.
 *
 *
 *       **Blocks** (user-service): a user blocked by or blocking the host gets
 *       **404** (not 403 — that would reveal the block). Who may ask at all is the
 *       hotspot's own Visibility (public / connections only / private); the
 *       host-wide `joinRequestsFrom` setting was removed on 13 Oct 2026. If
 *       user-service is unreachable the block check **fails open** (logged) — the
 *       host still approves every request by hand.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               message: { type: string, maxLength: 280, example: 'Played 5-a-side for years, happy to bring a ball' }
 *               source: { type: string, enum: [map, feed, link, invite, direct] }
 *     responses:
 *       202:
 *         description: Request sent
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: 'Request sent, waiting for the host' }
 *                 data: { type: object, additionalProperties: true }
 *       404:
 *         description: Not found, host-deleted, blocked either way, or connections-only and not visible to you
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Not published, closed, started, already on it, or previously declined
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   get:
 *     tags: [Join requests]
 *     summary: Requests on one hotspot — screen 66
 *     description: >
 *       **Host only.** Reached from the manage sheet's "Join requests" row, so it is
 *       always one hotspot. The cross-hotspot inbox is `GET /hotspots/me/requests`,
 *       which still backs the banner over the Hotspots tab.
 *
 *
 *       `meta.counts` carries **both** chips — `pending` and `approved` — whichever
 *       tab the list is filtered to, so neither renders a beat late while a second
 *       call fetches its number.
 *
 *
 *       `meta.capacity` gives the "16 of 22 spots filled" line and the `isFull`
 *       that **disables Approve**. In `meta` rather than on every row: this screen is
 *       one hotspot, and the same three numbers repeated down a list are three
 *       chances for a stale row to disagree with its own header.
 *       `meta.hotspot.category` is the "Sports" chip above it.
 *
 *
 *       **Approved rows carry `seat`** — the participant `status`, `payment.status`,
 *       `payment.amount`, and `payment.holdSecondsRemaining` for the "4h left" line.
 *       Money lives on the participant and not on the request, so without it the
 *       Approved tab is sixteen identical rows with no way to tell who still owes.
 *       Absent on pending and declined rows, because there is no seat yet.
 *
 *
 *       **`approved` means approved *and still in*.** When a hold lapses the request
 *       moves to `status: expired` — the sweep runs before this list is counted — so
 *       the row leaves the Approved tab and `counts.approved`, and the person is free
 *       to ask again. `decidedAt` stays: the host did approve, and the clock is what
 *       undid it.
 *
 *
 *       Rows are also scoped to people who currently hold a seat, which catches the
 *       two cases a status cannot: somebody who paid and then **left**, and rows
 *       written before `expired` existed. Take a seat back with
 *       `POST /hotspots/requests/{requestId}/unapprove`, which refuses once they have
 *       paid, because that is a refund rather than an unapproval.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [pending, approved, declined, expired, all], default: pending } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200: { description: Requests, with both chip counts, capacity and per-row seat state }
 *       403: { description: Not the host }
 *   delete:
 *     tags: [Join requests]
 *     summary: Withdraw my own request
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Withdrawn }
 */
router.post('/:id/requests', validate(joinRequestSchema), createJoinRequest);
router.get('/:id/requests', listRequestsForHotspot);
router.delete('/:id/requests', withdrawJoinRequest);

/**
 * @openapi
 * /hotspots/{id}/pass:
 *   get:
 *     tags: [Attendees]
 *     summary: My entry pass — the "You Are In" screen
 *     description: >
 *       The QR, the payment receipt, the
 *       summary card and the directions link, in one call. This screen is opened at
 *       a venue on a bad connection while standing in a queue; two round trips
 *       there is two chances to show a spinner to somebody at the front of it.
 *
 *
 *       **The only endpoint that serves the pass code, and it serves it to one
 *       person.** It is deliberately absent from the detail response, the attendee
 *       list and the share payload — a credential that appears in a response other
 *       people can read is not a credential. The host sees `pass.status` and
 *       `pass.usedAt` on the attendee row and never the code.
 *
 *
 *       **Not the member's Chum card.** A card identifies a person permanently, so
 *       a screenshot of one admitted its owner to every hotspot they had ever been
 *       approved for, indefinitely. This authorises one person at one hotspot and
 *       stops working the moment it is used — `state` becomes `used`, which is the
 *       "It stops working once the host checks you in" line on the design.
 *
 *
 *       Minted on first read rather than when the seat was confirmed: three paths
 *       confirm a seat, and hooking all three meant three places to forget.
 *       Idempotent, and two concurrent opens cannot produce two codes.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The pass, the receipt and the summary card
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/EntryPassEnvelope'
 *       404: { description: You are not on this hotspot }
 *       409:
 *         description: >
 *           Your place is not confirmed, so there is no pass yet. `details.state`
 *           says which of the three reasons it is — `awaiting_payment`, `void` or a
 *           waitlist place — along with `amountDue` and `holdExpiresAt`, because
 *           each has a different next step.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id/pass', getMyEntryPass);

// --- one hotspot: attendees and check-in ----------------------------------

/**
 * @openapi
 * /hotspots/{id}/attendees:
 *   get:
 *     tags: [Attendees]
 *     summary: The attendees screen
 *     description: >
 *       **Host only**, and not as a formality: this list carries who has paid and
 *       who has not. The public avatar list is `GET /hotspots/{id}/participants`,
 *       which shows names and nothing else.
 *
 *
 *       `meta.counts` fills the tab chips and `meta.checkInProgress` the "9 of 16
 *       checked in" bar. Checked-in is a subset of Going rather than a status of
 *       its own — somebody who arrived is still going, so `going` is the whole set
 *       and `checkedIn` plus `notCheckedIn` divide it.
 *
 *
 *       **The third chip is `not_checked_in`, whatever the screen calls it.** The
 *       design labels it "Waitlist"; here that word means something else entirely
 *       — a queue on a full hotspot — so the parameter is named for what it
 *       filters. Do not send `tab=waitlist` for that chip: it answers with the
 *       queue, which on an approval-only hotspot is always empty.
 *
 *
 *       Filter rather than subtract. `notCheckedIn` could be derived from
 *       `going - checkedIn`, but the rows behind it cannot: past one page the
 *       client would be filtering a page instead of the set, and the chip would
 *       disagree with its own list.
 *
 *
 *       Each row carries `pass.status` and `pass.usedAt` so the host can see who
 *       has an entry pass and whether it has been spent. **The code itself is
 *       never here.** A host holding every attendee's pass code could admit people
 *       who never turned up, which is the one thing the pass exists to prevent.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: tab, schema: { type: string, enum: [going, reserved, checked_in, not_checked_in, waitlist, all], default: going } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200: { description: Attendees with tab counts and takings }
 *       403: { description: Not the host }
 */
router.get('/:id/attendees', listAttendees);

/**
 * @openapi
 * /hotspots/{id}/attendees/export:
 *   get:
 *     tags: [Attendees]
 *     summary: Export the attendee list as CSV
 *     description: >
 *       The whole list, not the current page — an export that silently gave you
 *       the first fifty of eighty rows would be worse than no export.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: CSV
 *         content:
 *           text/csv: { schema: { type: string } }
 */
router.get('/:id/attendees/export', exportAttendees);

/**
 * @openapi
 * /hotspots/{id}/attendees/{userId}/check-in:
 *   post:
 *     tags: [Attendees]
 *     summary: Mark someone in
 *     description: >
 *       "Mark manually" on the attendees screen. Idempotent — a second tap keeps
 *       the original timestamp, because when somebody arrived is a fact and the
 *       second tap is not.
 *
 *
 *       Only accepted from 2 hours before `startsAt` until `endsAt`. Outside
 *       that it is a 409 with `check_in_not_open` or `check_in_closed`, and both
 *       edges are in `details`. A repeat tap on someone already checked in still
 *       answers 200, and undo is not limited by the window.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               method: { type: string, enum: [qr, manual], default: manual }
 *           example:
 *             method: manual
 *     responses:
 *       200: { description: Checked in }
 *       409:
 *         description: >
 *           `details.reason` is `check_in_not_open`, `check_in_closed`,
 *           `on_waitlist` (promote them first) or `payment_pending`.
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/CheckInRefused' }
 *   delete:
 *     tags: [Attendees]
 *     summary: Undo a check-in
 *     description: >
 *       Present because the alternative is a host who mis-taps having no way back
 *       and an attendance figure they know is wrong.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Undone }
 */
router.post('/:id/attendees/:userId/check-in', validate(checkInSchema), checkInAttendee);
router.delete('/:id/attendees/:userId/check-in', undoCheckIn);

/**
 * @openapi
 * /hotspots/{id}/attendees/{userId}/payment:
 *   patch:
 *     tags: [Attendees]
 *     summary: Record a payment
 *     description: >
 *       There is no payment rail behind this. It records what the host says
 *       happened, which is the honest shape for an event where people hand over
 *       cash or send a transfer out of band. `amount` may differ from the split
 *       figure, for a part payment or a discount.
 *
 *
 *       The hotspot's `revenue` totals are recomputed from the rows afterwards
 *       rather than incremented, so a refund or a correction cannot leave a
 *       drifted figure with nothing to reconcile against.
 *
 *
 *       **Marking somebody paid confirms their seat.** A `reserved` row becomes
 *       `going`, the hold is cleared, and their entry pass becomes available. This
 *       is one of the three ways a seat is confirmed, and leaving it out meant a
 *       person who had paid, whose host could see they had paid, still had no pass
 *       and still sat under "awaiting payment" until their hold quietly expired.
 *
 *
 *       `payment.method` is set to `manual`, never a rail. The pass prints the
 *       method beside the amount, and labelling a hand-recorded payment "UPI" would
 *       put a claim on somebody's receipt that no provider ever confirmed.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [not_required, pending, paid, refunded] }
 *               amount: { type: number, description: Defaults to the amount already on the row. Send a different figure for a part payment or discount. }
 *               reference: { type: string, maxLength: 120, nullable: true }
 *           example:
 *             status: paid
 *             amount: 200
 *             reference: UPI 4821 / cash at the pitch
 *     responses:
 *       200: { description: The row and the new totals }
 *       409: { description: Free hotspot — nothing to collect }
 */
router.patch('/:id/attendees/:userId/payment', validate(paymentSchema), updatePayment);

/**
 * @openapi
 * /hotspots/{id}/attendees/{userId}/promote:
 *   post:
 *     tags: [Attendees]
 *     summary: Move someone off the waitlist
 *     description: >
 *       The automatic promotion when a participant leaves covers the ordinary
 *       case. This covers the host raising the spot count or deciding to squeeze
 *       one more person in — decisions rather than events, so they need a button.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Promoted }
 *       409: { description: No spots left }
 */
router.post('/:id/attendees/:userId/promote', promoteFromWaitlist);

/**
 * @openapi
 * /hotspots/{id}/check-in/scan:
 *   post:
 *     tags: [Attendees]
 *     summary: Check in by scanning an entry pass, or a member's card
 *     description: >
 *       Send whatever the camera read as `code`. Two credentials are accepted and
 *       the order matters.
 *
 *
 *       **The entry pass first.** It is scoped to this hotspot, it is single-use,
 *       and it is what the attendee is holding up. In practice the camera reads one
 *       thing: the QR URL. Separated and hand-typed shapes still normalise to the same
 *       code, but the pass no longer prints a readable form for anyone to type — that
 *       path is recovery from a log or a support ticket, not a supported flow.
 *
 *
 *       **The member's Chum card as a fallback**, for the person who reinstalled
 *       the app on the way to the venue. The card was originally the only
 *       credential, and that was the bug: a card identifies a person permanently,
 *       so a screenshot of one admitted its owner to every hotspot they had ever
 *       been approved for, indefinitely. It is kept because it is the only thing
 *       that works when the attendee's phone is dead, and it still needs the host
 *       standing there scanning.
 *
 *
 *       A check-in — by scan **or** by the manual button — spends the pass. That is
 *       what stops a manually-admitted attendee walking back out and handing their
 *       still-valid QR to somebody in the queue.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [code]
 *             properties:
 *               code:
 *                 type: string
 *                 description: >
 *                   Whatever the camera read, unparsed. Normally the full QR URL; the
 *                   bare CHM4821RM and separated shapes also resolve. Or a member's Chum
 *                   card code, which is the fallback. Do not split the QR client-side and
 *                   send parts — the server owns what a code means.
 *           example:
 *             code: https://chum.app/h/6ae4879ad912e0a487703a77/pass/CHM4821RM
 *     responses:
 *       200:
 *         description: >
 *           Checked in, or already checked in. `data.reason` is
 *           `checked_in` or `already_checked_in`, `data.changed` says whether this
 *           call is what changed it, `data.matchedBy` is `entry_pass` or
 *           `chum_card`, and `data.checkedInCount` is the new figure for the
 *           "9 of 16 checked in" bar. The body is the one updated attendee row —
 *           patch it in place rather than refetching the list after every scan.
 *       404:
 *         description: >
 *           `details.reason` says which: `unknown_code` (not a pass here and not a
 *           Chum card) or `not_on_hotspot` (a card that resolved to somebody who
 *           never joined).
 *       409:
 *         description: >
 *           Six different refusals, told apart by `details.reason` — switch on
 *           that, never on the message text.
 *
 *
 *           `check_in_not_open` / `check_in_closed` — outside the check-in
 *           window, which runs from 2 hours before `startsAt` until `endsAt`.
 *           `details.opensAt` and `details.closesAt` give both edges, so the
 *           scanner can say "Check-in opens at 4:00 PM".
 *
 *
 *           `pass_already_used` — the pass is spent; `details.usedAt` says when.
 *           Answered specifically rather than as a 404 because "already checked
 *           in" is what the host needs to hear when the same person scans twice,
 *           and because `markCheckedIn` is idempotent: letting a shared screenshot
 *           through to it would look like a successful re-scan.
 *
 *
 *           `wrong_hotspot` — a real pass, for a different hotspot. The other
 *           hotspot is deliberately not named: the host is a stranger to it, and
 *           naming it says where somebody they just met is going tonight.
 *
 *
 *           `payment_pending` — the seat is held but unpaid;
 *           `details.amountDue` is what is owed. Take the money, or mark it paid.
 *
 *
 *           `on_waitlist` — promote them into a spot first.
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/CheckInRefused' }
 *       503:
 *         description: >
 *           `details.reason` is `card_lookup_unavailable`. The code was not a pass
 *           for this hotspot and user-service could not be reached to try it as a
 *           card, so the honest instruction is to check them in by name. Not a 500:
 *           the host is standing in front of a person and needs a next step.
 */
router.post('/:id/check-in/scan', validate(scanCheckInSchema), scanCheckIn);

/**
 * @openapi
 * /hotspots/{id}/attendees/message:
 *   post:
 *     tags: [Attendees]
 *     summary: Message all attendees
 *     description: >
 *       There is no chat service in this system yet, so this sends a notification
 *       to everybody going rather than opening a thread — `data.channel` says so
 *       plainly, so a client does not present it as a message that can be replied
 *       to. It is a smaller thing than the button implies, and the alternative is
 *       a host with no way to tell sixteen people the pitch has moved.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [message]
 *             properties:
 *               message: { type: string, minLength: 2, maxLength: 280 }
 *           example:
 *             message: Bring a light and a dark shirt — we'll split teams on arrival.
 *     responses:
 *       202: { description: Sent }
 */
router.post('/:id/attendees/message', strictRateLimit, messageAttendees);

// --- one hotspot: invites -------------------------------------------------

/**
 * @openapi
 * /hotspots/{id}/invite/candidates:
 *   get:
 *     tags: [Invites]
 *     summary: Who to offer in the invite picker
 *     description: >
 *       `source=nearby` reuses `/users/suggestions`, which already excludes people
 *       you are connected to and already refuses to hand out exact distances —
 *       adding a second nearby-people path would mean a second place to get that
 *       privacy decision wrong. `source=connections` is your accepted connections.
 *
 *
 *       Both exclude anyone already on the hotspot or already invited, and anyone
 *       the host blocked or who blocked the host (user-service blocked-ids; if it
 *       is unreachable the list is not filtered — fails open, logged). The design's
 *       **Groups** tab is `source=groups`: one row per chat group the host is in,
 *       `{ kind: 'group', groupId, title, avatarUrl, memberCount, userIds,
 *       eligibleCount }`. `userIds` already leaves out the host and anyone joined,
 *       invited or blocked, capped at 50, so it can go straight to
 *       `POST /hotspots/{id}/invites`. When chat-service cannot answer,
 *       `meta.unavailableSources` is `['groups']` rather than an empty list the
 *       client cannot explain.
 *
 *
 *       Each row's subtitle is `reason`, strongest first — a person can satisfy
 *       several at once and only one line fits:
 *
 *
 *       - `past_attendee` → **"Joined 3 of your hotspots"**, with the number in
 *       `priorJoins`. The strongest reason there is: somebody who has turned up to
 *       three of your things is a better invite than a stranger who happens to be
 *       nearby, and the host sees it without recognising a name. Counted with one
 *       aggregation over the host's own hotspots, not a query per row.
 *       - `connection` → "New connection" · `shared_interests` → "Plays football"
 *       · `nearby` → the distance band.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: source, schema: { type: string, enum: [nearby, connections, groups], default: nearby } }
 *       - { in: query, name: search, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Candidates, each with a reason and priorJoins. Blocked users (either direction) are excluded.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       userId: { type: string }
 *                       displayName: { type: string, nullable: true }
 *                       username: { type: string, nullable: true }
 *                       avatarUrl: { type: string, nullable: true }
 *                       reason: { type: string, enum: [past_attendee, connection, shared_interests, nearby] }
 *                       priorJoins: { type: integer }
 *                 meta: { type: object, additionalProperties: true }
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id/invite/candidates', listInviteCandidates);

/**
 * @openapi
 * /hotspots/{id}/invites:
 *   post:
 *     tags: [Invites]
 *     summary: Send invites
 *     description: >
 *       An invite is a notification plus a record, not a reservation — it holds no
 *       spot, because four invites for two spots is a legitimate thing to do.
 *       People already invited come back in `data.skipped` rather than being
 *       re-sent, so the confirmation count is the truth. A blocked user (either
 *       direction) is skipped with `reason: unavailable` — deliberately not
 *       "blocked", so the host does not learn somebody blocked them.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userIds]
 *             properties:
 *               userIds: { type: array, minItems: 1, maxItems: 50, items: { type: string } }
 *           example:
 *             userIds:
 *               - 68b0d2aa11bb22cc33dd44ee
 *               - 68b0d2aa11bb22cc33dd44ef
 *     responses:
 *       202: { description: What went out and what was skipped }
 */
router.post('/:id/invites', strictRateLimit, validate(inviteSchema), sendInvites);

/**
 * @openapi
 * /hotspots/{id}/invite/qr:
 *   get:
 *     tags: [Invites]
 *     summary: QR payload for "Show QR"
 *     description: >
 *       The payload, not an image. Rendering on the device is sharper at any size,
 *       works once it is in hand, and keeps this service out of generating and
 *       caching PNGs — the client already has a QR library for the check-in
 *       scanner.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Payload and deep link }
 */
router.get('/:id/invite/qr', getInviteQr);

// --- hidden hotspots and recap (Settings → Hidden hotspots) ----------------
// The /me/hidden paths sit in this router, which runs before hotspot.routes.js,
// so `/:id` there can never swallow them.

/**
 * @openapi
 * /hotspots/me/hidden:
 *   get:
 *     tags: [Hidden hotspots]
 *     summary: Settings → Hidden hotspots
 *     description: >
 *       The host's hidden hotspots, newest hidden first. Hidden hotspots stay in
 *       the host's records — reviews, payouts and insights are untouched — they
 *       are just off the public profile and out of the Hotspots tab
 *       (`/hotspots/me/hosting` reports them as `meta.counts.hidden`). Deleted
 *       ones (`DELETE /hotspots/{id}/permanent`) are not listed. `meta.total` is
 *       the "2 HIDDEN" header. Each card's figures are the insights figures.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: Hidden hotspot cards
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HiddenHotspotList'
 *       401:
 *         description: Not signed in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me/hidden', listHidden);

/**
 * @openapi
 * /hotspots/me/hidden/unhide-all:
 *   post:
 *     tags: [Hidden hotspots]
 *     summary: Unhide all
 *     description: Puts every hidden (not deleted) hotspot back on the profile. Safe to repeat.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: false
 *       description: No body is read.
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       200:
 *         description: How many came back
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UnhideAllResult'
 *       401:
 *         description: Not signed in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/me/hidden/unhide-all', unhideAll);
// Alias: the app's "Unhide all" (≤ 25 Oct 2026) sends DELETE /me/hidden — same
// action as the POST above. Kept for older builds; new code uses the POST.
router.delete('/me/hidden', unhideAll);

/**
 * @openapi
 * /hotspots/{id}/hide:
 *   post:
 *     tags: [Hidden hotspots]
 *     summary: Hide a finished hotspot from my profile
 *     description: >
 *       Host only. Only a **past or cancelled** hotspot can be hidden (409
 *       `HOTSPOT_NOT_FINISHED`). Hidden = off the host's public profile and the
 *       hosted count other people see, out of the Hotspots tab, into the hidden
 *       list. Payments, refunds, payouts, reviews and attendees' history are
 *       untouched. Idempotent — hiding again keeps the first `hiddenAt`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       description: No body is read.
 *       content:
 *         application/json:
 *           schema: { type: object }
 *     responses:
 *       200:
 *         description: Hidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HideResult'
 *       400:
 *         description: BAD_REQUEST — "Invalid hotspot id" (not an ObjectId)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such hotspot, or the host deleted it
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Live, upcoming or a draft — HOTSPOT_NOT_FINISHED (details.phase)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CodedError'
 *   delete:
 *     tags: [Hidden hotspots]
 *     summary: Unhide
 *     description: Host only. Back on the profile and in the Hotspots tab. Idempotent.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Unhidden
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HideResult'
 *       400:
 *         description: BAD_REQUEST — "Invalid hotspot id" (not an ObjectId)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such hotspot, or the host deleted it
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/hide', hideHotspot);
router.delete('/:id/hide', unhideHotspot);

/**
 * @openapi
 * /hotspots/{id}/recap:
 *   get:
 *     tags: [Hidden hotspots]
 *     summary: Recap — the read-only summary of a finished hotspot
 *     description: >
 *       Host only, past or cancelled hotspots only. Attended, joined, rating,
 *       collected and payout status come from the same helper as insights, so
 *       the two screens always agree. `photos` holds up to 6 URLs — today just
 *       the cover, since hotspots have no gallery. `shareUrl` is the hotspot's
 *       share link.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The recap
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotRecap'
 *       400:
 *         description: BAD_REQUEST — "Invalid hotspot id" (not an ObjectId)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Not the host
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such hotspot, or the host deleted it
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Not finished yet — HOTSPOT_NOT_FINISHED
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CodedError'
 */
router.get('/:id/recap', getRecap);

// --- one hotspot: insights and reviews ------------------------------------

/**
 * @openapi
 * /hotspots/{id}/insights:
 *   get:
 *     tags: [Insights]
 *     summary: The whole Insights screen in one call
 *     description: >
 *       Host only — views, conversion and takings are the host's own numbers.
 *
 *
 *       Funnel bars are a percentage of the **top** of the funnel rather than of
 *       the step above, which is what makes them shrink monotonically the way the
 *       design draws them. Source percentages are over the sources' own total, not
 *       over `saw`: the two differ where a view predates source tracking, and a
 *       breakdown quietly summing to 84% would read as a broken chart rather than
 *       as missing data.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Headline, revenue, funnel, sources, rating }
 *       403: { description: Not the host }
 */
router.get('/:id/insights', getInsights);

/**
 * @openapi
 * /hotspots/{id}/payout/settle:
 *   post:
 *     tags: [Insights]
 *     summary: Mark the payout settled
 *     description: >
 *       "₹3,600 collected · payout settled" on a finished card. Host-driven
 *       because there is no payment rail behind it; when one arrives it becomes
 *       the caller of this rather than a replacement for it.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "Settled — or already settled (idempotent: the first settlement is returned, nothing changes)" }
 *       409: { description: "HOTSPOT_IS_FREE, HOTSPOT_NOT_ENDED (before the end time), or REFUNDS_PENDING (details.openRefunds — a refund requested and not yet processed, failed ones included)" }
 */
router.post('/:id/payout/settle', strictRateLimit, settlePayout);

/**
 * @openapi
 * /hotspots/{id}/reviews:
 *   get:
 *     tags: [Insights]
 *     summary: Reviews for a hotspot
 *     description: >
 *       The "Read all" list behind the rating block on Insights, and the data
 *       the Rate & Review form needs: `meta.highlights` is the chip list (key,
 *       label, count), `meta.hostRating` the host's average on this hotspot, and
 *       `meta.myReview` the caller's own review to pre-fill an edit. Anonymous
 *       reviews come back with the author blanked for everyone but the author
 *       (`mine: true`).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Reviews, with the rating summary in meta }
 *   post:
 *     tags: [Insights]
 *     summary: Review a hotspot you attended
 *     description: >
 *       Only somebody the host **checked in** may review — not merely somebody who
 *       joined. Joining is a promise; a review from someone who never turned up is
 *       worth nothing to the next person reading it. Re-posting edits your
 *       existing review rather than adding a second one.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [rating]
 *             properties:
 *               rating: { type: integer, minimum: 1, maximum: 5, description: "How was it? — the hotspot's stars" }
 *               comment: { type: string, maxLength: 500, description: "Add a note · optional" }
 *               highlights:
 *                 type: array
 *                 description: >
 *                   "What went well" chips, by key. The keys and labels are
 *                   `meta.highlights` on the GET — render the chips from there.
 *                 items: { type: string, enum: [well_organised, started_on_time, friendly_crowd, good_venue, worth_the_price] }
 *               hostRating: { type: integer, minimum: 1, maximum: 5, nullable: true, description: "Rate the host — separate from the hotspot's rating. Optional; null clears it." }
 *               anonymous: { type: boolean, description: "Post anonymously — name, handle, photo and userId are withheld from everyone else, the host included." }
 *           example:
 *             rating: 4
 *             highlights: [well_organised, started_on_time, good_venue]
 *             comment: Good turf, teams were balanced. Would join again.
 *             hostRating: 5
 *             anonymous: false
 *     responses:
 *       201: { description: The review and the new average }
 *       403: { description: Did not attend, or was not checked in }
 *       409: { description: Has not happened yet, or you host it }
 *   delete:
 *     tags: [Insights]
 *     summary: Remove my review
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 */
router.get('/:id/reviews', listReviews);
router.post('/:id/reviews', validate(reviewSchema), createReview);
router.delete('/:id/reviews', deleteMyReview);

export default router;
