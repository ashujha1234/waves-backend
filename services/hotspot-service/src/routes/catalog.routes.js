import { Router } from 'express';

import { listRequirements, listTags, validateTag } from '../controllers/catalog.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { strictRateLimit } from '../middlewares/rateLimit.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /catalog/requirements:
 *   get:
 *     tags: [Catalog]
 *     summary: Requirement tiles for the create form
 *     description: >
 *       What to bring — Football, Athletic shoes, Shin guards, Cricket bat and so
 *       on, each with an icon. Owned by this service; categories and activities
 *       come from user-service instead, via /catalog/interests.
 *
 *
 *       Pass `activityId` and the list narrows to that activity plus the
 *       universal rows, which is what the create form's cascade wants: football
 *       returns a ball, athletic shoes, shin guards and optional gloves. Rows are
 *       ordered required first, then optional, then universal. Each carries
 *       `isOptional` for the activity asked about — the same Gloves row is
 *       optional for football and required for cricket, so the flag is absent
 *       when no `activityId` was sent rather than guessed at.
 *
 *
 *       Omit `activityId` and the whole catalog comes back — the filter sheet on
 *       the recommended screen filters across activities, so narrowing there
 *       would hide the options it exists to offer.
 *
 *
 *       `iconUrl` is never null. Requirements ship wearing a shared grey
 *       placeholder and admins upload real artwork per row, whenever it is ready,
 *       through POST /admin/requirements/{id}/icon; `hasCustomIcon` says which is
 *       which.
 *
 *
 *       Ids sent to POST /hotspots are checked against the same rule, so a tile
 *       left selected after the host changed the activity is rejected with 400.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - in: query
 *         name: activityId
 *         schema: { type: string }
 *         description: Interest id from user-service. Narrows to that activity plus universal rows.
 *     responses:
 *       200:
 *         description: Active requirements in display order
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RequirementList'
 */
router.get('/requirements', listRequirements);

/**
 * @openapi
 * /catalog/tags:
 *   get:
 *     tags: [Catalog]
 *     summary: Tag suggestions
 *     description: >
 *       Chips for the Tags row. Curated chips first — "All levels", "Casual play",
 *       "Bring a friend" — then organic tags by how often hosts pick them, so a
 *       designed chip is never pushed off the row by one that happened to be used
 *       twice.
 *
 *
 *       **Only approved tags appear here.** "+ Add tag" free text is written back
 *       to the catalog with a usage counter, but a new phrase stays invisible to
 *       other hosts until enough separate hotspots carry it
 *       (`TAG_APPROVAL_THRESHOLD`, default 3) or an admin approves it at
 *       GET /admin/tags. It is on the host's own hotspot straight away either way.
 *
 *
 *       There is no endpoint for adding a tag: append the typed string to the
 *       local list and send it in `tags[]` with the hotspot. Shape and wordlist
 *       checks happen there, and a failure answers 400 naming the tag.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20, maximum: 100 } }
 *     responses:
 *       200:
 *         description: Approved tags — curated chips first, then organic by usage
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TagList'
 */
router.get('/tags', listTags);

/**
 * @openapi
 * /catalog/tags/validate:
 *   post:
 *     tags: [Catalog]
 *     summary: Check a typed tag before the hotspot is submitted
 *     description: >
 *       Call this when the host confirms "+ Add tag", so a rejected phrase is
 *       answered in the field instead of taking down the whole
 *       `POST /hotspots` later.
 *
 *
 *       **Writes nothing** — the tag is only recorded when a hotspot carrying it
 *       is saved. And it is a convenience, not a gate: the same rules run on the
 *       hotspot write, which is the check that actually protects anything.
 *
 *
 *       Always answers **200**, with the verdict in the body. A word that will not
 *       do is this endpoint working, not the request failing.
 *
 *
 *       On `valid: true`, read `isKnown` — the phrase already exists as an
 *       approved chip, so select that chip and use the `label` returned here
 *       rather than adding the host's casing as a near-duplicate. `isKnown: false`
 *       means a new phrase: fine to use, goes on this hotspot, but
 *       `willBeSuggested` is false because other hosts will not see it until it is
 *       approved.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [label]
 *             properties:
 *               label: { type: string, example: 'Cleats needed' }
 *           example:
 *             label: Cleats needed
 *     responses:
 *       200:
 *         description: The verdict — check `data.valid`, this is 200 either way
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TagValidation'
 */
// Fires on every confirmed chip and reaches the database each time, so it gets
// the lower ceiling rather than the blanket one.
router.post('/tags/validate', strictRateLimit, validateTag);

export default router;
