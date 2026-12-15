import { z } from 'zod';

import { PREFERENCE_DEFAULTS } from '../config/notificationCatalog.js';
import { NOTIFICATION_TYPES } from '../models/notification.model.js';

/**
 * The ingest contract.
 *
 * Strict about the type, loose about the copy. `actor` and `subject` are
 * snapshots the emitting service assembles — this service has no way to validate
 * that "Rahul Mehta" is really Rahul's name, and pretending otherwise would mean
 * calling user-service on every write for no gain.
 */
export const ingestSchema = z.object({
  userId: z.string().min(1, 'userId is required'),
  type: z.enum(NOTIFICATION_TYPES),
  actor: z
    .object({
      userId: z.string().nullish(),
      displayName: z.string().trim().max(120).nullish(),
      username: z.string().trim().max(60).nullish(),
      avatarUrl: z.string().trim().max(500).nullish(),
    })
    .nullish(),
  subject: z
    .object({
      // payout_account: hotspot-service's payout notices were a 400 without it (2 Nov 2026);
      // card: card_scanned and the other card_* types from user-service.
      kind: z.enum(['post', 'comment', 'story', 'hotspot', 'connection', 'conversation', 'payout_account', 'card']).nullish(),
      id: z.string().nullish(),
      preview: z.string().trim().max(160).nullish(),
      imageUrl: z.string().trim().max(500).nullish(),
    })
    .nullish(),
  deepLink: z.string().trim().max(300).nullish(),
  /**
   * Extra facts the row's copy needs (26 Oct, D6): amount + currency for a
   * payment, startsAt / when / venue / startsIn for a hotspot, groupName for a
   * chat. Flat, small, display-only — never used to decide anything.
   */
  meta: z
    .record(z.union([z.string().max(200), z.number(), z.boolean(), z.null()]))
    .refine((m) => Object.keys(m).length <= 12, 'at most 12 meta keys')
    .nullish(),
  // Omit or send null to always create a new row; supply to collapse repeats.
  groupKey: z.string().trim().max(200).nullish(),
});

/**
 * POST /internal/notifications/retract — take back rows for an event that was
 * undone (a connect request withdrawn or declined). Matches on recipient, type
 * and subject id; read or unread alike.
 */
export const retractSchema = z.object({
  userId: z.string().min(1, 'userId is required'),
  type: z.enum(NOTIFICATION_TYPES),
  subjectId: z.string().min(1, 'subjectId is required'),
});

/**
 * POST /internal/notifications/resolve — stamp rows whose event was settled (a
 * connect request accepted) so the app stops offering Accept / Decline on them.
 * Same match as retract; the row stays as history.
 */
export const resolveSchema = retractSchema.extend({
  // approved / declined: a group join request settled by an admin (24 Nov 2026).
  state: z.enum(['accepted', 'approved', 'declined']),
});

export const markReadSchema = z.object({
  ids: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid notification id')).min(1).max(200),
});

/**
 * PATCH /notifications/preferences — any subset of the switches, booleans only.
 *
 * Strict, so a misspelt key (`joinRequest`) is a 400 rather than a 200 that
 * changed nothing; a client that thinks it muted something when it did not is
 * the worse failure. Empty is refused for the same reason.
 */
export const preferencesPatchSchema = z
  .object(Object.fromEntries(Object.keys(PREFERENCE_DEFAULTS).map((key) => [key, z.boolean().optional()])))
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'Send at least one preference to change' });

// --- phone push (chat slice 9) ------------------------------------------------

/** PUT /notifications/devices */
export const deviceSchema = z.object({
  token: z.string().trim().min(10).max(4096),
  platform: z.enum(['android', 'ios']),
  // apns_voip: the iOS PushKit token, used only to ring for calls.
  provider: z.enum(['fcm', 'apns_voip']).default('fcm'),
  appVersion: z.string().trim().max(40).optional(),
});

/** POST /internal/push. FCM data values must be strings. */
export const pushSchema = z.object({
  userIds: z.array(z.string().trim().min(1).max(64)).min(1).max(1000),
  data: z.record(z.string().max(1000)).refine((d) => Object.keys(d).length <= 30, 'at most 30 keys'),
  kind: z.enum(['call', 'alert', 'data']).default('data'),
  ttlSeconds: z.number().int().min(0).max(28 * 24 * 3600).default(60),
  collapseKey: z.string().trim().max(100).nullable().optional(),
});
