import mongoose from 'mongoose';

/**
 * Admin console moderation of an account (AD-3).
 *
 * `AccountModeration` — one row per user the chum team has acted on: strikes
 * and the current state as the console shows it. The rules themselves live
 * where they bite: a hosting suspension in hotspot-service (HostRestriction,
 * checked on every publish), a ban in auth-service (sign-in refused). This row
 * mirrors them for the Users list so it needs no cross-service call per row.
 *
 * `ModerationEvent` — the "Moderation history" timeline on User Detail.
 * Append-only by convention; the audit log is the permanent record.
 */
export const MODERATION_EVENT_KINDS = ['warning', 'strike', 'hosting_suspended', 'banned', 'restored', 'note', 'cards_suspended', 'cards_allowed'];

const accountModerationSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    strikes: { type: Number, default: 0, min: 0 },
    lastWarnedAt: { type: Date, default: null },
    // Hosting suspension mirror: `hostingSuspended` + `hostingUntil` (null = until reviewed).
    hostingSuspended: { type: Boolean, default: false, index: true },
    hostingSince: { type: Date, default: null },
    hostingUntil: { type: Date, default: null },
    banned: { type: Boolean, default: false, index: true },
    bannedAt: { type: Date, default: null },
    banReason: { type: String, trim: true, maxlength: 500, default: null },
    // AD-11: no new card may go live (publish, publish a draft, restore from
    // archive) while set. Cards already live stay. Checked in card.controller.
    cardsSuspended: { type: Boolean, default: false, index: true },
    cardsSince: { type: Date, default: null },
    cardsReason: { type: String, trim: true, maxlength: 500, default: null },
  },
  { timestamps: true }
);

export const AccountModeration = mongoose.model('AccountModeration', accountModerationSchema);

const moderationEventSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    kind: { type: String, enum: MODERATION_EVENT_KINDS, required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    reason: { type: String, trim: true, maxlength: 1000, default: null },
    by: { id: String, adminRole: String },
    meta: mongoose.Schema.Types.Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
moderationEventSchema.index({ userId: 1, createdAt: -1 });

export const ModerationEvent = mongoose.model('ModerationEvent', moderationEventSchema);

/** Is a hosting suspension in force right now (an ended one is not)? */
export const hostingSuspendedNow = (row, now = new Date()) =>
  Boolean(row?.hostingSuspended && (!row.hostingUntil || row.hostingUntil > now));
