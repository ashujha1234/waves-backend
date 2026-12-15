import { Router } from 'express';

import {
  cancelHotspot,
  createHotspot,
  getCancelPreview,
  getHotspot,
  getShareLink,
  joinHotspot,
  leaveHotspot,
  listHosting,
  listAreas,
  listHotspots,
  listJoined,
  listParticipants,
  listRecommended,
  listSaved,
  saveHotspot,
  unsaveHotspot,
  updateHotspot,
  uploadCoverPhoto,
} from '../controllers/hotspot.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildFileName, deleteObject, putObject } from '../utils/storage.js';
import { handleUploadErrors, requireFile, uploadCover } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  cancelHotspotSchema,
  createHotspotSchema,
  joinBodySchema,
  updateHotspotSchema,
} from '../validators/hotspot.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /hotspots:
 *   post:
 *     tags: [Hotspots]
 *     summary: Create a hotspot
 *     description: >
 *       Drives the "Create Hotspot" form. Paid: 422 `payout_not_active` (`details.payoutAccountId`, `details.status`) when `REQUIRE_ACTIVE_PAYOUT_FOR_PAID` is on and a paid hotspot's account (picked, or the default) is not activated — offer "Save as draft". Off in development; on before launch. Read `payout.paidPublishing` from GET /hotspots/me/create-form first.
 *
 *
 *       `categoryId` and `activityId` are the
 *       InterestCategory and Interest ids from user-service — the same catalog
 *       the profile wizard uses — and the pairing is verified, so an activity
 *       cannot be filed under a category it does not belong to.
 *
 *
 *       `splitPerPerson` is never accepted from the client: it is derived from
 *       `totalCost / maxSpots`, which is the ₹2,000 over 16 spots = ₹125 shown
 *       on the form. **The host is not one of those spots** — every spot is for
 *       somebody else, which is what makes `maxSpots × splitPerPerson` add up to
 *       `totalCost`. A new hotspot starts at `joinedCount: 0` and the host holds
 *       no participant row on it.
 *
 *
 *       **Send the cover photo with the form.** Post as `multipart/form-data`
 *       with the image in a `file` field and the hotspot is created with its
 *       cover in one call. The cover is stored before the record is saved, so a
 *       hotspot is never published without one — uploading afterwards left a
 *       window where a live hotspot sat in the feed with no image, permanently so
 *       if that second call failed.
 *
 *
 *       In multipart every field arrives as a string, so `location` and `pricing`
 *       are sent as JSON strings and `maxSpots` as `"16"`; the server coerces
 *       them. `tags` and `requirementIds` accept a JSON array, a comma-separated
 *       list, or repeated fields.
 *
 *
 *       `application/json` still works exactly as before, and is the right choice
 *       when there is no cover yet — POST /hotspots/{id}/cover then sets or
 *       replaces it later.
 *
 *
 *       **`visibility`** is the Public / Connections only control, and it is not
 *       the same question as the join policy: it decides who can *see* the
 *       hotspot, while every hotspot regardless is approval-gated. `teamSize` is
 *       the "8 per team" hint and must divide `maxSpots` exactly.
 *       `arriveMinutesEarly` is the "Please arrive 10 minutes early" line and
 *       defaults to 10; send `0` to hide it.
 *
 *
 *       **`heading`** is the Heading field — the bold pitch line above the
 *       description ("A good game, better company"). Separate from `description`
 *       because the detail screen renders the two differently.
 *
 *
 *       The form has one Date and **two** time controls, so send exactly that:
 *       `date` as `YYYY-MM-DD`, `startTime` and `endTime` as `10:00AM` or
 *       `22:00` — both notations are read. The server combines them into the
 *       `startsAt` / `endsAt` it stores and returns; neither is accepted on the
 *       way in any more, so no client stitches a date and a time together.
 *
 *
 *       They are read in `timezone`, an optional IANA name. Left out, the server
 *       uses `HOTSPOT_DEFAULT_TIMEZONE` (`Asia/Kolkata`) — send the device zone
 *       if a host might be creating a hotspot from another country.
 *
 *
 *       An `endTime` earlier than `startTime` runs past midnight and lands on the
 *       next day: 10:00PM–1:00AM is a three-hour hotspot. Equal times are
 *       rejected rather than read as twenty-four hours.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateHotspotRequest'
 *         multipart/form-data:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/CreateHotspotRequest'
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
 *         description: Created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotEnvelope'
 *       400:
 *         description: >
 *           Validation failed. Also: an unknown category or activity, an activity
 *           that does not belong to the category, a requirement not valid for the
 *           chosen activity, or a tag that failed the shape or wordlist check. The
 *           message names the offending value — surface it, since "invalid" on a
 *           form with six chips is not something a host can act on.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   get:
 *     tags: [Hotspots]
 *     summary: Discovery feed
 *     description: >
 *       Upcoming published hotspots, featured first.
 *
 *
 *       **Nearby filtering takes all three of `lat`, `lng` and `radiusKm`, or
 *       none of them.** Send the three and you get the distance filter plus
 *       `distanceKm` on every card — the "1.2 km" on the design. Send none and
 *       you get the unfiltered listing. Send one or two and it is a **400**:
 *       `"Send lat, lng and radiusKm together, or none of the three"`.
 *
 *
 *       There is no server-side default radius any more. `radiusKm` used to be
 *       optional and any incomplete set was dropped in silence, so a client that
 *       lost one param — location permission refused, a query string built by
 *       hand — got a 200 and the *whole* list, which the map drew under a "Near
 *       you" header. Pins in the wrong city with no error is worse than a 400.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: lat, schema: { type: number }, example: 19.076, description: 'With lng and radiusKm, or not at all' }
 *       - { in: query, name: lng, schema: { type: number }, example: 72.8777, description: 'With lat and radiusKm, or not at all' }
 *       - { in: query, name: radiusKm, schema: { type: number, minimum: 0.1, maximum: 500, example: 25 }, description: 'Required whenever lat/lng are sent — no default' }
 *       - { in: query, name: categoryId, schema: { type: string } }
 *       - { in: query, name: activityId, schema: { type: string } }
 *       - { in: query, name: pricing, schema: { type: string, enum: [free, paid] } }
 *       - { in: query, name: tag, schema: { type: string }, example: 'Casual play' }
 *       - { in: query, name: featured, schema: { type: string, enum: ['true', 'false'] } }
 *       - in: query
 *         name: priceBand
 *         schema: { type: string, enum: [free, under_100, 100_300, 300_plus] }
 *         description: >
 *           The PRICE chips on the Home filter sheet — Free, Under ₹100, ₹100–300,
 *           ₹300+. Per person, on `pricing.splitPerPerson` (the price the card
 *           prints, before the 2% fee). Under ₹100 is paid-only. Not together with
 *           `pricing`.
 *       - in: query
 *         name: when
 *         schema: { type: string, enum: [today, tomorrow, week, any] }
 *         description: >
 *           The WHEN chips. Day boundaries are computed in `tz` on the server, so
 *           "today" is right either side of midnight. `week` is the next seven
 *           days counting today. Not together with `from`/`to`.
 *       - { in: query, name: tz, schema: { type: string, example: Asia/Kolkata }, description: 'IANA zone for `when`. Defaults to the service zone (Asia/Kolkata).' }
 *       - { in: query, name: onlyAvailable, schema: { type: string, enum: ['true', 'false'] }, description: '"Only show spots available" — hides full hotspots.' }
 *       - { in: query, name: city, schema: { type: string, example: Gurugram }, description: 'Exact city, case-insensitive. What an "OR CHECK" row on Nothing Nearby opens.' }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [soonest, trending, newest, nearest], default: soonest }
 *         description: >
 *           The Sort control. `soonest` is the default because a hotspot is an
 *           appointment — what is happening next is usually the question.
 *           `trending` ranks by engagement weighted by how soon it starts, so
 *           "filling fast and happening soon" wins. Featured leads within every
 *           ordering, since that is an editorial decision rather than a ranking
 *           one. `nearest` falls back to `soonest` ordering: `$geoWithin` has
 *           already narrowed the set and returns results unordered, so claiming
 *           to sort by distance would be a lie.
 *       - { in: query, name: search, schema: { type: string }, description: 'Matches the name, the activity and the tags, case-insensitive. Escaped — regex characters are literal.' }
 *       - { in: query, name: from, schema: { type: string, format: date-time } }
 *       - { in: query, name: to, schema: { type: string, format: date-time } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: Paginated hotspots
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotList'
 *       400:
 *         description: >
 *           Incomplete geo set, `when` together with `from`/`to`, `priceBand`
 *           together with `pricing`, or an unknown `tz`.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
// `uploadCover` before `validate`, because multer is what populates req.body for
// a multipart request — validating first would see an empty body. A JSON request
// passes straight through it untouched, which is how one route serves both.
router.post('/', uploadCover, handleUploadErrors, validate(createHotspotSchema), createHotspot);
router.get('/', listHotspots);

/**
 * @openapi
 * /hotspots/me/hosting:
 *   get:
 *     tags: [Hotspots]
 *     summary: Hotspots I host
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Paginated hotspots }
 */
/**
 * @openapi
 * /hotspots/recommended:
 *   get:
 *     tags: [Hotspots]
 *     summary: The Recommended Hotspots row on the home screen
 *     description: >
 *       Personalised, which is why this is its own endpoint rather than a sort
 *       option. Trending asks "what is popular"; this asks "what should *this*
 *       person do this week".
 *
 *
 *       Three inputs: the interest categories picked at profile step 5, distance
 *       when `lat`/`lng` are sent, and how soon it starts. Hotspots you host or
 *       have already joined are excluded — a recommendation you are already going
 *       to is not a recommendation — and so is anything already full.
 *
 *
 *       Filled in two passes. Category matches come first, then, if that is thin
 *       (a new account, or a quiet category), the rest is topped up from what is
 *       popular nearby. A single query with an `$or` would let generic results
 *       outrank matched ones on score alone, which is the wrong order for a list
 *       called "Recommended". Each item says which pass it came from via
 *       `reason`, so the mix is inspectable rather than a black box.
 *
 *
 *       With no interests picked the category pass is skipped rather than left to
 *       match nothing — the opposite of the post feed, where an empty interest
 *       list correctly means no stranger posts. Here it would leave the main
 *       screen blank.
 *
 *
 *       Cursor-paged. The Home rail sends nothing and gets the first 10, the
 *       same as before. "See all" sends `meta.nextCursor` back as `cursor` until
 *       it is null (`meta.hasNext` false). The pages read as one list: every
 *       interest match, then the top-up, so a page can mix both and no hotspot
 *       repeats across pages. A hotspot whose own score or join count changes
 *       between loads can still move, so de-duplicate by `id`. Keep the same
 *       filters and `sort` while following a cursor; change any of them and
 *       start again without one. There is no `page`.
 *
 *
 *       Filterable. The Filter sheet on "See all" sends `categoryId`,
 *       `priceBand` and `when` (+ `tz`), with the same meanings as on
 *       `GET /hotspots`. They narrow the list without changing its order. For
 *       the sheet's "Show N hotspots" label, send the same filters with
 *       `limit=1` and read `meta.total`. The Sort sheet sends `sort`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: lat, schema: { type: number }, example: 18.9388, description: 'With lng and radiusKm, or not at all' }
 *       - { in: query, name: lng, schema: { type: number }, example: 72.8354, description: 'With lat and radiusKm, or not at all' }
 *       - { in: query, name: radiusKm, schema: { type: number, minimum: 0.1, maximum: 500, example: 25 }, description: 'Required whenever lat/lng are sent — no default. One or two of the three is a 400.' }
 *       - { in: query, name: categoryId, schema: { type: string }, description: 'Filter sheet CATEGORY. A category in the reader''s interests lands in the matched pass, any other in the top-up.' }
 *       - { in: query, name: priceBand, schema: { type: string, enum: [free, under_100, 100_300, 300_plus] }, description: 'Filter sheet PRICE, per person. Same bands as GET /hotspots.' }
 *       - { in: query, name: when, schema: { type: string, enum: [today, tomorrow, week, any] }, description: 'Filter sheet WHEN. Narrows the recommendation window, never widens it.' }
 *       - { in: query, name: tz, schema: { type: string, example: Asia/Kolkata }, description: 'IANA zone for `when`. Defaults to Asia/Kolkata.' }
 *       - { in: query, name: onlyAvailable, schema: { type: string, enum: ['true', 'false'] }, description: 'Accepted, no effect: full hotspots are never recommended.' }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [recommended, soonest, popular, price_asc], default: recommended }
 *         description: >
 *           The Sort sheet. `recommended` is the interest-first order described
 *           above. The others return the same set as one list: `soonest` by start
 *           time, `popular` by `joinedCount` (most joined first), `price_asc` by
 *           per-person price with free first. Featured does not lead in these.
 *           `reason` is still set per card. Echoed back in `meta.sort`.
 *       - { in: query, name: cursor, schema: { type: string }, description: 'meta.nextCursor from the previous response. Omit for the first page. Opaque; a tampered one is a 400.' }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 10 }, description: 'Over 50 is clamped to 50 and reported in meta.requestedLimit' }
 *     responses:
 *       200:
 *         description: Recommended hotspots, best first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RecommendedHotspots'
 */
router.get('/recommended', listRecommended);

/**
 * @openapi
 * /hotspots/areas:
 *   get:
 *     tags: [Hotspots]
 *     summary: Other places with something on — the "OR CHECK" rows
 *     description: >
 *       For the Nothing Nearby empty state. Upcoming hotspots between `beyondKm`
 *       and `maxKm` from the viewer, grouped by city, nearest first. Send the
 *       radius that just came back empty as `beyondKm`, so no row points back
 *       inside the empty circle.
 *
 *
 *       Tapping a row opens `GET /hotspots?city=<city>` — add `lat`, `lng` and
 *       `radiusKm` to that call if the cards should carry `distanceKm`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: lat, required: true, schema: { type: number }, example: 28.6139 }
 *       - { in: query, name: lng, required: true, schema: { type: number }, example: 77.209 }
 *       - { in: query, name: beyondKm, schema: { type: number, default: 0, maximum: 500 }, example: 5 }
 *       - { in: query, name: maxKm, schema: { type: number, default: 100, maximum: 500 } }
 *       - { in: query, name: categoryId, schema: { type: string }, description: 'The chip selected above the empty state' }
 *       - { in: query, name: limit, schema: { type: integer, default: 5, maximum: 10 } }
 *     responses:
 *       200:
 *         description: Areas, nearest first. Empty when nothing is on within maxKm.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AreaList'
 *       400:
 *         description: lat/lng missing, or maxKm not larger than beyondKm
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/areas', listAreas);

/**
 * @openapi
 * /hotspots/me/hosting:
 *   get:
 *     tags: [Hotspots]
 *     summary: The Hotspots tab on my own profile
 *     description: >
 *       Everything above and inside that list, in one call.
 *
 *
 *       `meta.counts` fills the chips — "All 8 · Live 1 · Upcoming 2 · Past 4" —
 *       and is computed for every chip on every request, because the numbers are
 *       printed *on* the chips and six counts on one index beats six requests to
 *       draw one row. One key per `phase` the filter accepts: `all`, `live`,
 *       `upcoming`, `past`, `draft`, `cancelled`.
 *
 *
 *       The counts answer "everything you host", so they are **not** narrowed by
 *       `search`, `pricing` or `categoryId` — the chips are a map of the whole
 *       tab, not a legend for the filtered list. `meta.total` is the filtered
 *       number. `meta.joinRequests` is the banner above the list: "3 join
 *       requests waiting across 2 hotspots". Each card carries its own
 *       `pendingRequestCount` for the "2 requests pending" pill.
 *
 *
 *       `phase` is not `status`. Live and Upcoming are questions about the clock
 *       rather than about a stored field, so both are date comparisons — see
 *       `Hotspot.phase()`, which the badge on each card uses so a chip count can
 *       never disagree with the cards inside it.
 *
 *
 *       Archived (host-deleted) hotspots are excluded. That is what Delete on a
 *       finished card means — see `DELETE /hotspots/{id}/permanent`. **Hidden**
 *       hotspots are excluded from `data` and from every chip count too; they
 *       live in `GET /hotspots/me/hidden`, and `meta.counts.hidden` is their
 *       number (not a chip — the Settings row).
 *
 *
 *       Each card carries `editLocks` (which Edit Hotspot fields are greyed),
 *       `canHide` (offer "Hide from profile" — past or cancelled only) and
 *       `isHidden`.
 *
 *
 *       Paging: `meta.nextUrl` is this same request with `page + 1` and every
 *       filter still on it, and it is `null` on the last page — scroll on that
 *       rather than doing arithmetic on `page` and `pages`. See the
 *       `Pagination` schema.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: phase, schema: { type: string, enum: [all, live, upcoming, past, draft, cancelled], default: all } }
 *       - { in: query, name: sort, schema: { type: string, enum: [soonest, recent, popular, filling], default: soonest } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: pricing, schema: { type: string, enum: [free, paid] } }
 *       - { in: query, name: categoryId, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *     responses:
 *       200:
 *         description: My hotspots, with chip counts and the request banner
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: array
 *                   items:
 *                     allOf:
 *                       - $ref: '#/components/schemas/Hotspot'
 *                       - type: object
 *                         properties:
 *                           pendingRequestCount: { type: integer }
 *                           actions: { type: array, items: { $ref: '#/components/schemas/HostCardAction' } }
 *                 meta:
 *                   allOf:
 *                     - $ref: '#/components/schemas/Pagination'
 *                     - type: object
 *                       properties:
 *                         phase: { type: string }
 *                         sort: { type: string }
 *                         counts:
 *                           type: object
 *                           properties:
 *                             all: { type: integer }
 *                             live: { type: integer }
 *                             upcoming: { type: integer }
 *                             past: { type: integer }
 *                             draft: { type: integer }
 *                             cancelled: { type: integer }
 *                             hidden: { type: integer, description: 'Hidden, not deleted. Not part of any other count.' }
 *                         joinRequests:
 *                           type: object
 *                           properties:
 *                             total: { type: integer }
 *                             hotspots: { type: integer }
 *       400:
 *         description: Bad query
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me/hosting', listHosting);

/**
 * @openapi
 * /hotspots/me/joined:
 *   get:
 *     tags: [Hotspots]
 *     summary: The Joined Hotspots screen, and the home rail of the same name
 *     description: >
 *       Everything the viewer has a place on **or has asked about**, in one call —
 *       the attendee's mirror of `/hotspots/me/hosting`. Excludes hotspots they
 *       host.
 *
 *
 *       **This response changed shape.** It used to return only `going` hotspots
 *       as plain hotspot objects, so the one screen whose job is to show a
 *       payment due, a request waiting on a host, a lapsed hold or a finished
 *       hotspot could render none of them. It is a union of participant rows and
 *       join requests now, because a pending request has no participant row and a
 *       finished attendance has no request — read either alone and the list has
 *       holes exactly where the interesting rows are.
 *
 *
 *       Every row carries `state`, a ready-made `chip` (`label` + `tone`), a
 *       `nextAction` and a `subtitle`. Those are on the response rather than
 *       derived on the client because the mapping between the five chips and the
 *       four buttons is not recoverable from the state alone — `payment_due` and
 *       `awaiting_host` are both "waiting", but one has a Pay button and the
 *       other has nothing to tap.
 *
 *
 *       `subtitle` is sent as **parts, not a sentence**: `kind` says which line to
 *       build, and the client formats the date in the viewer's own timezone. A
 *       server-rendered "Tomorrow, 10:00 AM" is wrong for anybody travelling.
 *
 *
 *       `meta.counts` fills the chips — "All 5 · Upcoming 3 · Requests 1 · Past 1"
 *       — and `meta.comingUp` the header line "5 hotspots · 3 coming up".
 *
 *
 *       Pass `?limit=5` for the home-screen rail, so the rail and the full screen
 *       can never disagree about what somebody is going to.
 *
 *
 *       Rows that open the newer screens carry what those screens lead with:
 *       `refund` (status + reference) on a paid cancelled row, whose button is
 *       **Track refund** → Refund Status; `waitlist` (`position`, `peopleAhead`)
 *       on a waitlisted row; `review` (`canReview`, `submitted`) on an attended
 *       row for Rate & Review. Each is null on every other row.
 *
 *
 *       Lapsed holds belonging to the viewer are released before anything is
 *       counted, so a row can never read "Payment due" against a deadline that
 *       has already passed.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: bucket
 *         schema: { type: string, enum: [all, upcoming, requests, past, cancelled], default: all }
 *         description: >
 *           The chips. Not `status`: two of the four are questions about the clock
 *           rather than a stored field, as on the host's tab.
 *
 *
 *           `cancelled` is the attendee half of the Cancelled hotspots screen:
 *           hotspots the host called off that this person had a seat, request or
 *           waitlist place on, newest cancellation first, each with `cancellation`
 *           and `refund` (null when nothing was paid). Those rows still count
 *           under `past` too.
 *
 *
 *           Three states have no chip of their own in the design and are placed
 *           deliberately. `declined` and `expired` sit under **requests** —
 *           they are the outcome of having asked, and filing them under `past`
 *           would hide a decision somebody may still want to act on while the
 *           hotspot is ahead of them. `waitlisted` sits under **upcoming**: it is a
 *           live position on a future thing.
 *       - { in: query, name: sort, schema: { type: string, enum: [soonest, recent], default: soonest } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 50 } }
 *     responses:
 *       200:
 *         description: My hotspots and requests, with chip counts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/JoinedHotspotList'
 */
router.get('/me/joined', listJoined);

/**
 * @openapi
 * /hotspots/me/saved:
 *   get:
 *     tags: [Hotspots]
 *     summary: Hotspots I bookmarked
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Paginated hotspots }
 */
router.get('/me/saved', listSaved);

/**
 * @openapi
 * /hotspots/{id}:
 *   get:
 *     tags: [Hotspots]
 *     summary: Full detail for one hotspot
 *     description: >
 *       Everything the detail screen renders, in one call — cover, requirement
 *       icons, tags, at-a-glance block, host card, the participant avatar stack,
 *       and whether the caller has already joined or saved it. Pass lat/lng for
 *       `distanceKm`.
 *
 *
 *       `directions` comes back resolved rather than described — a Google, Apple
 *       and `geo:` link. It was being rebuilt per platform on the client, and one
 *       of those rebuilds had the lat/lng order swapped, which sends people to the
 *       middle of the Atlantic without erroring.
 *
 *
 *       **"Add it to your calendar" has no payload, deliberately.** It is a
 *       message asking the reader to save the hotspot in their own calendar —
 *       nothing on that line is tappable and no flow hangs off it. `startsAt`,
 *       `endsAt`, `location` and `arriveMinutesEarly` are all here for whoever
 *       wants to assemble an event later.
 *
 *
 *       `timing` is the eyebrow above the date — `{ startsSoon, startsToday,
 *       label }`, where `label` is "STARTS SOON" or "STARTS TODAY" on the day
 *       itself. Pass `?tz=Asia/Kolkata` to have today resolved server-side;
 *       without a timezone `startsToday` is **`null` rather than `false`**,
 *       because a calendar day belongs to whoever is reading and guessing UTC
 *       would be wrong for most of them.
 *
 *
 *       `heading` is the bold pitch line above the description.
 *       `host.identityVerified` and
 *       `host.hostedCount` are the "Verified host · 12 hotspots" line — the count
 *       is on this endpoint only, since counting it per card in a listing would be
 *       twenty queries to draw one screen. `myRequest` carries the two timestamps
 *       the Request Status timeline prints, and `myPass` says whether there is an
 *       entry pass to show **without** the code, which lives only on
 *       GET /hotspots/{id}/pass.
 *
 *
 *       The primary button is `requestState`, and every hotspot is approval-only:
 *       for a stranger it reads `none`, so the button is **Request to Join**, never
 *       "Join Hotspot". Once they have asked it reads `requested` and the button
 *       becomes **Request Status** — see GET /hotspots/{id}/requests/me.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: lat, schema: { type: number } }
 *       - { in: query, name: lng, schema: { type: number } }
 *       - in: query
 *         name: tz
 *         schema: { type: string, example: 'Asia/Kolkata' }
 *         description: >
 *           IANA timezone name, for the "STARTS TODAY" half of `timing`. Optional;
 *           an unrecognised name is ignored rather than answered with an error.
 *     responses:
 *       200:
 *         description: Hotspot detail
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotEnvelope'
 *       404:
 *         description: >
 *           Not found — **or** `visibility: connections_only` and the caller is
 *           neither the host, a participant, nor connected to the host — **or**
 *           `visibility: private` and the caller is neither the host nor a
 *           participant (no connection exception for private). 404 rather than
 *           403 on purpose: a 403 would confirm the hotspot exists, which is
 *           exactly what a connections-only or private host is asking us not to
 *           tell people. Also 404 for a hotspot the host deleted
 *           (`DELETE /hotspots/{id}/permanent`) unless the caller is the host or
 *           was on it (participant row or payment).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   patch:
 *     tags: [Hotspots]
 *     summary: Edit a hotspot
 *     description: >
 *       Host only, partial — send only what changes. `categoryId` and
 *       `activityId` must be sent together, since changing one alone would let
 *       the activity drift out of its category. maxSpots cannot be lowered below
 *       the number of people already in.
 *
 *
 *       **Changing the activity invalidates the requirements.** Send
 *       `requirementIds` in the same call. Omit them and the server silently drops
 *       the tiles that no longer apply to the new activity, so read the response
 *       rather than assuming the previous list survived.
 *
 *
 *       **Rescheduling means `date`, `startTime` and `endTime` together**, plus
 *       an optional `timezone` — never `startsAt` or `endsAt`, which are output
 *       only. A lone `startTime` is rejected: the schema cannot see the stored
 *       date, so it has no way to resolve half a schedule. Re-send all three
 *       from the form even when only the end time moved.
 *
 *
 *       **Edit lock (ruled 1 Oct 2026).** Once `joinedCount > 0` (held seats
 *       count; also while a captured payment is still held) the price, the date
 *       & time and the location are locked — see `editLocks` on the host's GET,
 *       which the Edit screen uses to grey those fields. Values are compared,
 *       so re-sending the unchanged price/date/location with the rest of the
 *       form is fine. Title, heading, description, cover, maxSpots (not below
 *       joinedCount), visibility, tags, requirements, teamSize and hostNote stay
 *       editable. On a locked paid hotspot a maxSpots change keeps the
 *       per-person price and moves `totalCost` instead. Drafts are never
 *       locked. This replaces the older "date locked once anybody has paid"
 *       rule.
 *
 *
 *       **Send a new cover with the edit.** Like create, the edit accepts
 *       `multipart/form-data` with the image in a `file` field, so the Edit
 *       screen saves the form and the cover in one call. Objects (`location`,
 *       `pricing`) go as JSON strings. A multipart edit with only a `file`
 *       just replaces the cover (the same as POST /hotspots/{id}/cover).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateHotspotRequest'
 *         multipart/form-data:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/UpdateHotspotRequest'
 *               - type: object
 *                 properties:
 *                   file:
 *                     type: string
 *                     format: binary
 *                     description: New cover photo. JPG, PNG, WebP or PDF, max 10MB.
 *     responses:
 *       200:
 *         description: Updated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotEnvelope'
 *       400:
 *         description: >
 *           Validation failed — a requirement not valid for the activity, or a
 *           tag that failed the shape or wordlist check. The message names it.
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
 *         description: >
 *           Cancelled, maxSpots below current attendance, or — once anybody has
 *           joined (`editLocks.locked`) — a change to pricing, date/time or
 *           location: `details.code: HOTSPOT_FIELDS_LOCKED` with
 *           `details.lockedFields` naming only the groups this request actually
 *           changed (unchanged values re-sent from the form pass).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HotspotLockedError'
 *   delete:
 *     tags: [Hotspots]
 *     summary: Cancel a hotspot
 *     description: >
 *       The same operation as `POST /hotspots/{id}/cancel`, kept because clients
 *       already call it. It takes no body, so cancelling this way sends the
 *       drafted apology rather than one the host wrote — prefer the POST for
 *       anything driven by the Cancel screen.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Cancelled }
 *       403: { description: Not the host }
 */
router.get('/:id', getHotspot);
/**
 * A cover-only multipart edit has no fields for the schema to check — its
 * "at least one field" rule would refuse it — so it goes straight to the cover
 * upload, which answers the same as POST /hotspots/{id}/cover.
 */
const coverOnlyEdit = (req, res, next) =>
  req.file && Object.keys(req.body ?? {}).length === 0 ? uploadCoverPhoto(req, res, next) : next();

/**
 * Stores the cover sent with an edit, after the fields have validated, so a
 * form the schema refuses changes nothing. Same naming and clean-up as the
 * cover upload in hotspot.controller.js. updateHotspot then loads the saved
 * record and answers with the new cover in it.
 */
const applyEditCover = asyncHandler(async (req, res, next) => {
  if (!req.file) return next();

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId !== req.user.id) {
    throw new ApiError(403, 'Only the host can edit this hotspot');
  }
  if (hotspot.status === 'cancelled') {
    throw new ApiError(409, 'This hotspot has been cancelled');
  }

  const fileName = buildFileName({
    kind: 'cover',
    parts: [hotspot.name, String(hotspot._id).slice(-8)],
    mimeType: req.file.mimetype,
    originalName: req.file.originalname,
  });
  const key = await putObject({ folder: 'covers', fileName, buffer: req.file.buffer });

  const previous = hotspot.coverKey;
  hotspot.coverKey = key;
  await hotspot.save();
  if (previous && previous !== key) await deleteObject({ key: previous });
  return next();
});

// `uploadCover` first for the same reason as on create: multer is what fills
// req.body for a multipart request. JSON passes through it untouched.
router.patch(
  '/:id',
  uploadCover,
  handleUploadErrors,
  coverOnlyEdit,
  validate(updateHotspotSchema),
  applyEditCover,
  updateHotspot
);
router.delete('/:id', cancelHotspot);

/**
 * @openapi
 * /hotspots/{id}/cancel/preview:
 *   get:
 *     tags: [Hotspots]
 *     summary: What cancelling would do
 *     description: >
 *       Fills the Cancel screen before anything is cancelled: how many people
 *       are enrolled, the per-person refund split into what was paid, the
 *       non-refundable processing fee and what comes back, and a drafted apology
 *       the host can edit and post back to the cancel endpoint.
 *
 *
 *       Writes nothing. Safe to open and back out of.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Preview
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CancelPreviewEnvelope'
 *       403: { description: Not the host }
 *       409: { description: Already cancelled }
 */
router.get('/:id/cancel/preview', getCancelPreview);

/**
 * @openapi
 * /hotspots/{id}/cancel:
 *   post:
 *     tags: [Hotspots]
 *     summary: Cancel a hotspot, with an apology to attendees
 *     description: >
 *       Marks it cancelled rather than deleting the row — people joined this,
 *       and their record of having done so should survive. Everybody who paid is
 *       refunded the host's price; the payment processing fee was charged on top
 *       and is not returned, which is what the screen means by "Processing fee
 *       (non-refundable)".
 *
 *
 *       The message is sent to every enrolled attendee. Omit it and the drafted
 *       apology from the preview endpoint is sent instead, so a cancellation is
 *       never silent by accident.
 *
 *
 *       Calling it on an already-cancelled hotspot answers 200 with the original
 *       cancellation rather than refunding twice.
 *
 *
 *       Cancelling also closes everything still open: unpaid held seats become
 *       `expired` (so they can no longer be paid for), open payment orders
 *       become `failed`, and pending join requests become `expired`. A payment
 *       captured after the cancel anyway is refunded in full and issues no pass.
 *
 *
 *       **When a refund fails** the cancel still succeeds, but `data.refundWarning`
 *       is set (`{ failed, message }`) and `data.refundsFailed` is non-zero —
 *       show it, with a Retry button on `POST /hotspots/{id}/refunds/retry`.
 *       Failed refunds are also retried automatically. The drafted apology then
 *       says the refund "is being processed" instead of promising it within 24h;
 *       a message the host wrote is sent as written.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CancelHotspotRequest'
 *     responses:
 *       200:
 *         description: Cancelled
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CancellationEnvelope'
 *       403: { description: Not the host }
 */
router.post('/:id/cancel', validate(cancelHotspotSchema), cancelHotspot);

/**
 * @openapi
 * /hotspots/{id}/cover:
 *   post:
 *     tags: [Hotspots]
 *     summary: Replace the cover photo
 *     description: >
 *       multipart/form-data, field `file`. JPG, PNG, WebP or PDF, max 10MB.
 *       Replaces the previous image and deletes it.
 *
 *
 *       For a **new** hotspot, send the cover with POST /hotspots instead — one
 *       call, and no window in which a published hotspot has no image. This
 *       endpoint is for changing a cover afterwards.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file: { type: string, format: binary }
 *     responses:
 *       201: { description: Cover stored }
 *       403: { description: Not the host }
 */
router.post('/:id/cover', uploadCover, handleUploadErrors, requireFile, uploadCoverPhoto);

/**
 * @openapi
 * /hotspots/{id}/join:
 *   post:
 *     tags: [Participation]
 *     summary: Join a hotspot
 *     description: >
 *       The "Join Hotspot" button. Capacity is claimed with a single conditional
 *       update, so two simultaneous joins cannot both take the last spot.
 *       Joining is free at the API level even for paid hotspots — the amount owed
 *       is recorded on the participant row and settled by the host on the
 *       attendees screen.
 *
 *
 *       Three answers, not one. **201** means you are in. **202** means the
 *       hotspot was full and you are on the waitlist, with your position in
 *       `data.waitlistPosition` — a full hotspot keeps taking names so the host
 *       has somebody to promote when a spot frees up. **409 with
 *       `details.joinMode: approval`** means this hotspot vets people: send
 *       `POST /hotspots/{id}/requests` instead.
 *
 *
 *       Pass `source` so the join is attributed on the host's insights breakdown.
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
 *               source:
 *                 type: string
 *                 enum: [map, feed, link, invite, direct]
 *           example:
 *             source: map
 *     responses:
 *       201: { description: Joined, returns remaining spots }
 *       202: { description: Full — added to the waitlist }
 *       409: { description: Approval-only, entries closed, already joined, already started, or cancelled }
 *   delete:
 *     tags: [Participation]
 *     summary: Leave a hotspot
 *     description: >
 *       Frees the spot and promotes whoever has waited longest off the waitlist,
 *       automatically — the alternative is a spot sitting empty until somebody
 *       notices. Leaving the *waitlist* frees nothing, so nothing is given back.
 *
 *
 *       `data.refund` says what happened to the money: `refunded: true` (sent),
 *       or `refunded: false` with `reason` — `nothing_paid`, `nothing_captured`,
 *       `past_cutoff`, or `provider_error` with **`pending: true`**. Pending
 *       means the provider refused the refund for now: the guest has still left,
 *       `amount` is what is owed, and the refund is retried automatically (and
 *       by the host). Show "Refund pending" rather than an error. This used to
 *       answer 502 and refuse the leave.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Left; data.promotedFromWaitlist says whether someone took the spot
 *         content:
 *           application/json:
 *             example:
 *               success: true
 *               message: "Left the hotspot — your refund couldn't be sent yet and will be retried automatically"
 *               data:
 *                 promotedFromWaitlist: false
 *                 refund: { refunded: false, pending: true, amount: 220, reason: provider_error, cutoffHours: 1 }
 *       404: { description: You had not joined }
 *       409: { description: The host cannot leave — cancel instead }
 */
router.post('/:id/join', validate(joinBodySchema), joinHotspot);
router.delete('/:id/join', leaveHotspot);

/**
 * @openapi
 * /hotspots/{id}/participants:
 *   get:
 *     tags: [Participation]
 *     summary: Who is going
 *     description: Backs the avatar stack and the "+12" overflow chip.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200: { description: Participants }
 */
router.get('/:id/participants', listParticipants);

/**
 * @openapi
 * /hotspots/{id}/save:
 *   post:
 *     tags: [Participation]
 *     summary: Bookmark a hotspot
 *     description: The bookmark icon in the detail header. Idempotent.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           example:
 *             {}
 *     responses:
 *       200: { description: Saved }
 *   delete:
 *     tags: [Participation]
 *     summary: Remove a bookmark
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Removed }
 *       404: { description: Was not saved }
 */
router.post('/:id/save', saveHotspot);
router.delete('/:id/save', unsaveHotspot);

/**
 * @openapi
 * /hotspots/{id}/share:
 *   get:
 *     tags: [Participation]
 *     summary: Share payload
 *     description: The share icon — web URL, deep link, title and cover for the OS share sheet.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Share payload }
 */
router.get('/:id/share', getShareLink);

export default router;
