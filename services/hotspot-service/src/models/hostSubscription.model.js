import mongoose from 'mongoose';

/**
 * "Notify me for future dates" — one person asking to hear about one host.
 *
 * Per host rather than per hotspot, because what the toggle promises is the
 * *next* hotspot, which does not exist yet. The row is read in exactly one place:
 * publishing, which fans a `hotspot_host_new_hotspot` notification out to every
 * subscriber who is allowed to see the new hotspot.
 *
 * Deleted, not flagged, when switched off — there is nothing about a lapsed
 * subscription worth keeping.
 */
const hostSubscriptionSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    hostUserId: { type: String, required: true, index: true },
    // Where the toggle was flipped, for the host's insights later. Not read yet.
    source: { type: String, default: 'waitlist' },
  },
  { timestamps: true }
);

hostSubscriptionSchema.index({ userId: 1, hostUserId: 1 }, { unique: true });

export const HostSubscription = mongoose.model('HostSubscription', hostSubscriptionSchema);
