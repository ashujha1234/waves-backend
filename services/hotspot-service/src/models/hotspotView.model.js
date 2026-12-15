import mongoose from 'mongoose';

export const VIEW_STAGES = ['saw', 'openedDetails'];

/**
 * One row per person per hotspot per funnel stage, and its only job is
 * deduplication.
 *
 * The insights funnel reads "842 saw the hotspot, 216 opened details". Those are
 * people, not taps — a host scrolling their own listing past it twenty times
 * must not read as twenty views, and neither must a client that re-fires on
 * every re-render. The counters on the hotspot move only when the upsert here
 * reports that a row was actually created.
 *
 * Rows expire after 90 days. Keeping them forever would grow without bound for
 * the sake of deduplicating a view against a hotspot that has long since
 * happened, and the counters they guard are already permanent.
 */
const hotspotViewSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    userId: { type: String, required: true },
    stage: { type: String, enum: VIEW_STAGES, required: true },
    source: { type: String, default: 'direct' },
    createdAt: { type: Date, default: Date.now, expires: '90d' },
  },
  { versionKey: false }
);

hotspotViewSchema.index({ hotspot: 1, userId: 1, stage: 1 }, { unique: true });

export const HotspotView = mongoose.model('HotspotView', hotspotViewSchema);
