import { Router } from 'express';

import {
  listCountries,
  listDocumentTypes,
  listIndustries,
  listInterestCategories,
  listInterests,
  listSkills,
} from '../controllers/catalog.controller.js';
import { listMySuggestions, suggestInterest } from '../controllers/interestSuggestion.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { interestSuggestionSchema } from '../validators/catalog.validator.js';

const router = Router();

// Catalogs are only ever read during signed-in onboarding, so they sit behind
// auth rather than being open to the internet.
router.use(authenticate);

/**
 * @openapi
 * /catalog/industries:
 *   get:
 *     tags: [Catalog]
 *     summary: Industries for step 3
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Active industries, in display order
 */
router.get('/industries', listIndustries);

/**
 * @openapi
 * /catalog/skills:
 *   get:
 *     tags: [Catalog]
 *     summary: Skills for the "Search or add skills" field
 *     description: Ordered by usage, so common skills surface above one-off custom entries.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200:
 *         description: Matching skills
 */
router.get('/skills', listSkills);

/**
 * @openapi
 * /catalog/countries:
 *   get:
 *     tags: [Catalog]
 *     summary: Countries for the step 4 dropdown
 *     description: Each entry carries a flag emoji and, when uploaded, a flag image URL.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Active countries
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CountryList'
 */
router.get('/countries', listCountries);

/**
 * @openapi
 * /catalog/document-types:
 *   get:
 *     tags: [Catalog]
 *     summary: Accepted identity documents, per country
 *     description: >
 *       Filter by country to get exactly the tiles that country's users should
 *       see — India returns Aadhaar, Passport and Driving Licence, each with an
 *       icon and a mandatory flag.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: country
 *         schema: { type: string, example: 'IN' }
 *     responses:
 *       200:
 *         description: Document types
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DocumentTypeList'
 */
router.get('/document-types', listDocumentTypes);

/**
 * @openapi
 * /catalog/interest-categories:
 *   get:
 *     tags: [Catalog]
 *     summary: Interest categories for step 5, without the nested interests
 *     description: >
 *       The step 5 tiles — Music / Sports / Tech / Art and creative — each with
 *       its artwork. Selection is category level, so this is everything that
 *       screen needs; use `/catalog/interests` when the nested interests are
 *       wanted too.
 *
 *
 *       Also backs the Posts-tab chips (screen 42). The full catalog always
 *       comes back, but a signed-in viewer's own picked categories are moved to
 *       the front — `sortOrder, label` still decides the order within the
 *       picked group and within the rest, this only splits that order in two.
 *       A viewer with no picks yet (or no profile) gets the plain
 *       `sortOrder, label` list, unchanged.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Active categories
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InterestCategoryList'
 */
router.get('/interest-categories', listInterestCategories);

/**
 * @openapi
 * /catalog/interests:
 *   get:
 *     tags: [Catalog]
 *     summary: Interest tiles for step 5, grouped by category
 *     description: >
 *       Categories come back in display order with their interests nested, ready
 *       to render as the Music / Sports / Tech / Art and creative sections.
 *       `minimumSelection` states the 3-item rule the screen enforces.
 *
 *
 *       Pass `categoryId` to get one category instead of all four — the
 *       create-hotspot form uses this to fill its Activity Type dropdown once a
 *       category is picked. The response shape is unchanged either way.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: categoryId
 *         schema: { type: string }
 *         description: Return only this category, with its interests nested.
 *     responses:
 *       200:
 *         description: Categories with nested interests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/InterestCatalog'
 *       404:
 *         description: '`categoryId` matches no active category'
 */
router.get('/interests', listInterests);

/**
 * @openapi
 * /catalog/interest-suggestions:
 *   post:
 *     tags: [Catalog]
 *     summary: Suggest an activity the catalog does not have (BE-12)
 *     description: >
 *       "Can't find yours?" - Add Pickleball. Already in the catalog under any
 *       spelling - 200 status exists with the interest. Already suggested by
 *       someone - you join that suggestion. A General card saved with
 *       general.activityPending files this on its own; the app need not call it.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, categoryId]
 *             properties:
 *               name: { type: string, example: Pickleball }
 *               categoryId: { type: string }
 *     responses:
 *       201: { description: "Filed - data: { id, label, categoryId, status: pending }" }
 *       200: { description: "Joined an existing suggestion, or data: { status: exists, interest }" }
 *       404: { description: Category not found }
 *       429: { description: SUGGESTION_LIMIT (20 waiting) }
 * /catalog/interest-suggestions/mine:
 *   get:
 *     tags: [Catalog]
 *     summary: My activity suggestions and what happened to them (BE-12)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: "data: [{ id, label, categoryId, status pending|approved|merged|rejected, interestId, note }]" }
 */
router.post('/interest-suggestions', validate(interestSuggestionSchema), suggestInterest);
router.get('/interest-suggestions/mine', listMySuggestions);

export default router;
