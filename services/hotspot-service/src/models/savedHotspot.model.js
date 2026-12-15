import mongoose from 'mongoose';

/** The bookmark icon in the detail header. */
const savedHotspotSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    userId: { type: String, required: true, index: true },
  },
  { timestamps: true }
);

savedHotspotSchema.index({ hotspot: 1, userId: 1 }, { unique: true });

export const SavedHotspot = mongoose.model('SavedHotspot', savedHotspotSchema);
