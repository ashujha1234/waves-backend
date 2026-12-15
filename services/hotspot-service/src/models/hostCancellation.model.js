import mongoose from 'mongoose';

/**
 * One host cancelling one of their own hotspots — the ledger behind "if you
 * frequently cancel 3 hotspots, you won't be able to post hotspots for a while".
 *
 * A collection of its own rather than a count read off cancelled hotspots,
 * because a cancelled hotspot can be deleted for good (`DELETE
 * /hotspots/{id}/permanent`). Counting hotspots would let a host cancel three,
 * delete them, and start again at zero. Nothing deletes these rows.
 *
 * `affected` is how many people held a seat when it was cancelled. Only a
 * cancellation that affected somebody counts toward the limit: calling off a
 * hotspot nobody joined costs nobody anything.
 */
const hostCancellationSchema = new mongoose.Schema(
  {
    hostUserId: { type: String, required: true },
    hotspot: { type: mongoose.Schema.Types.ObjectId, ref: 'Hotspot', required: true },
    hotspotName: { type: String, trim: true, default: null },
    cancelledAt: { type: Date, required: true },
    reason: { type: String, default: null },
    affected: { type: Number, default: 0, min: 0 },
    countsTowardLimit: { type: Boolean, required: true },
  },
  { timestamps: true }
);

hostCancellationSchema.index({ hostUserId: 1, countsTowardLimit: 1, cancelledAt: -1 });
// One row per hotspot, so a retried cancel cannot count twice.
hostCancellationSchema.index({ hotspot: 1 }, { unique: true });

export const HostCancellation = mongoose.model('HostCancellation', hostCancellationSchema);
