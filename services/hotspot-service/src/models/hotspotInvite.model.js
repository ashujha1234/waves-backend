import mongoose from 'mongoose';

export const INVITE_STATUSES = ['sent', 'accepted', 'declined'];

/**
 * "Send 4 invites" from the invite screen.
 *
 * Stored rather than fired and forgotten, for two reasons. The host needs to know
 * who they already asked, so the picker can stop offering the same six people
 * every time it opens. And the insights screen attributes 9% of joins to "Direct
 * invite", which is only answerable if the invite that led to the join is still
 * on record.
 */
const hotspotInviteSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    invitedBy: { type: String, required: true, index: true },
    invitedUserId: { type: String, required: true, index: true },
    status: { type: String, enum: INVITE_STATUSES, default: 'sent' },
    respondedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Re-inviting the same person is a no-op, not a second row. Without this, tapping
// Send twice would double-count the invite source in insights.
hotspotInviteSchema.index({ hotspot: 1, invitedUserId: 1 }, { unique: true });

export const HotspotInvite = mongoose.model('HotspotInvite', hotspotInviteSchema);
