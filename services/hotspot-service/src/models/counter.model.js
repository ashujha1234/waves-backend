import mongoose from 'mongoose';

/**
 * Monotonic counters, one document per sequence.
 *
 * Exists for the support ticket reference ("SP-2291"). An ObjectId is unique but
 * is not something a person reads out on the phone or types into a reply; a
 * short number is. `$inc` with `upsert` is atomic, so two tickets filed in the
 * same millisecond still get different numbers.
 */
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false }
);

export const Counter = mongoose.model('Counter', counterSchema);

/**
 * The next value of a sequence. `start` is where a brand-new sequence begins —
 * the first call returns `start + 1`.
 */
export const nextSequence = async (name, start = 0) => {
  // Two steps so `start` applies only on insert: $setOnInsert and $inc may not
  // touch the same path in one update.
  try {
    await Counter.updateOne({ _id: name }, { $setOnInsert: { seq: start } }, { upsert: true });
  } catch (error) {
    // Two first-ever calls racing: the loser's upsert hits the _id index. The
    // document exists either way, which is all this step is for.
    if (error?.code !== 11000) throw error;
  }
  const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { new: true });
  return doc.seq;
};
