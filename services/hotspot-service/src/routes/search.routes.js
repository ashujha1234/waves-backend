import { Router } from 'express';

import { listTrendingSearches } from '../controllers/hotspot.controller.js';
import { authenticate } from '../middlewares/authenticate.js';

/**
 * The one piece of the Search screen this service owns. `/search` itself —
 * people and hotspots together, and the recent-search history — lives in
 * user-service; the gateway sends this longer path here.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /search/trending:
 *   get:
 *     tags: [Hotspots]
 *     summary: The "TRENDING NEAR YOU" chips on the Search screen
 *     description: >
 *       Activities of upcoming hotspots near the viewer, weighted by the trending
 *       score the Recommended rail uses — built from what is on, not from a
 *       search log, so it is never empty while hotspots exist and every chip
 *       leads somewhere. Tapping a chip runs `GET /search?q=<label>`.
 *
 *
 *       Without `lat`/`lng` the chips come from everywhere
 *       (`meta.scope: everywhere`), so they still render before location
 *       permission is granted.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: lat, schema: { type: number }, example: 28.6139, description: 'With lng, or not at all' }
 *       - { in: query, name: lng, schema: { type: number }, example: 77.209 }
 *       - { in: query, name: radiusKm, schema: { type: number, default: 25, maximum: 500 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 8, maximum: 20 } }
 *     responses:
 *       200:
 *         description: Chips, busiest first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TrendingSearchList'
 *       400:
 *         description: Only one of lat/lng sent
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/trending', listTrendingSearches);

export default router;
