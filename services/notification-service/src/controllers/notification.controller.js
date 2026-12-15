import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { CATEGORY_FILTERS, categoryOf, mutedBy, typeConditionFor } from '../config/notificationCatalog.js';
import { Device } from '../models/device.model.js';
import { Notification } from '../models/notification.model.js';
import {
  NotificationPreference,
  loadPreferences,
  toPreferenceJson,
} from '../models/notificationPreference.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { pushToUsers } from '../services/push.js';
import { pushText } from '../services/pushText.js';
import { pageMeta, readCursorPage } from '../utils/pagination.js';

const toJson = (row) => {
  const json = typeof row.toJSON === 'function' ? row.toJSON() : { ...row };
  return {
    id: String(json.id ?? json._id),
    type: json.type,
    // Which chip and icon it belongs to. Derived, not stored, so remapping a type
    // in notificationCatalog.js re-files every existing row too.
    category: categoryOf(json.type),
    actor: json.actor?.userId ? json.actor : null,
    // Security alerts carry only a preview ("Two-step verification was turned
    // off") and no kind — keep it, or the row has no words.
    subject: json.subject?.kind || json.subject?.preview ? json.subject : null,
    deepLink: json.deepLink ?? null,
    meta: json.meta ?? null,
    isRead: Boolean(json.readAt),
    readAt: json.readAt ?? null,
    // 1 means "no grouping happened", which the client can ignore.
    groupCount: json.groupCount ?? 1,
    eventCount: json.eventCount ?? 1,
    groupActors: json.groupActors ?? [],
    createdAt: json.createdAt,
  };
};

// --- ingest (internal) ------------------------------------------------------

/**
 * Types whose phone push the emitting service already sends itself — pushing
 * here as well would ring twice. chat-service sends the "Call back" reminder
 * with call details the app needs to dial.
 */
const PUSHED_ELSEWHERE = new Set(['chat_call_reminder']);

/**
 * D3 (26 Oct): every row written to the bell also goes to the person's phones
 * as a visible alert. Fire and forget, after the row exists, and only for rows
 * that passed the preferences check — a muted type never reaches here. One
 * collapse key per row, so a grouped "and 3 others" replaces the earlier alert
 * instead of stacking. No devices or no FCM key simply sends nothing.
 */
const sendPush = (row) => {
  if (PUSHED_ELSEWHERE.has(row.type)) return;
  const { title, body } = pushText(row);
  pushToUsers({
    userIds: [row.userId],
    kind: 'alert',
    ttlSeconds: 24 * 3600,
    collapseKey: `n:${row._id}`,
    data: {
      type: `notification.${row.type}`,
      notificationId: String(row._id),
      category: categoryOf(row.type),
      deepLink: row.deepLink ?? '',
      title,
      body: body ?? '',
    },
  }).catch((error) => logger.warn(`Push for ${row.type} failed:`, error.message));
};

/**
 * Writes a notification. Called by another service, never by a client.
 *
 * **Never fails the caller's operation.** A like that succeeded must not report
 * failure because a notification could not be written — the notification is a
 * side effect, not part of the transaction. So this answers 200 even on a
 * self-notification skip, and callers are built to ignore the result entirely.
 *
 * Two things it refuses to do:
 *
 *   1. **Notify someone about their own action.** Liking your own post should not
 *      light up your own bell. Checked here rather than in every caller, because
 *      four services would each have to remember.
 *   2. **Insert a duplicate when grouping applies.** If an unread row already
 *      exists with the same `groupKey`, its count is incremented instead, so
 *      "5 people liked your post" is one row. Grouping only collapses *unread*
 *      rows: once you have seen it, the next like is genuinely new information.
 */
export const ingest = asyncHandler(async (req, res) => {
  const { userId, type, actor, subject, deepLink, groupKey, meta } = req.body;

  if (actor?.userId && String(actor.userId) === String(userId)) {
    return res.status(200).json({
      success: true,
      data: { created: false, reason: 'self_notification' },
    });
  }

  /**
   * Settings → Notifications. In-app only, so a switched-off type is simply not
   * written — and that includes not bumping an existing grouped row. Critical
   * types (security alerts) skip this check entirely; see CRITICAL_TYPES.
   *
   * Still a 200: the caller did nothing wrong, and the three notify() clients
   * only look at `response.ok`, so a mute must not read as a failure to them.
   */
  const muted = mutedBy(type, await loadPreferences(userId));
  if (muted) {
    return res.status(200).json({
      success: true,
      data: { created: false, reason: 'muted_by_preference', mutedBy: muted },
    });
  }

  if (groupKey) {
    /**
     * A pipeline update, so the whole thing is one atomic operation and the
     * count is always consistent with the set it is derived from.
     *
     * The count is the number of **distinct actors**, not the number of calls.
     * Someone who unlikes and likes again has not become two people, and a row
     * saying "3 people liked your post" when two did is simply wrong. Where
     * there is no actor to dedupe by — a system notification — it falls back to
     * a plain increment, because repeats there really are separate events.
     */
    const stages = actor?.userId
      ? [
          {
            $set: {
              groupActorIds: { $setUnion: [{ $ifNull: ['$groupActorIds', []] }, [String(actor.userId)]] },
              // Names are for display only and capped, so they are unioned
              // separately from the ids the count comes from.
              groupActors: {
                $slice: [
                  {
                    $setUnion: [
                      { $ifNull: ['$groupActors', []] },
                      actor.displayName ? [actor.displayName] : [],
                    ],
                  },
                  env.notification.maxGroupActors,
                ],
              },
              // Bubbles the row back to the top — the newest like is what makes
              // it worth looking at again.
              createdAt: new Date(),
              eventCount: { $add: [{ $ifNull: ['$eventCount', 1] }, 1] },
              ...(meta ? { meta: { $literal: meta } } : {}),
              // A chat row shows the newest message, not the first one.
              ...(String(type).startsWith('chat_') && subject ? { subject: { $literal: subject } } : {}),
            },
          },
          { $set: { groupCount: { $max: [{ $size: '$groupActorIds' }, 1] } } },
        ]
      : [
          {
            $set: {
              groupCount: { $add: [{ $ifNull: ['$groupCount', 1] }, 1] },
              eventCount: { $add: [{ $ifNull: ['$eventCount', 1] }, 1] },
              createdAt: new Date(),
              ...(meta ? { meta: { $literal: meta } } : {}),
              // A chat row shows the newest message, not the first one.
              ...(String(type).startsWith('chat_') && subject ? { subject: { $literal: subject } } : {}),
            },
          },
        ];

    const existing = await Notification.findOneAndUpdate(
      { userId, groupKey, readAt: null },
      stages,
      { new: true }
    );

    if (existing) {
      sendPush(existing);
      return res.status(200).json({
        success: true,
        data: {
          created: false,
          grouped: true,
          id: String(existing._id),
          groupCount: existing.groupCount,
        },
      });
    }
  }

  const notification = await Notification.create({
    userId,
    type,
    actor: actor ?? {},
    subject: subject ?? {},
    deepLink: deepLink ?? null,
    meta: meta ?? null,
    groupKey: groupKey ?? null,
    groupActors: actor?.displayName ? [actor.displayName] : [],
    groupActorIds: actor?.userId ? [String(actor.userId)] : [],
    expiresAt: Notification.expiryFromNow(),
  });

  logger.info(`${type} -> ${userId}`);
  sendPush(notification);

  res.status(201).json({
    success: true,
    data: { created: true, id: String(notification._id) },
  });
});

// --- read paths -------------------------------------------------------------

/**
 * `?category=` and `?type=` as one Mongo filter on `type`. Both together are an
 * AND — `?category=chat&type=post_liked` is an honest empty page, not an error.
 *
 * `type` must be a plain string: Express turns `?type[$ne]=x` into an object,
 * and passing that straight into the filter is an operator injection.
 */
const typeFilter = (query) => {
  const conditions = [];

  if (query.category !== undefined) {
    if (typeof query.category !== 'string' || !CATEGORY_FILTERS[query.category]) {
      const allowed = Object.keys(CATEGORY_FILTERS).join(', ');
      throw new ApiError(400, `category: must be one of ${allowed}`, { category: `must be one of ${allowed}` });
    }
    conditions.push(typeConditionFor(query.category));
  }

  if (query.type !== undefined && query.type !== '') {
    if (typeof query.type !== 'string') {
      throw new ApiError(400, 'type: must be a single notification type', { type: 'must be a string' });
    }
    conditions.push(query.type);
  }

  if (!conditions.length) return {};
  if (conditions.length === 1) return { type: conditions[0] };
  return { $and: conditions.map((condition) => ({ type: condition })) };
};

/**
 * The notification screen. Newest first, cursor paginated on createdAt.
 *
 * The "Today / Yesterday" headers are the client's job: every row carries
 * `createdAt`, and only the device knows the viewer's timezone and what "today"
 * means there. An empty result is the same envelope with `notifications: []`
 * and `nextCursor: null` — that is the "You're all caught up" screen.
 *
 * `?unread=true` narrows to what has not been seen, which is what a badge tap
 * usually wants to open.
 */
export const listNotifications = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const limit = q.limit;

  const filter = { userId: req.user.id };
  if (req.query.unread === 'true') filter.readAt = null;
  Object.assign(filter, typeFilter(req.query));

  if (req.query.cursor) {
    const cursor = new Date(req.query.cursor);
    if (Number.isNaN(cursor.getTime())) throw new ApiError(400, 'Invalid cursor.');
    filter.createdAt = { $lt: cursor };
  }

  const rows = await Notification.find(filter)
    .sort({ createdAt: -1 })
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  res.status(200).json({
    success: true,
    data: {
      notifications: page.map(toJson),
      nextCursor: hasMore ? page[page.length - 1].createdAt.toISOString() : null,
      ...pageMeta(q),
    },
  });
});

/**
 * The red dot on the bell.
 *
 * Counting stops at the badge cap. Past that the screen shows "99+" anyway, so
 * counting exactly is work nobody sees — and on a busy account the difference
 * between an indexed count of 99 and one of 40,000 is real.
 */
export const getUnreadCount = asyncHandler(async (req, res) => {
  const cap = env.notification.badgeCap;
  const capped = (filter) =>
    Notification.countDocuments({ userId: req.user.id, readAt: null, ...filter }).limit(cap + 1);
  const shape = (count) => ({ unread: Math.min(count, cap), hasMore: count > cap });

  /**
   * One capped count per category filter, in parallel. Each stops at cap + 1 on
   * the { userId, readAt, type } index, so the eight of them together cost less
   * than one exact count on a busy account — which is what a $group over every
   * unread row would amount to.
   */
  const keys = Object.keys(CATEGORY_FILTERS);
  const [count, ...perCategory] = await Promise.all([
    capped(typeFilter(req.query)),
    ...keys.map((key) => capped({ type: typeConditionFor(key) })),
  ]);

  res.status(200).json({
    success: true,
    data: {
      ...shape(count),
      cap,
      ...(req.query.category ? { category: req.query.category } : {}),
      byCategory: Object.fromEntries(keys.map((key, i) => [key, shape(perCategory[i])])),
    },
  });
});

// --- preferences ------------------------------------------------------------

/**
 * Settings → Notifications. Defaults until the first change — no row is
 * written just for looking.
 */
export const getPreferences = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await loadPreferences(req.user.id) });
});

/**
 * Flip any subset of the switches. Applies from the next notification on —
 * nothing already in the list is hidden or revealed.
 */
export const updatePreferences = asyncHandler(async (req, res) => {
  const row = await NotificationPreference.findOneAndUpdate(
    { userId: req.user.id },
    { $set: req.body },
    { new: true, upsert: true, setDefaultsOnInsert: true, lean: true }
  );

  res.status(200).json({ success: true, data: toPreferenceJson(row) });
});

/** Internal read of somebody's switches, for a service that wants to check first. */
export const getUserPreferences = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await loadPreferences(req.params.userId) });
});

// --- write paths ------------------------------------------------------------

/** Marks specific notifications read — what opening one should do. */
export const markRead = asyncHandler(async (req, res) => {
  const ids = (req.body.ids ?? []).filter((id) => mongoose.isValidObjectId(id));
  if (!ids.length) throw new ApiError(400, 'Send at least one notification id.');

  const result = await Notification.updateMany(
    // Scoped to the caller: an id from someone else's list must not be markable.
    { _id: { $in: ids }, userId: req.user.id, readAt: null },
    { $set: { readAt: new Date() } }
  );

  res.status(200).json({ success: true, data: { marked: result.modifiedCount } });
});

/** "Mark all as read". */
export const markAllRead = asyncHandler(async (req, res) => {
  const result = await Notification.updateMany(
    { userId: req.user.id, readAt: null },
    { $set: { readAt: new Date() } }
  );

  res.status(200).json({ success: true, data: { marked: result.modifiedCount } });
});

export const deleteNotification = asyncHandler(async (req, res) => {
  const removed = await Notification.findOneAndDelete({
    _id: req.params.id,
    userId: req.user.id,
  });

  if (!removed) throw new ApiError(404, 'Notification not found.');
  res.status(204).send();
});

/**
 * Takes back the rows for an event that no longer stands — "Riya wants to
 * connect" after Riya withdrew. Internal, like ingest. Idempotent: nothing to
 * remove is still a 200.
 */
export const retract = asyncHandler(async (req, res) => {
  const { userId, type, subjectId } = req.body;
  const result = await Notification.deleteMany({ userId, type, 'subject.id': subjectId });
  res.status(200).json({ success: true, data: { removed: result.deletedCount } });
});

/**
 * Marks the rows for an event that was settled — "Riya wants to connect" after
 * the request was accepted — with meta.state, so reopening the bell shows
 * "Connected" instead of Accept / Decline. Internal, like retract. Idempotent.
 *
 * A pipeline update because meta is null on most rows, and $set on "meta.state"
 * cannot create a field inside null.
 */
export const resolve = asyncHandler(async (req, res) => {
  const { userId, type, subjectId, state } = req.body;
  const result = await Notification.updateMany({ userId, type, 'subject.id': subjectId }, [
    { $set: { meta: { $mergeObjects: [{ $ifNull: ['$meta', {}] }, { state: { $literal: state } }] } } },
  ]);
  res.status(200).json({ success: true, data: { resolved: result.modifiedCount } });
});

/**
 * Removes every notification for an account, called when the account is deleted.
 * Internal, like ingest.
 */
export const purgeUser = asyncHandler(async (req, res) => {
  const [result, prefs, devices] = await Promise.all([
    Notification.deleteMany({ userId: req.params.userId }),
    // Their Settings → Notifications row goes too — nothing of a deleted
    // account should outlive it here.
    NotificationPreference.deleteOne({ userId: req.params.userId }),
    // And their phones' push tokens.
    Device.deleteMany({ userId: req.params.userId }),
  ]);
  res.status(200).json({
    success: true,
    data: {
      removed: result.deletedCount,
      preferencesRemoved: prefs.deletedCount > 0,
      devicesRemoved: devices.deletedCount,
    },
  });
});
