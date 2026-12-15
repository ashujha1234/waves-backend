import mongoose from 'mongoose';

export const CONNECTION_STATUSES = ['pending', 'accepted'];

/**
 * One row per connection, stored once rather than twice.
 *
 * A connection is mutual, so a naive design writes two rows — A→B and B→A — and
 * then has to keep them in step. Instead the pair is stored with the ids sorted,
 * so (A,B) and (B,A) are the same row and the unique index alone prevents
 * duplicates. `requestedBy` remembers who asked, which is what the incoming and
 * outgoing request lists are built from.
 *
 * Whether a connect lands as `pending` or `accepted` depends on the *target's*
 * profile visibility, decided in the controller:
 *
 *   target public   -> accepted immediately
 *   target private  -> pending until they approve
 */
const connectionSchema = new mongoose.Schema(
  {
    // Sorted pair — userA is always the lexicographically smaller id.
    userA: { type: String, required: true, index: true },
    userB: { type: String, required: true, index: true },

    requestedBy: { type: String, required: true },
    status: { type: String, enum: CONNECTION_STATUSES, required: true, index: true },
    acceptedAt: Date,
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

connectionSchema.index({ userA: 1, userB: 1 }, { unique: true });
// The request inbox, and the connection list.
connectionSchema.index({ status: 1, userA: 1 });
connectionSchema.index({ status: 1, userB: 1 });

/** Canonical order for a pair, so the same two people always hit the same row. */
export const pairKey = (one, two) => {
  const [userA, userB] = [String(one), String(two)].sort();
  return { userA, userB };
};

/** The other person in a row, from a given viewer's perspective. */
connectionSchema.methods.otherThan = function otherThan(userId) {
  return String(this.userA) === String(userId) ? this.userB : this.userA;
};

export const Connection = mongoose.model('Connection', connectionSchema);
