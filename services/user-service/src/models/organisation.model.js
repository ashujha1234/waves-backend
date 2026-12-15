import mongoose from 'mongoose';

/**
 * AD-12 Organisations — what the console team decided about a work-email
 * domain. A company page itself is still made from badges (BE-13); a row here
 * exists only once the team touched the domain:
 *
 * - `name`        the page's name, set by the team (else the most common
 *                 company typed on the cards)
 * - `blocked`     taken down: no codes for this domain, no page, badges off
 *                 (kept in `heldBadges` so unblock can put them back)
 * - `mergedInto`  this domain counts toward another page (one company, two
 *                 domains)
 */
const heldBadgeSchema = new mongoose.Schema(
  {
    cardId: { type: mongoose.Schema.Types.ObjectId, required: true },
    userId: { type: String, required: true },
    badge: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { _id: false }
);

const organisationSchema = new mongoose.Schema(
  {
    domain: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, trim: true, maxlength: 80, default: null },
    nameSetBy: { type: String, default: null },
    blocked: {
      type: new mongoose.Schema(
        {
          at: { type: Date, required: true },
          by: { type: String, default: null },
          reason: { type: String, maxlength: 300, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    heldBadges: { type: [heldBadgeSchema], default: [] },
    mergedInto: { type: String, lowercase: true, default: null, index: true },
    mergedAt: { type: Date, default: null },
    mergedBy: { type: String, default: null },
    // A domain the lookalike check flags (gmall.com) that the team checked and allowed.
    lookalikeOk: { type: Boolean, default: false },
  },
  { timestamps: true }
);

export const Organisation = mongoose.model('Organisation', organisationSchema);
