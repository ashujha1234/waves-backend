import mongoose from 'mongoose';

/**
 * Card activity by day (BE-11): one row per card per India day.
 *
 * `views` is people, not taps: each viewer counts once a day however often
 * they open it. `scans` likewise for camera scans (QR, hotspot check-in). `via`
 * splits the views by how the card was reached, for "Where people saw it".
 * Owner opens and web-page visits are not here (see cardScan.model.js).
 *
 * Kept about 13 months — Card activity reads 7 or 30 days, and the all-time
 * totals on a card come from these rows too.
 */
export const STAT_DAY_KEEP_MS = 400 * 24 * 60 * 60 * 1000;

const viaCounts = new mongoose.Schema(
  {
    qr: { type: Number, default: 0 },
    link: { type: Number, default: 0 },
    nearby: { type: Number, default: 0 },
    hotspot: { type: Number, default: 0 },
    saved: { type: Number, default: 0 },
    checkin: { type: Number, default: 0 },
    chat: { type: Number, default: 0 },
  },
  { _id: false }
);

const cardStatDaySchema = new mongoose.Schema(
  {
    slug: { type: String, required: true },
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', default: null },
    teamMemberId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    ownerId: { type: String, required: true, index: true },
    // "2026-12-03", in India time.
    day: { type: String, required: true },
    views: { type: Number, default: 0 },
    scans: { type: Number, default: 0 },
    via: { type: viaCounts, default: () => ({}) },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false }
);

cardStatDaySchema.index({ slug: 1, day: 1 }, { unique: true });
cardStatDaySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const CardStatDay = mongoose.model('CardStatDay', cardStatDaySchema);

const IST_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
/** "2026-12-03" for a moment, in India time. */
export const dayKey = (date = new Date()) => IST_DAY.format(date);
