import mongoose from 'mongoose';

/**
 * `expired` is the approval that ran out of clock.
 *
 * A hold lapsing is not the host changing their mind, so it was tempting to leave
 * the row saying `approved` and derive the expiry from the participant. That is
 * what this used to do, and it meant the host's Approved tab, the attendee's
 * outbox and the request row itself each re-derived the same fact from a second
 * collection — and the raw status, read on its own, described a seat that had
 * already gone back in the pool.
 *
 * Stamped once, where the seat is released. `decidedAt` and `decidedBy` stay
 * untouched: the host did approve, and the record of that is not what expired.
 */
export const JOIN_REQUEST_STATUSES = ['pending', 'approved', 'declined', 'withdrawn', 'expired'];

/**
 * Someone asking to be let in, when the hotspot's join mode is `approval`.
 *
 * A separate collection rather than a `pending` participant row, and the reason
 * is capacity. A participant record means "this person has a spot"; a request
 * means "this person would like one". Folding the two together would force every
 * capacity check to filter by status, and the day one of them forgot to, a
 * hotspot would report itself full on the strength of requests nobody had
 * approved.
 *
 * Declined rows are kept rather than deleted. The host's list needs to stop
 * showing them, which `status` does — but deleting would let the same person
 * re-ask immediately and repeatedly, and the unique index below is what makes a
 * decline stick.
 */
const joinRequestSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    hostUserId: {
      type: String,
      required: true,
      // Denormalised from the hotspot so the host's cross-hotspot inbox —
      // "3 join requests waiting across 2 hotspots" — is one indexed query
      // instead of "find my hotspots, then find requests on any of them".
      index: true,
    },
    userId: { type: String, required: true, index: true },

    /**
     * The note on the request card: "Played 5-a-side for years, happy to bring
     * a ball."
     *
     * Optional, and short on purpose. It exists to help a host decide, not to be
     * a message thread — anything longer belongs in a conversation after the
     * approval.
     */
    message: { type: String, trim: true, maxlength: 280, default: null },

    status: { type: String, enum: JOIN_REQUEST_STATUSES, default: 'pending', index: true },
    decidedAt: { type: Date, default: null },
    decidedBy: { type: String, default: null },

    // Snapshot, for the same reason the participant row keeps one: the request
    // card renders without a per-row cross-service lookup.
    displayName: { type: String, trim: true, default: null },
    username: { type: String, trim: true, default: null },
    avatarUrl: { type: String, default: null },
    // "12 mutuals" on the card. Computed once, at request time, from
    // user-service — it is a decision aid, not a live figure.
    mutualConnections: { type: Number, default: 0, min: 0 },
    source: { type: String, default: 'direct' },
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

// One request per person per hotspot, ever. Re-asking after a decline is a
// conversation to have with the host, not a button to press again.
joinRequestSchema.index({ hotspot: 1, userId: 1 }, { unique: true });
// The host's inbox: everything waiting on me, oldest first.
joinRequestSchema.index({ hostUserId: 1, status: 1, createdAt: 1 });

export const JoinRequest = mongoose.model('JoinRequest', joinRequestSchema);
