import { Router } from 'express';

import {
  completeOnboarding,
  deleteAvatar,
  getOnboarding,
  skipStep,
  updateBasicInfo,
  getStepData,
  updateInterests,
  updateProfessionalInfo,
  uploadAvatar,
} from '../controllers/onboarding.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { handleUploadErrors, requireFile, uploadImage } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import {
  basicInfoSchema,
  interestsSchema,
  professionalInfoSchema,
  skipStepSchema,
} from '../validators/user.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /users/me/onboarding:
 *   get:
 *     tags: [Onboarding]
 *     summary: Current wizard position
 *     description: >
 *       Resumable state for the 5-step profile creation flow. Every step writes
 *       immediately, so closing the app at step 3 returns you to step 3 rather
 *       than the beginning. The profile row is created on first call.
 *
 *
 *       Carries `summary` — the Setup Complete screen reads it when that screen
 *       is reopened or refreshed (app restart, back from background, deep link).
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wizard state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/OnboardingState'
 */
router.get('/onboarding', getOnboarding);

/**
 * @openapi
 * /users/me/onboarding/steps:
 *   get:
 *     tags: [Onboarding]
 *     summary: Saved data for every step, in one call
 *     description: >
 *       What the **Back** button needs. Fetch this once when the wizard opens and
 *       moving backwards costs no further network calls at all.
 *
 *
 *       Each step carries its own `values`, shaped so they can be dropped
 *       straight back into the form **and** straight back into that step's own
 *       PUT body with no remapping — field names are identical on purpose.
 *
 *
 *       Ids are resolved to labels. Industries, skills and interest categories
 *       are stored as ids on the profile; returning those raw would force the
 *       client to fetch three catalogs and join them by hand just to re-render
 *       chips it already rendered once.
 *
 *
 *       A profile that does not exist yet is **not** an error: every step comes
 *       back `not_started` with empty values, so a fresh signup pressing Back on
 *       step 1 has nothing to special-case.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: All five steps
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AllStepsResponse'
 */
router.get('/onboarding/steps', getStepData);

/**
 * @openapi
 * /users/me/onboarding/steps/{step}:
 *   get:
 *     tags: [Onboarding]
 *     summary: Saved data for one step
 *     description: >
 *       The same payload as one entry of GET /users/me/onboarding/steps. Useful
 *       for a deep link that opens straight into a given step; for a Back button
 *       the all-steps call is cheaper.
 *
 *
 *       **Step 4 returns everything about the identity submission except the scan
 *       itself** — status, country, document type, which sides were sent, the
 *       filename the user picked, sizes, timestamps and the rejection reason.
 *       That is enough for the screen to say "Aadhaar Card · front + back ·
 *       aadhaar-front.jpg · sent 10:42 · rejected: photo was blurry".
 *
 *
 *       The document is deliberately absent. It is the only file in this system
 *       that is never served statically, and the only door to it is an admin
 *       route with a short-lived signed link. A URL returned here would end up in
 *       browser history, logs, crash reports and screenshots — a different blast
 *       radius from an avatar.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: step
 *         required: true
 *         schema: { type: integer, minimum: 1, maximum: 5 }
 *         example: 2
 *         description: '1 photo · 2 basic · 3 professional · 4 identity · 5 interests'
 *     responses:
 *       200:
 *         description: That step's saved data
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StepDataResponse'
 *       400:
 *         description: Step outside 1-5
 */
router.get('/onboarding/steps/:step', getStepData);

/**
 * @openapi
 * /users/me/onboarding/skip:
 *   post:
 *     tags: [Onboarding]
 *     summary: Skip a step
 *     description: >
 *       Only steps 1 (photo), 3 (professional) and 4 (identity) carry a
 *       "Skip for now" button, so only those are accepted here.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [step]
 *             properties:
 *               step: { type: integer, enum: [1, 3, 4], example: 3 }
 *     responses:
 *       200:
 *         description: Step recorded as skipped
 *       400:
 *         description: That step cannot be skipped
 */
router.post('/onboarding/skip', validate(skipStepSchema), skipStep);

/**
 * @openapi
 * /users/me/onboarding/complete:
 *   post:
 *     tags: [Onboarding]
 *     summary: Finish setup
 *     description: >
 *       Requires steps 2 and 5. On failure the response names which steps are
 *       still outstanding so the client knows which screen to return to.
 *
 *
 *       Optional: PUT /users/me/interests already completes setup once steps 2
 *       and 5 are done. Calling this again keeps the original completedAt.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Setup complete, with the Setup Complete screen summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string, example: Setup complete }
 *                 data:
 *                   type: object
 *                   properties:
 *                     onboarding: { type: object }
 *                     profile: { type: object }
 *                     summary: { $ref: '#/components/schemas/OnboardingSummary' }
 *       400:
 *         description: Required steps still incomplete
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/onboarding/complete', completeOnboarding);

/**
 * @openapi
 * /users/me/avatar:
 *   post:
 *     tags: [Onboarding]
 *     summary: Step 1 — upload a profile photo
 *     description: >
 *       multipart/form-data with a single `file` field. JPG, PNG or WebP, max
 *       5MB. Stored under uploads/public/avatars with a readable filename such
 *       as `avatar-aman_sharma-b8c9d0e1-20260816-104512.jpg`.
 *     security:
 *       - bearerAuth: []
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
 *       201:
 *         description: Photo stored, profile and wizard state returned
 *       400:
 *         description: No file, wrong type, or too large
 */
router.post('/avatar', uploadImage, handleUploadErrors, requireFile, uploadAvatar);

/**
 * @openapi
 * /users/me/avatar:
 *   delete:
 *     tags: [Onboarding]
 *     summary: Remove the profile photo
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Photo removed
 *       404:
 *         description: No photo to remove
 */
router.delete('/avatar', deleteAvatar);

/**
 * @openapi
 * /users/me/basic:
 *   put:
 *     tags: [Onboarding]
 *     summary: Step 2 — tell us about you
 *     description: >
 *       Full name and username are required; gender is marked Optional on the
 *       screen. Bio is capped at 140 characters to match the on-screen counter.
 *       Date of birth must put the user at 13 or older.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/BasicInfoRequest'
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: Validation failed
 *       409:
 *         description: "`USERNAME_TAKEN`, or `USERNAME_CHANGE_COOLDOWN` when re-run after onboarding finished and the username changed within 30 days"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UsernameConflictError'
 */
router.put('/basic', validate(basicInfoSchema), updateBasicInfo);

/**
 * @openapi
 * /users/me/professional:
 *   put:
 *     tags: [Onboarding]
 *     summary: Step 3 — professional info
 *     description: >
 *       Industry ids must exist in the catalog. Free-typed skills from the
 *       "+ Add custom" field are recorded in the skill catalog and counted, so
 *       they feed back into future suggestions instead of scattering
 *       near-duplicate strings across profiles.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ProfessionalInfoRequest'
 *     responses:
 *       200:
 *         description: Saved
 *       400:
 *         description: Validation failed, or an industry id does not exist
 */
router.put('/professional', validate(professionalInfoSchema), updateProfessionalInfo);

/**
 * @openapi
 * /users/me/interests:
 *   put:
 *     tags: [Onboarding]
 *     summary: Step 5 — what are you into
 *     description: >
 *       Send interest **category** ids — the values of `categories[].id` from
 *       GET /catalog/interests. Selection is category level: "Music", "Sports",
 *       "Tech". Ids nested under `categories[].interests` are rejected.
 *
 *
 *       At least one is required, enforced server-side rather than trusted to
 *       the client.
 *
 *
 *       **This is the Finish Setup call.** When steps 2 and 5 are both done it
 *       also completes onboarding (sets `onboarding.completedAt`, once) and
 *       returns `summary` for the Setup Complete screen — no separate
 *       POST /onboarding/complete needed. If `onboarding.isComplete` comes back
 *       false, `onboarding.missingSteps` names the required step to send the
 *       user back to.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [interests]
 *             properties:
 *               interests:
 *                 type: array
 *                 minItems: 1
 *                 description: Interest category ids
 *                 items: { type: string, example: '66b1f0c2e1a4f2a1b8c9d0e3' }
 *     responses:
 *       200:
 *         description: Saved, with the Setup Complete screen summary
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     profile: { type: object }
 *                     onboarding: { type: object }
 *                     summary: { $ref: '#/components/schemas/OnboardingSummary' }
 *       400:
 *         description: Empty list, or an id is not an active interest category
 */
router.put('/interests', validate(interestsSchema), updateInterests);

export default router;
