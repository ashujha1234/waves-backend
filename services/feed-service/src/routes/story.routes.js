import { Router } from 'express';

import {
  createStory,
  deleteStory,
  getStory,
  listMyStories,
  listStoryFeed,
  listStoryViewers,
  listUserStories,
  toggleStoryLike,
  viewStory,
} from '../controllers/story.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { handleUploadErrors, uploadStoryMedia } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import { createStorySchema, storyLikeSchema } from '../validators/story.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /stories:
 *   post:
 *     tags: [Stories]
 *     summary: Post a story
 *     description: >
 *       The "Post" button on the story editor. One file — a photo or a video.
 *
 *
 *       Any text the user added with the `Aa` button is expected to be **burned
 *       into the image by the client** before upload, so one flattened file
 *       arrives. `caption` is a plain-text copy for accessibility, not something
 *       the server draws.
 *
 *
 *       Stories are **connections-only, always**. There is no visibility
 *       parameter: the rule is a constant rather than a setting, so it cannot be
 *       misconfigured and there is no state in which a story is public. If
 *       something should reach strangers, POST /posts is the right endpoint —
 *       permanent, categorised, and it appears in interest feeds and search.
 *
 *
 *       Expires after `STORY_TTL_HOURS` (default 24).
 *
 *
 *       **Limits.** One file, at most `STORY_MAX_BYTES` (default 50 MB) — larger
 *       answers 400 "File is too large". A video may run at most
 *       `STORY_VIDEO_MAX_SECONDS` (default 15); a longer clip is stored, measured,
 *       deleted, and answered with a 400 naming its length. The file field must
 *       be called `file`.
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
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: JPG, PNG, WebP, MP4, MOV or WebM
 *               caption: { type: string, maxLength: 280 }
 *               locationName: { type: string, example: South Mumbai }
 *               lat: { type: number, example: 18.9388 }
 *               lng: { type: number, example: 72.8354 }
 *     responses:
 *       201:
 *         description: Posted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryEnvelope'
 *       400:
 *         description: No file, unsupported type, file over 50 MB, or a clip over 15 seconds
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/', uploadStoryMedia, handleUploadErrors, validate(createStorySchema), createStory);

/**
 * @openapi
 * /stories/feed:
 *   get:
 *     tags: [Stories]
 *     summary: The story row on the home screen
 *     description: >
 *       Grouped by author, because the row renders one circle per person rather
 *       than one per story.
 *
 *
 *       `hasUnseen` is what colours each ring — without it a client cannot tell a
 *       watched circle from an unwatched one, which is the whole point of the row.
 *       Rings with something unseen come first, then most recent.
 *
 *
 *       The viewer's own stories come back separately as `mine`, so the client can
 *       draw its own ring around the `Add` circle without hunting for itself in
 *       the list.
 *
 *
 *       `isEmpty` is stated plainly: a brand-new account is connected to nobody,
 *       so the row should collapse to just the `Add` circle rather than render an
 *       empty strip.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Rings for the row
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryFeedResponse'
 */
router.get('/feed', listStoryFeed);

/**
 * @openapi
 * /stories/me:
 *   get:
 *     tags: [Stories]
 *     summary: My own live stories
 *     description: Carries `viewCount`, which nobody but the author is shown.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: My stories, oldest first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MyStoriesResponse'
 */
router.get('/me', listMyStories);

/**
 * @openapi
 * /stories/users/{userId}:
 *   get:
 *     tags: [Stories]
 *     summary: One person's live stories
 *     description: >
 *       Tapping a circle. Answers **404 for a non-connection**, not 403 — whether
 *       someone has a story running is not a stranger's business, and confirming
 *       it would leak that they are active right now.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Their stories, oldest first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UserStoriesResponse'
 *       404:
 *         description: Not connected, or they have none running
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/users/:userId', listUserStories);

/**
 * @openapi
 * /stories/{id}:
 *   get:
 *     tags: [Stories]
 *     summary: One story
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The story
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryEnvelope'
 *       404:
 *         description: Expired, deleted, or not visible to this viewer
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *   delete:
 *     tags: [Stories]
 *     summary: Delete my story early
 *     description: Removes the row and its files. Author only.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Deleted — no body
 *       403:
 *         description: Not your story
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such story
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id', getStory);
router.delete('/:id', deleteStory);

/**
 * @openapi
 * /stories/{id}/view:
 *   post:
 *     tags: [Stories]
 *     summary: Mark a story watched
 *     description: >
 *       Turns the ring grey and feeds the author's viewer list. Counted **once
 *       per viewer**, guarded by a unique index on (story, viewer), so re-watching
 *       cannot inflate the number. The author's own views never count.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Recorded, and whether this call added to the count
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryViewResponse'
 *       404:
 *         description: Expired, deleted, or not a story you can see
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/view', viewStory);

/**
 * @openapi
 * /stories/{id}/like:
 *   post:
 *     tags: [Stories]
 *     summary: Like or unlike a story — the heart in the viewer
 *     description: >
 *       One endpoint for both directions, the same contract as
 *       POST /posts/{id}/like. Send the state the heart should end in:
 *       `{ "like": true }` likes, `{ "like": false }` un-likes.
 *
 *
 *       Idempotent — a unique index on (story, liker) means a double tap cannot
 *       inflate the count, and `changed: false` says it was already in that
 *       state. Render the heart from `liked`.
 *
 *
 *       The count is **not** returned: like `viewCount`, only the author sees
 *       `likeCount` (on their own story and in GET /stories/{id}/viewers). Your
 *       own story cannot be liked — 400. The author gets one grouped bell row
 *       per story.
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
 *             required: [like]
 *             properties:
 *               like: { type: boolean, description: true to like, false to unlike }
 *     responses:
 *       200:
 *         description: Current like state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryLikeResponse'
 *       400:
 *         description: like missing, or your own story
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Expired, deleted, or not a story you can see
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/:id/like', validate(storyLikeSchema), toggleStoryLike);

/**
 * @openapi
 * /stories/{id}/viewers:
 *   get:
 *     tags: [Stories]
 *     summary: Who watched my story
 *     description: Author only. 403 for anyone else, including connections.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Viewers, most recent first
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/StoryViewersResponse'
 *       403:
 *         description: Not your story
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Expired or deleted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/:id/viewers', listStoryViewers);

export default router;
