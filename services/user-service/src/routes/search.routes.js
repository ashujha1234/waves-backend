import { Router } from 'express';

import {
  clearRecentSearches,
  deleteRecentSearch,
  listRecentSearches,
  search,
} from '../controllers/search.controller.js';
import { authenticate } from '../middlewares/authenticate.js';

/**
 * The Search screen. `/search/trending` is not here — it is built from hotspots,
 * so hotspot-service owns it and the gateway sends that longer path there.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /search:
 *   get:
 *     tags: [Search]
 *     summary: Search — Results (hotspots and people in one box)
 *     description: >
 *       One query, two sections, each with its own total — the "HOTSPOTS · 3" and
 *       "PEOPLE · 2" headers.
 *
 *
 *       - `type=all` (default): the first `limit` (default 3) of each section
 *         plus each total — the **All** tab.
 *
 *       - `type=hotspots` / `type=people`: one section, paged with
 *         `page`/`limit` — the **Hotspots** and **People** tabs and "See all
 *         results".
 *
 *
 *       Hotspots come from hotspot-service with your token, so the same
 *       visibility rules as the Home feed apply. Search matches the name, the
 *       activity and the tags. Send `lat`/`lng` and each hotspot carries
 *       `distanceKm`. If hotspot-service is down, `type=all` still answers —
 *       the hotspots section comes back `unavailable: true` — and
 *       `type=hotspots` is a 503.
 *
 *
 *       People rows carry `connectionState` (the Connect button) and
 *       `interests` (the "Sports, Music" line under the handle).
 *
 *
 *       Every response carries `tabs` — the tab bar as an array, in display
 *       order: `all`, `hotspots`, `people`, `cards`, each with `key`, `label`,
 *       `count` and `enabled`. On `type=all` it is `data.tabs`; on the paged
 *       types it sits beside `data`. Send a tab's `key` back as `type`. When hotspot-service is down, the hotspots tab
 *       is `unavailable: true` and it and All have `count: null`.
 *
 *
 *       Send `record=true` on keyboard submit and "See all results" to add the
 *       query to Recent. Never on as-you-type calls.
 *
 *
 *       **Cards** finds only the caller's own cards and the cards they saved —
 *       never anyone else's (People is for finding new people). Own cards
 *       match on title, name, role, headline, city, company, activity, category
 *       (General card category, or the industry label on a work card) and card
 *       type ("Professional", "Business", …); saved cards on the snapshot the
 *       caller was shown, its card type, their note and "where", and the live
 *       card's category. Each row carries `category` (null when none).
 *       Detail rows (phone, email, links) never match. Own cards come first
 *       (`source: mine`), then saved ones newest first (`source: saved`,
 *       `savedAt`). A row opens with `slug`: own cards in Card Studio, saved
 *       ones in the received-card viewer (`savedId`).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q, required: true, schema: { type: string, minLength: 2, maxLength: 120 }, example: football }
 *       - { in: query, name: type, schema: { type: string, enum: [all, hotspots, people, cards], default: all } }
 *       - { in: query, name: lat, schema: { type: number }, example: 28.6139, description: 'With lng, or not at all' }
 *       - { in: query, name: lng, schema: { type: number }, example: 77.209 }
 *       - { in: query, name: record, schema: { type: string, enum: ['true', 'false'], default: 'false' }, description: 'true adds q to Recent' }
 *       - { in: query, name: page, schema: { type: integer, default: 1 }, description: 'type=hotspots / people / cards only' }
 *       - { in: query, name: limit, schema: { type: integer }, description: 'type=all — per section, default 3, max 10. Otherwise default 20, max 50.' }
 *     responses:
 *       200:
 *         description: >
 *           type=all returns `SearchAllResults` (with a `cards` section);
 *           type=hotspots, people and cards return `SearchPage` — a page of
 *           hotspot cards, `PersonCard` rows or card rows, plus `tabs`.
 *           type=cards adds `meta.mine` and `meta.saved`.
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - $ref: '#/components/schemas/SearchAllResults'
 *                 - $ref: '#/components/schemas/SearchPage'
 *       400:
 *         description: q shorter than 2 or longer than 120, unknown type, or only one of lat/lng
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       503:
 *         description: type=hotspots while hotspot-service is unreachable
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/', search);

/**
 * @openapi
 * /search/recent:
 *   get:
 *     tags: [Search]
 *     summary: The RECENT list on the Search screen
 *     description: >
 *       The last 10 distinct searches, newest first. Saved on the server so the
 *       list follows the account to a new phone. A repeat search moves its row
 *       to the top rather than adding a second one. Rows older than 90 days
 *       expire on their own.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Recent searches
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RecentSearchList'
 *   delete:
 *     tags: [Search]
 *     summary: Clear — remove the whole Recent list
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: How many rows were removed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RecentSearchCleared'
 */
router.get('/recent', listRecentSearches);
router.delete('/recent', clearRecentSearches);

/**
 * @openapi
 * /search/recent/{id}:
 *   delete:
 *     tags: [Search]
 *     summary: The × on one Recent row
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       204:
 *         description: Removed
 *       404:
 *         description: No such row for this account
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.delete('/recent/:id', deleteRecentSearch);

export default router;
