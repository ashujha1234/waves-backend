import mongoose from 'mongoose';

/**
 * Who opened a card (BE-10): one row per card per signed-in viewer.
 *
 * Drives the `card_scanned` notification — at most one per viewer per card per
 * 24 hours (`notifiedAt`), however often they open it — and the scan / view
 * numbers on Card activity (BE-11). Web page visits (/c, no account) are not
 * here: they have no viewer, and link previewers would inflate them.
 */
export const CARD_SCAN_VIA = ['qr', 'link', 'nearby', 'hotspot', 'saved', 'checkin', 'chat'];
export const CARD_SCAN_NOTIFY_EVERY_MS = 24 * 60 * 60 * 1000;

const cardScanSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true },
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', default: null, index: true },
    teamMemberId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    // The person on the card (owner, or the member on a team card).
    ownerId: { type: String, required: true, index: true },
    viewerId: { type: String, required: true, index: true },
    // How they opened it the last time.
    via: { type: String, enum: CARD_SCAN_VIA, default: 'link' },
    count: { type: Number, default: 0 },
    // How many of those were a camera scan (qr / hotspot check-in).
    scans: { type: Number, default: 0 },
    firstAt: { type: Date, default: Date.now },
    lastAt: { type: Date, default: Date.now },
    notifiedAt: { type: Date, default: null },
    // BE-11: the last India day this viewer was counted as a view / a scan.
    viewDay: { type: String, default: null },
    scanDay: { type: String, default: null },
  },
  { timestamps: false }
);

cardScanSchema.index({ slug: 1, viewerId: 1 }, { unique: true });

export const CardScan = mongoose.model('CardScan', cardScanSchema);
