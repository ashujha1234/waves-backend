import { Router } from 'express';

import {
  acceptRequest,
  connect,
  getFeedContext,
  declineRequest,
  disconnect,
  getConnectionState,
  listConnectionIds,
  listConnections,
  listRequests,
  listSuggestions,
} from '../controllers/connection.controller.js';
import { authenticate } from '../middlewares/authenticate.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /users/me/connections:
 *   get:
 *     tags: [Connections]
 *     summary: My connections
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: From the previous response's nextCursor
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Accepted connections as profile cards
 */
/**
 * @openapi
 * /users/suggestions:
 *   get:
 *     tags: [Connections]
 *     summary: People You Might Know
 *     description: >
 *       The suggestion carousel on the home screen. Ranked on three signals, in
 *       this order of weight:
 *
 *
 *       1. **mutual connections** — the strongest signal there is. Someone two of
 *          your friends know beats someone who merely likes the same sport.
 *
 *       2. **shared interest categories** — the step 5 selections.
 *
 *       3. **distance** — a meetup app is local by nature.
 *
 *
 *       Candidates are drawn from all three sources and then scored, because any
 *       one alone misses obvious people: proximity would never surface someone
 *       across town you share four friends with, and mutuals would never surface
 *       the person on your street.
 *
 *
 *       Excluded: yourself, existing connections, and anyone with a pending
 *       request in either direction — suggesting somebody you already asked is
 *       noise, and suggesting somebody who asked *you* buries a decision you owe
 *       them.
 *
 *
 *       **Distance is a band, never a number.** The design shows "0.4 km", which
 *       is precise enough to walk to; beside a name and a photo that is a
 *       stalking tool. The card answers "is this person near me?" without
 *       pinpointing anybody, and the exact metres never leave the service.
 *
 *
 *       `score` is returned so the ordering is inspectable rather than a mystery.
 *       `reason` is set when the first page is empty — `no_profile` or
 *       `no_candidates` — so the client can show the right empty state instead
 *       of guessing.
 *
 *
 *       **Cursor-paginated**, for "See all". Send the previous response's
 *       `nextCursor` back as `cursor`; `nextCursor: null` means there are no
 *       more. The cursor is a keyset on (score, userId), so someone you connect
 *       with between pages simply drops out — nothing repeats and nothing is
 *       skipped. The list is cut from a fixed ranked pool
 *       (`SUGGESTIONS_POOL_SIZE` candidates per source, default 200), so it
 *       ends rather than running forever. `page` is refused with 400.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: From the previous response's nextCursor. Omit for the first page.
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 10 }
 *         description: Over 50 clamps to 50 rather than failing.
 *     responses:
 *       200:
 *         description: Suggested people
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SuggestionsResponse'
 *       400:
 *         description: Malformed cursor, or page was sent
 */
router.get('/suggestions', listSuggestions);

/**
 * @openapi
 * /users/me/connections:
 *   get:
 *     tags: [Connections]
 *     summary: My connections — the Connections tab on my own profile
 *     description: >
 *       Each row carries what screen 64 draws: name, job title, the mutual
 *       count, and a distance **band** rather than an exact figure.
 *
 *
 *       `data.categories` is the full interest-category catalog — same reason
 *       screen 42's Posts-tab chips reuse the whole catalog rather than only
 *       what is represented on the current page: a fixed set costs nothing per
 *       request and does not reshuffle as connections change. Each row's own
 *       `interests` (its picked categories, full list, not just one) is
 *       resolved to the exact same `{id, slug, label}` shape, so a client never
 *       cross-references two different id formats. No design screen currently
 *       renders a chip or tag from it — the data exists for whenever that lands.
 *
 *
 *       `q` is "Search your connections" — deliberately not `/users/search` with a
 *       filter bolted on. That endpoint searches everybody and is ranked for
 *       discovery; this is a lookup inside a list you already have, and the two
 *       want different results for the same word.
 *
 *
 *       `categoryId` is the interest chip row — All / Sports / Music / Tech /
 *       Gaming / Food. It filters on the **connection's** chosen categories, not
 *       yours, so the Sports chip answers "which of my connections are into
 *       sports" rather than "which of them share my interests" — the second
 *       reading would leave the chips useless on a profile where the two happen not
 *       to overlap. Both filters apply together when both are sent.
 *
 *
 *       `mutualConnections` is present only on **your own** list. On somebody
 *       else's it would be their mutuals rather than yours, which is answering a
 *       question nobody asked; it is omitted rather than zeroed so a client can
 *       tell "not computed" from "nobody in common".
 *
 *
 *       Cursor-paginated, the same contract as `GET /posts` — `page` is
 *       refused. A 156-connection list drifts under `skip` the moment one more
 *       request is accepted mid-scroll (a row shifts, page 2 repeats or drops
 *       one); `nextCursor` in the response is what to send back as `cursor` for
 *       the next page, and there is no `total` — the count for "156
 *       Connections" comes from `GET /users/me`'s `stats`, not this endpoint.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q, schema: { type: string }, description: Search within the list }
 *       - { in: query, name: categoryId, schema: { type: string }, description: Interest category id from GET /catalog/interests }
 *       - { in: query, name: cursor, schema: { type: string }, description: From the previous response's nextCursor }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200: { description: Connections }
 *       400: { description: categoryId is not an interest category id, or cursor is malformed }
 */
router.get('/me/connections', listConnections);

/**
 * @openapi
 * /users/me/connections/ids:
 *   get:
 *     tags: [Connections]
 *     summary: My connection ids only
 *     description: >
 *       What feed-service calls on every feed read to decide which posts you may
 *       see. Deliberately thin — the feed only needs the ids, and shipping full
 *       profile cards for that would be far more data for no benefit.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Ids and count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     connectionIds:
 *                       type: array
 *                       items: { type: string }
 *                     count: { type: integer }
 */
router.get('/me/connections/ids', listConnectionIds);

/**
 * @openapi
 * /users/me/feed-context:
 *   get:
 *     tags: [Connections]
 *     summary: Everything feed-service needs for one feed page
 *     description: >
 *       Combines the connection list, both directions of pending request, and the
 *       interest categories chosen at step 5 — because a feed read wants all
 *       three every time and none of them on their own.
 *
 *
 *       The pending lists are what let a feed card show the right Connect button
 *       for a stranger without a lookup per card. `interestCategoryIds` decides
 *       which strangers' public posts belong in the Posts tab at all.
 *
 *
 *       Called by feed-service with the caller's own token, so it can never see
 *       more than the caller could.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Feed context
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     connectionIds: { type: array, items: { type: string } }
 *                     pendingOutgoing:
 *                       type: array
 *                       items: { type: string }
 *                       description: People you asked, still waiting
 *                     pendingIncoming:
 *                       type: array
 *                       items: { type: string }
 *                       description: People who asked you
 *                     interestCategoryIds:
 *                       type: array
 *                       items: { type: string }
 *                       description: Step 5 selections
 *                     visibility: { type: string, enum: [private, public] }
 */
router.get('/me/feed-context', getFeedContext);

/**
 * @openapi
 * /users/me/connections/requests:
 *   get:
 *     tags: [Connections]
 *     summary: Pending requests
 *     description: >
 *       `incoming` is the approval inbox — people who asked to connect with your
 *       private profile. `outgoing` is requests you sent that are still waiting.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: direction
 *         schema: { type: string, enum: [incoming, outgoing], default: incoming }
 *     responses:
 *       200:
 *         description: Pending requests with profile cards
 */
router.get('/me/connections/requests', listRequests);

/**
 * @openapi
 * /users/me/connections/requests/{requestId}/accept:
 *   post:
 *     tags: [Connections]
 *     summary: Approve a request
 *     description: >
 *       Only the person who **received** the request may accept it. Without that
 *       check the requester could approve their own request and walk straight
 *       into a private account.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Connected
 *       403:
 *         description: You sent this request, so you cannot accept it
 *       404:
 *         description: No such pending request
 */
router.post('/me/connections/requests/:requestId/accept', acceptRequest);

/**
 * @openapi
 * /users/me/connections/requests/{requestId}/decline:
 *   post:
 *     tags: [Connections]
 *     summary: Decline a request
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Declined
 *       403:
 *         description: This is your own request — withdraw it instead
 *       404:
 *         description: No such pending request
 */
router.post('/me/connections/requests/:requestId/decline', declineRequest);

/**
 * @openapi
 * /users/{userId}/connect:
 *   post:
 *     tags: [Connections]
 *     summary: The Connect button
 *     description: >
 *       Where this lands depends on the **target's** privacy, not yours:
 *
 *
 *       - target profile **public** → connected immediately, **201**
 *
 *       - target profile **private** → a pending request, **202**, until they
 *         approve it
 *
 *
 *       That asymmetry is what a private profile means: a public account has
 *       already said anyone may follow along, a private one approves each person
 *       individually.
 *
 *
 *       Tapping Connect on someone who has already requested you accepts their
 *       request instead of creating a second one — it is the same intent, and
 *       routing you through the request list to express it would be needless.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201:
 *         description: Connected — the target profile is public
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ConnectionStateResponse'
 *       202:
 *         description: Request sent — the target profile is private
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ConnectionStateResponse'
 *       200:
 *         description: Their pending request to you was accepted instead
 *       400:
 *         description: You cannot connect with yourself
 *       404:
 *         description: >
 *           No such profile — also a deleted account or a block in either
 *           direction (same answer, so the block is not revealed)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: >
 *           `ALREADY_CONNECTED` — you are already connected.
 *           `REQUEST_PENDING` — you already sent them a request they have not
 *           answered. `CONFLICT` — two taps raced; read the state again.
 *   delete:
 *     tags: [Connections]
 *     summary: Disconnect, or withdraw a request
 *     description: >
 *       One endpoint for three things — disconnecting, withdrawing a request you
 *       sent, and rejecting one sent to you — because all three are the same
 *       operation on the same row.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Removed
 *       404:
 *         description: Nothing to remove
 *   get:
 *     tags: [Connections]
 *     summary: What the Connect button should say
 *     description: >
 *       `none`, `connected`, `requested` (you asked them) or
 *       `awaiting_your_approval` (they asked you).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Current state
 */
router.post('/:userId/connect', connect);
router.delete('/:userId/connect', disconnect);
router.get('/:userId/connect', getConnectionState);

/**
 * @openapi
 * /users/{userId}/connections:
 *   get:
 *     tags: [Connections]
 *     summary: Someone else's connections
 *     description: >
 *       Readable when their profile is public, or when you are connected to them.
 *       Otherwise 403 — a private account's circle would otherwise be
 *       enumerable by anyone who knew their id.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *       - { in: query, name: q, schema: { type: string }, description: Search within the list }
 *       - { in: query, name: categoryId, schema: { type: string }, description: Interest category id from GET /catalog/interests }
 *       - { in: query, name: cursor, schema: { type: string }, description: From the previous response's nextCursor }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: Their connections
 *       403:
 *         description: That account is private and you are not connected
 *       404:
 *         description: No such profile
 */
router.get('/:userId/connections', listConnections);

export default router;
