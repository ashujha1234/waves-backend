import mongoose from 'mongoose';

/**
 * The "What went well" chips on the Rate & Review screen, in the order shown.
 *
 * A fixed list rather than free tags: the value of a chip is that it can be
 * counted — "Well organised · 12" — and free text cannot. Labels ride on
 * `GET /hotspots/{id}/reviews` so the app never hard-codes them.
 */
export const REVIEW_HIGHLIGHTS = [
  { key: 'well_organised', label: 'Well organised' },
  { key: 'started_on_time', label: 'Started on time' },
  { key: 'friendly_crowd', label: 'Friendly crowd' },
  { key: 'good_venue', label: 'Good venue' },
  { key: 'worth_the_price', label: 'Worth the price' },
];
export const REVIEW_HIGHLIGHT_KEYS = REVIEW_HIGHLIGHTS.map((h) => h.key);

/**
 * "4.8 from 12 reviews" on a completed hotspot.
 *
 * Only someone who was checked in may write one, which is enforced in the
 * controller rather than here — the rule needs the participant row, and a schema
 * validator that reaches into another collection is a rule hidden where nobody
 * looks for it.
 */
const reviewSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    hostUserId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, trim: true, maxlength: 500, default: null },
    highlights: { type: [{ type: String, enum: REVIEW_HIGHLIGHT_KEYS }], default: [] },
    /**
     * "Rate the host" — a separate score from the hotspot's. The event can be
     * great and the host late, or the reverse, and one number loses which.
     * Optional: the design lets somebody leave it blank.
     */
    hostRating: { type: Number, min: 1, max: 5, default: null },
    /**
     * "Post anonymously". The name is still stored — one review per person is
     * enforced on `userId`, and support needs to know who wrote what — it is only
     * withheld from everybody else on the way out. See `toPublicReview`.
     */
    anonymous: { type: Boolean, default: false },
    /**
     * The author deleted their account (POST /internal/users/:userId/account-deleted).
     *
     * The review stays — it is part of the hotspot's record and its rating — but
     * it reads as "Deleted user" to everybody: the name, handle and photo
     * snapshots are scrubbed in the same write and `userId` is withheld on the
     * way out, like an anonymous review. `userId` itself is kept on the row so
     * the one-review-per-person index and support still work.
     */
    authorDeleted: { type: Boolean, default: false },

    // Snapshot, so the review list renders without a per-row lookup.
    displayName: { type: String, trim: true, default: null },
    username: { type: String, trim: true, default: null },
    avatarUrl: { type: String, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One review per person per hotspot — editable, not repeatable.
reviewSchema.index({ hotspot: 1, userId: 1 }, { unique: true });

export const Review = mongoose.model('Review', reviewSchema);
