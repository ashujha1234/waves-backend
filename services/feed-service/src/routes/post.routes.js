import { Router } from 'express';

import {
  countUserPosts,
  createPost,
  deletePost,
  getPost,
  getPostByShareCode,
  listExplore,
  listFeed,
  listUserPosts,
  searchPosts,
  updatePost,
} from '../controllers/post.controller.js';
import {
  listPostLikes,
  listSaved,
  recordView,
  reportPost,
  togglePostLike,
  togglePostSave,
} from '../controllers/engagement.controller.js';
import {
  createComment,
  listComments,
} from '../controllers/comment.controller.js';
import {
  hidePost,
  listMuted,
  muteAuthor,
  unhidePost,
  unmuteAuthor,
} from '../controllers/feedMute.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { optionalAuthenticate } from '../middlewares/optionalAuthenticate.js';
import {
  enforcePerTypeLimits,
  handleUploadErrors,
  uploadPostMedia,
} from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import { createCommentSchema } from '../validators/comment.validator.js';
import {
  createPostSchema,
  likeToggleSchema,
  reportSchema,
  saveToggleSchema,
  updatePostSchema,
} from '../validators/post.validator.js';

const router = Router();

/**
 * @openapi
 * /posts/by-code/{shareCode}:
 *   get:
 *     tags: [Share]
 *     summary: Open a shared post link
 *     description: >
 *       The target of the share arrow. Authentication is **optional** — a link
 *       pasted into a chat has to open for someone who is not signed in, which
 *       is the whole point of a share link.
 *
 *
 *       An unauthenticated viewer only ever reaches a `public` post by a public
 *       account. A signed-in viewer additionally sees a `connections` post if
 *       they are connected to the author. Everything else answers **404, not
 *       403** — confirming that a post exists is itself the thing being
 *       protected, so probing share codes reveals nothing.
 *
 *
 *       The code is random, not derived from the post id, so the sequence cannot
 *       be walked.
 *     security:
 *       - bearerAuth: []
 *       - {}
 *     parameters:
 *       - in: path
 *         name: shareCode
 *         required: true
 *         schema: { type: string }
 *         example: k7Fq2mXb9dR
 *     responses:
 *       200:
 *         description: The post
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PostEnvelope'
 *       404:
 *         description: No such post, or not visible to this viewer
 */
router.get('/by-code/:shareCode', optionalAuthenticate, getPostByShareCode);

// Everything below needs a signed-in account.
router.use(authenticate);

/**
 * @openapi
 * /posts:
 *   post:
 *     tags: [Posts]
 *     summary: Create a post
 *     description: >
 *       Screen "Create post". One multipart call carries the text, the options
 *       and every file — there is no separate upload step and no draft state.
 *
 *
 *       **Visibility.** `public`, `connections` or `private`. A private profile
 *       cannot choose `public`; the request is refused with 400 rather than
 *       silently downgraded, because a client that thinks it published publicly
 *       would be lying to its user. When `visibility` is omitted the widest
 *       option the author is allowed gets used — `public` for a public profile,
 *       `connections` for a private one.
 *
 *
 *       **Media.** Images and video in a field named `media`. Video posters are
 *       extracted server-side with ffmpeg; if extraction fails the post is still
 *       created with `posterUrl: null`, because losing the post would be worse
 *       than losing the thumbnail. Video duration is checked after the upload
 *       lands — it cannot be measured from the bytes in flight — and an
 *       over-long clip is rejected and deleted.
 *
 *
 *       A post needs text, or a file, or both. Empty is refused.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               body:
 *                 type: string
 *                 description: The "What's on your mind?" text
 *                 example: Just wrapped an incredible rooftop session in South Mumbai.
 *               media:
 *                 type: array
 *                 items: { type: string, format: binary }
 *                 description: JPG, PNG, WebP, MP4, MOV or WebM
 *               visibility:
 *                 type: string
 *                 enum: [public, connections, private]
 *               categoryId:
 *                 type: string
 *                 description: An interest **category** id from GET /catalog/interests
 *               locationName:
 *                 type: string
 *                 example: South Mumbai
 *               lat: { type: number, example: 18.9388 }
 *               lng: { type: number, example: 72.8354 }
 *               taggedUserIds:
 *                 type: string
 *                 description: >
 *                   Comma-separated, a JSON array, or repeated fields. At most 30.
 *                   Each tagged person who can open the post gets a `post_tagged`
 *                   notification — nobody on an Only-me (`private`) post, and only
 *                   connections on a `connections` post. Ids that match no profile
 *                   are kept on the post but notify nobody and never appear in
 *                   `taggedUsers`.
 *     responses:
 *       201:
 *         description: Created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PostEnvelope'
 *       400:
 *         description: Empty post, public visibility on a private profile, bad file, or video too long
 *   get:
 *     tags: [Posts]
 *     summary: The Posts tab
 *     description: >
 *       Three sources in one chronological stream:
 *
 *
 *       1. **your own posts**, whatever their visibility
 *
 *       2. **your connections' posts**, when they are `public` or `connections` —
 *          never `private`
 *
 *       3. **public posts by people you are not connected to**, whose category is
 *          one of the interest categories you picked at step 5
 *
 *
 *       That third source is why every card carries `connectionState`: some of
 *       these authors are strangers whose post simply matched an interest, so the
 *       Connect button has real work to do here. It reads `none`, `connected`,
 *       `requested` (you asked them) or `awaiting_your_approval` (they asked you),
 *       resolved from one cached lookup for the whole page rather than a call per
 *       card.
 *
 *
 *       With no interests picked, the third source is simply absent — the feed is
 *       you and your connections.
 *
 *
 *       `?category=` narrows all three, which is what the All / Music / Sports /
 *       Art chips do. It is a filter layered on top of the audience rules, never a
 *       way around them.
 *
 *
 *       Cursor paginated on (createdAt, id) rather than page numbers — a feed
 *       gains rows while it is being read, and `skip` would repeat or drop posts
 *       as that happens.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: nextCursor from the previous page
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *         description: Interest category id — the All / Music / Sports / Art chips
 *     responses:
 *       200:
 *         description: A page of posts
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/FeedPage'
 */
router.post(
  '/',
  uploadPostMedia,
  handleUploadErrors,
  enforcePerTypeLimits,
  validate(createPostSchema),
  createPost
);
router.get('/', listFeed);

/**
 * @openapi
 * /posts/explore:
 *   get:
 *     tags: [Posts]
 *     summary: The Explore grid
 *     description: >
 *       **Trending** public posts by people you are **not** connected to, media
 *       only.
 *
 *
 *       Ranked by score, not recency — Explore is for discovery, and the newest
 *       thing posted is not the most worth discovering. Your own posts and your
 *       connections' are excluded because they already have a home in the Posts
 *       tab; a discovery grid that repeats what you just scrolled past discovers
 *       nothing.
 *
 *
 *       The score is `log10(engagement) + createdAtSeconds / 45000`, where
 *       engagement weights a comment (4) above a like (3) above a save (2) above
 *       a view (0.25) — writing a comment costs more than scrolling past. `log10`
 *       stops one runaway post owning the grid: the first ten likes move it as
 *       much as the next ninety. The age term is fixed at creation rather than
 *       decayed at read time, which is what makes the score indexable and the
 *       cursor stable; only posts from the last `trendingWindowDays` are ranked,
 *       so a months-old hit cannot sit at the top forever.
 *
 *
 *       `?sort=recent` gives the plain chronological ordering instead — useful
 *       when a ranking looks wrong and you want to see what is actually there.
 *
 *
 *       Each tile carries its counters in `stats`, `viewerState` for whether you
 *       have already liked or saved it, and `author` — username, avatar and the
 *       ✓ badge. That is what lets the full-screen viewer open on "100k views"
 *       with the like button filled in and the author's name in place, instead of
 *       fetching the post again and correcting itself a moment later. There is no
 *       share count: sharing is a link, not an event this service records.
 *
 *
 *       `connectionState` says what the Connect button should read. It is never
 *       `connected` here — Explore excludes people you are already connected to,
 *       so a "following" flag would be false on every tile.
 *
 *
 *       The author cards cost **one** call to user-service for the whole page,
 *       not one per tile, and an outage there leaves the name and avatar null
 *       rather than failing the grid.
 *
 *
 *       The cursor matches whichever sort is in play, so that viewer keeps
 *       swiping through the list the grid showed.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [trending, recent], default: trending }
 *       - in: query
 *         name: category
 *         schema: { type: string }
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [image, video] }
 *     responses:
 *       200:
 *         description: Grid tiles
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ExplorePage'
 */
router.get('/explore', listExplore);

/**
 * @openapi
 * /posts/search:
 *   get:
 *     tags: [Posts]
 *     summary: Search post text
 *     description: >
 *       The header magnifier, post half. People come from
 *       `GET /users/search` on user-service.
 *
 *
 *       Results are limited to what the viewer could already read — their own
 *       posts, their connections' non-private posts, and public posts by public
 *       accounts. Without that clause search would become a way to read posts
 *       the feed correctly hides.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema: { type: string, minLength: 2 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: Matching posts
 *       400:
 *         description: Query shorter than 2 characters
 */
router.get('/search', searchPosts);

/**
 * @openapi
 * /posts/saved:
 *   get:
 *     tags: [Engagement]
 *     summary: My bookmarks
 *     description: >
 *       Posts saved with the bookmark icon. A post that has since been taken
 *       down, or whose author made it private, drops out of this list rather
 *       than appearing as a broken row — the visibility check runs here too.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200:
 *         description: Saved posts
 */
router.get('/saved', listSaved);

/**
 * @openapi
 * /posts/me:
 *   get:
 *     tags: [Posts]
 *     summary: My own posts — the profile grid, without needing your own id
 *     description: >
 *       Identical to `GET /posts/user/{userId}` with your own id, and shares its
 *       controller — this route exists only so a client does not have to already
 *       know its own id to ask for its own posts, the same convenience
 *       `/users/me/connections` offers over `/users/{userId}/connections`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: A page of your own posts, every visibility included
 */
router.get('/me', listUserPosts);

/**
 * @openapi
 * /posts/me/count:
 *   get:
 *     tags: [Posts]
 *     summary: How many posts I have
 *     description: Identical to `GET /posts/user/{userId}/count` with your own id.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The count
 */
router.get('/me/count', countUserPosts);

/**
 * @openapi
 * /posts/user/{userId}:
 *   get:
 *     tags: [Posts]
 *     summary: One person's posts
 *     description: >
 *       The profile grid. A stranger sees nothing at all from a private account;
 *       a connection also sees `connections` posts; you see everything of your
 *       own including `private`. Your own posts read just as well from here as
 *       from `GET /posts/me` — same controller, same rules — `/me` exists only
 *       for the case where the client does not already have its own id handy.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: A page of posts
 */
router.get('/user/:userId', listUserPosts);

/**
 * @openapi
 * /posts/user/{userId}/count:
 *   get:
 *     tags: [Posts]
 *     summary: How many posts this person has
 *     description: >
 *       The "24 Posts" figure in the profile stats bar. Counted under the same
 *       visibility rules the list applies, so the number never promises more than
 *       the grid beneath it can show.
 *
 *
 *       Its own endpoint because `/posts/user/{userId}` is cursor-paginated on
 *       purpose — a feed does not know how many pages it has, and adding a count
 *       to every page fetch would pay for something nobody reads twice.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The count
 */
router.get('/user/:userId/count', countUserPosts);

/**
 * @openapi
 * /posts/{id}:
 *   get:
 *     tags: [Posts]
 *     summary: One post
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The post
 *       404:
 *         description: No such post, or not visible to this viewer
 *   patch:
 *     tags: [Posts]
 *     summary: Edit a post
 *     description: >
 *       Text, visibility, category and location. **Media cannot be changed** —
 *       swapping the photo under a post that already carries likes and comments
 *       would misrepresent what people responded to. Delete and re-post instead.
 *
 *
 *       Changing visibility re-reads the author's profile setting, so a profile
 *       that went private since the post was written cannot be used to make it
 *       public.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               body: { type: string }
 *               visibility: { type: string, enum: [public, connections, private] }
 *               categoryId: { type: string, nullable: true }
 *               locationName: { type: string, nullable: true }
 *     responses:
 *       200:
 *         description: Updated
 *       400:
 *         description: Public visibility requested by a private profile
 *       403:
 *         description: Not your post
 *   delete:
 *     tags: [Posts]
 *     summary: Delete a post
 *     description: >
 *       A real delete, files included, along with its comments, likes, saves and
 *       views. Admin takedowns are the soft path — those keep the row for the
 *       audit trail.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Deleted
 *       403:
 *         description: Not your post
 */
/**
 * @openapi
 * /posts/muted:
 *   get:
 *     tags: [Posts]
 *     summary: People I muted (post options → "Mute <name>")
 *     description: Newest first, up to 200. Each row { userId, profile, mutedAt }.
 *     responses:
 *       200: { description: "data: { users[] }" }
 * /posts/muted/{userId}:
 *   post:
 *     tags: [Posts]
 *     summary: Mute a person — their posts and stories leave my feed, Explore and story row
 *     description: >
 *       Private to me; they are not told and stay connected. Their profile still
 *       shows their posts. Idempotent.
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, muted: true, changed }" }
 *       400: { description: Muting yourself, or a bad id }
 *   delete:
 *     tags: [Posts]
 *     summary: Unmute
 *     parameters:
 *       - { in: path, name: userId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { userId, muted: false, changed }" }
 */
router.get('/muted', listMuted);
router.post('/muted/:userId', muteAuthor);
router.delete('/muted/:userId', unmuteAuthor);

router.get('/:id', getPost);
router.patch('/:id', validate(updatePostSchema), updatePost);
router.delete('/:id', deletePost);

/**
 * @openapi
 * /posts/{id}/not-interested:
 *   post:
 *     tags: [Posts]
 *     summary: Not interested — hide this post from my Posts and Explore tabs
 *     description: Private to me. Idempotent. Own post → 400.
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { postId, hidden: true, changed }" }
 *       400: { description: Own post }
 *       404: { description: Post missing or not visible }
 *   delete:
 *     tags: [Posts]
 *     summary: Undo Not interested
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { postId, hidden: false, changed }" }
 */
router.post('/:id/not-interested', hidePost);
router.delete('/:id/not-interested', unhidePost);

/**
 * @openapi
 * /posts/{id}/like:
 *   post:
 *     tags: [Engagement]
 *     summary: Like or unlike a post
 *     description: >
 *       One endpoint for both directions — send the state the heart should end
 *       up in. `{ "like": true }` likes, `{ "like": false }` un-likes. There is
 *       no DELETE half.
 *
 *
 *       Idempotent. A unique index on (post, user) decides whether this tap is
 *       the first one, and the counter moves only when a row was actually
 *       created or removed — so a double tap cannot inflate the count.
 *       `changed: false` means it was already in that state. Render the button
 *       from `liked` and `likes` in the response.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [like]
 *             properties:
 *               like:
 *                 type: boolean
 *                 description: true to like, false to unlike
 *     responses:
 *       200:
 *         description: Current like state
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/LikeResponse'
 */
router.post('/:id/like', validate(likeToggleSchema), togglePostLike);

/**
 * @openapi
 * /posts/{id}/likes:
 *   get:
 *     tags: [Engagement]
 *     summary: Who liked this post
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Profile cards
 */
router.get('/:id/likes', listPostLikes);

/**
 * @openapi
 * /posts/{id}/save:
 *   post:
 *     tags: [Engagement]
 *     summary: Bookmark or un-bookmark a post
 *     description: >
 *       Same shape as the like toggle: `{ "save": true }` bookmarks,
 *       `{ "save": false }` removes the bookmark. There is no DELETE half.
 *       Idempotent — `changed: false` means it was already in that state.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [save]
 *             properties:
 *               save:
 *                 type: boolean
 *                 description: true to save, false to unsave
 *     responses:
 *       200:
 *         description: Current save state
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     saved: { type: boolean }
 *                     changed:
 *                       type: boolean
 *                       description: false when it was already in that state
 */
router.post('/:id/save', validate(saveToggleSchema), togglePostSave);

/**
 * @openapi
 * /posts/{id}/view:
 *   post:
 *     tags: [Engagement]
 *     summary: Record a view
 *     description: >
 *       Feeds the "▶ 100k views" label. Counted **once per viewer**, not per
 *       playback: a number meaning 100k distinct people means something, while
 *       counting replays would let one person inflate it by scrolling back and
 *       forth.
 *
 *
 *       The author's own views never count. Viewers arriving through a share
 *       link without signing in are not counted either — there is no id to
 *       deduplicate them by.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Current view count, and whether this call added to it
 */
router.post('/:id/view', recordView);

/**
 * @openapi
 * /posts/{id}/report:
 *   post:
 *     tags: [Moderation]
 *     summary: Report a post
 *     description: >
 *       The ⋮ menu. Reporting the same post twice is a no-op rather than a 409 —
 *       the intent is already recorded, and an error would just look broken.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 enum: [spam, harassment, nudity, violence, hate_speech, misinformation, other]
 *               note: { type: string, maxLength: 500 }
 *     responses:
 *       201:
 *         description: Reported
 *       200:
 *         description: Already reported by you
 */
router.post('/:id/report', validate(reportSchema), reportPost);

/**
 * @openapi
 * /posts/{id}/comments:
 *   get:
 *     tags: [Comments]
 *     summary: Comments on a post, with reply previews
 *     description: >
 *       Top-level comments, newest first. Each one carries a `replies` array —
 *       the first `repliesLimit` replies under it, oldest first, because a
 *       thread reads forwards even though the list above it reads backwards.
 *
 *
 *       The previews are a preview, not the thread. `hasMoreReplies` says
 *       whether `/comments/{commentId}/replies` has more to give; hang "View all
 *       14 replies" off that and call the other endpoint when it is tapped,
 *       passing the row's `repliesCursor` so the thread continues from where the
 *       preview stopped. `repliesLimit=0` skips the previews altogether.
 *
 *
 *       `total` is the "Comments (N)" figure and counts replies as well;
 *       `topLevelTotal` is what `pages` was computed from.
 *
 *
 *       **Two ways to page, and `nextCursor` in both.** `page` + `limit` is the
 *       original offset paging the design's numbered sheet uses. `cursor` +
 *       `limit` is keyset paging on the same sort, and it is the stable one — a
 *       comment posted while somebody is reading shifts every offset by one, so
 *       page 2 can repeat or skip a row. Sending both is a **400**; they
 *       disagree about where the page starts.
 *
 *
 *       `nextCursor` comes back either way, so a screen can open on `page=1` and
 *       use cursors from there on. `null` means this was the last page.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         description: Offset paging. Omit it when sending `cursor`.
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: cursor
 *         description: >
 *           Keyset paging — the `nextCursor` from the previous response. Stable
 *           under new comments, unlike `page`. Cannot be combined with `page`.
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: repliesLimit
 *         description: >
 *           Replies embedded under each comment. Clamped to 10, never refused;
 *           0 returns empty `replies` arrays.
 *         schema: { type: integer, minimum: 0, maximum: 10, default: 3 }
 *     responses:
 *       200:
 *         description: Comments
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CommentPage'
 *   post:
 *     tags: [Comments]
 *     summary: Comment, or reply to a comment
 *     description: >
 *       Same endpoint for both — `parentId` decides. Depth is capped at one
 *       level: replying to a reply is refused rather than silently re-parented,
 *       because the screen has nowhere to draw a third level.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [body]
 *             properties:
 *               body: { type: string, maxLength: 1000, example: Awesome workout routine }
 *               parentId:
 *                 type: string
 *                 description: Set to reply to that comment; omit for a top-level comment
 *     responses:
 *       201:
 *         description: Posted
 *       400:
 *         description: Empty body, or an attempt to nest a reply under a reply
 *       404:
 *         description: Post or parent comment not found
 */
router.get('/:id/comments', listComments);
router.post('/:id/comments', validate(createCommentSchema), createComment);

export default router;
