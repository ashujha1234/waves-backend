import { Router } from 'express';

import {
  deleteNotification,
  getPreferences,
  getUnreadCount,
  listNotifications,
  markAllRead,
  markRead,
  updatePreferences,
} from '../controllers/notification.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { markReadSchema, preferencesPatchSchema } from '../validators/notification.validator.js';

const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /notifications:
 *   get:
 *     tags: [Notifications]
 *     summary: My notifications
 *     description: >
 *       Newest first, cursor paginated on `createdAt`.
 *
 *
 *       Rows may be **grouped**: `groupCount` above 1 means several of the same
 *       kind of event collapsed into one row, with up to three names in
 *       `groupActors` so the client can render "Rahul, Priya and 3 others liked
 *       your post". Grouping only ever collapses *unread* rows — once you have
 *       seen a row, the next like is genuinely new information and gets its own.
 *
 *
 *       `actor` and `subject` are snapshots taken when the event happened, not
 *       live lookups. That means a notification list costs no cross-service calls
 *       at all, and a notification stays readable after the post it points at is
 *       deleted — which is honest, since "Rahul liked your post" was true when it
 *       happened. `deepLink` is where tapping it should go.
 *
 *
 *       **Chips.** `?category=` filters by the row's `category`. The design's chips
 *       are All (no parameter), Hotspots, Cards and Chat. There is **no Payments
 *       chip**, so `category=hotspots` also returns `payments` rows ("Payment
 *       received · ₹200" belongs next to the join request it came from);
 *       `category=payments` narrows to money alone. `social` (likes, comments,
 *       connections) and `account` (KYC, security alerts) have no chip and show
 *       under All only. `?category=` and `?type=` together are an AND.
 *
 *
 *       **Today / Yesterday** headers are grouped by the client from `createdAt`,
 *       in the device's timezone. A grouped row's `createdAt` is its latest event.
 *
 *
 *       **Empty** (the "You're all caught up" screen) is the same envelope with
 *       `notifications: []` and `nextCursor: null` — never a 404.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: unread
 *         schema: { type: string, enum: ['true'] }
 *         description: Narrow to what has not been seen
 *       - in: query
 *         name: category
 *         schema: { $ref: '#/components/schemas/NotificationCategoryFilter' }
 *         description: A chip. hotspots includes payments.
 *       - in: query
 *         name: type
 *         schema: { type: string, example: hotspot_join_request }
 *         description: Filter to one notification type. ANDed with category.
 *       - in: query
 *         name: cursor
 *         schema: { type: string, format: date-time }
 *         description: nextCursor from the previous page
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 50, default: 20 }
 *     responses:
 *       200:
 *         description: A page of notifications
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/NotificationPage'
 *       400:
 *         description: Unknown category, a non-string type, a bad cursor, page sent, or a malformed limit
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Missing or invalid token
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/', listNotifications);

/**
 * @openapi
 * /notifications/unread-count:
 *   get:
 *     tags: [Notifications]
 *     summary: The red dot on the bell
 *     description: >
 *       Counting stops at `cap` (default 99). Past that the screen shows "99+"
 *       anyway, so counting exactly is work nobody sees — and on a busy account
 *       the difference between an indexed count of 99 and one of 40,000 is real.
 *       `hasMore` tells the client to render the "+".
 *
 *
 *       `unread` is narrowed by `?category=` / `?type=` when sent (same meaning as
 *       on the list). `byCategory` always carries a capped count for every
 *       category filter, so the chips can show their own dots from one call —
 *       `byCategory.hotspots` includes payments, exactly as the chip does.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: category
 *         schema: { $ref: '#/components/schemas/NotificationCategoryFilter' }
 *       - in: query
 *         name: type
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Unread count
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/UnreadCountResponse' }
 *       400:
 *         description: Unknown category, or a non-string type
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Missing or invalid token
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/unread-count', getUnreadCount);

/**
 * @openapi
 * /notifications/preferences:
 *   get:
 *     tags: [Notification preferences]
 *     summary: Settings → Notifications
 *     description: >
 *       Every switch on the screen. Defaults until the first change (all on except
 *       Group activity; not paused) — reading never writes a row.
 *
 *
 *       In-app only, so a switch that is off means that kind of notification is
 *       **not created** — it is not hidden, and turning it back on does not reveal
 *       what happened in between. "Pause all" stops everything non-critical;
 *       security alerts always get through. Which switch governs which type is
 *       listed in the service description.
 *
 *
 *       The three chat switches are stored, but chat-backend does not send through
 *       this service yet, so today they change nothing. `cardScanned` governs
 *       `card_scanned`, sent by user-service since 3 Dec 2026 (BE-10).
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current preferences
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/NotificationPreferencesResponse' }
 *       401:
 *         description: Missing or invalid token
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *   patch:
 *     tags: [Notification preferences]
 *     summary: Flip any subset of the switches
 *     description: >
 *       Partial. Booleans only, at least one key, and an unknown key is a 400
 *       rather than a silent no-op. Answers with the full, updated set. Applies
 *       from the next notification on.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/NotificationPreferencesPatch' }
 *           example: { groupActivity: true, paused: false }
 *     responses:
 *       200:
 *         description: Updated preferences
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/NotificationPreferencesResponse' }
 *       400:
 *         description: Empty body, a non-boolean value, or an unknown key
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       401:
 *         description: Missing or invalid token
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/preferences', getPreferences);
router.patch('/preferences', validate(preferencesPatchSchema), updatePreferences);

/**
 * @openapi
 * /notifications/read:
 *   post:
 *     tags: [Notifications]
 *     summary: Mark specific notifications read
 *     description: >
 *       Scoped to the caller — an id from somebody else's list is silently
 *       skipped rather than marked, so `marked` can be lower than the number of
 *       ids sent.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids]
 *             properties:
 *               ids:
 *                 type: array
 *                 items: { type: string }
 *                 maxItems: 200
 *     responses:
 *       200:
 *         description: How many were actually marked
 *       400:
 *         description: No valid ids supplied
 */
router.post('/read', validate(markReadSchema), markRead);

/**
 * @openapi
 * /notifications/read-all:
 *   post:
 *     tags: [Notifications]
 *     summary: Mark everything read
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: How many were marked
 */
router.post('/read-all', markAllRead);

/**
 * @openapi
 * /notifications/{id}:
 *   delete:
 *     tags: [Notifications]
 *     summary: Dismiss one notification
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Dismissed
 *       404:
 *         description: Not found, or not yours
 */
router.delete('/:id', deleteNotification);

export default router;
