import mongoose from 'mongoose';

/**
 * Admin console "Suspend hosting" (AD-3). One row per host; `until: null`
 * with `active: true` = "until reviewed". While active, every publishing door
 * answers 403 (utils/cancelLimit.js → assertCanPost), the same doors the
 * cancel limit uses. Drafts stay open; hotspots already published are not
 * touched (cancelling them is a separate admin action).
 */
const hostRestrictionSchema = new mongoose.Schema(
  {
    hostUserId: { type: String, required: true, unique: true },
    active: { type: Boolean, default: true, index: true },
    since: { type: Date, required: true },
    until: { type: Date, default: null },
    reason: { type: String, trim: true, maxlength: 500, default: null },
    by: { type: String, default: null },
    liftedAt: { type: Date, default: null },
    liftedBy: { type: String, default: null },
  },
  { timestamps: true }
);

export const HostRestriction = mongoose.model('HostRestriction', hostRestrictionSchema);

/** The live restriction for a host, or null (an expired one counts as none). */
export const activeRestriction = async (hostUserId, now = new Date()) => {
  const row = await HostRestriction.findOne({ hostUserId: String(hostUserId), active: true }).lean();
  if (!row) return null;
  if (row.until && row.until <= now) return null;
  return row;
};
