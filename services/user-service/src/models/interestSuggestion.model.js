import mongoose from 'mongoose';

/**
 * "Can't find yours?" (BE-12) — an activity someone typed because the catalog
 * did not have it ("Add Pickleball"). Their card shows it straight away
 * (`general.activityPending`); others get it in the catalog once a reviewer
 * approves it.
 *
 * One open row per name per category: a second person suggesting "pickle ball"
 * joins the first row (`requestedBy`) rather than adding another, so the queue
 * can sort by how many asked.
 *
 * approved — a new Interest was created (`interestId`)
 * merged   — it was the same as an existing Interest (`interestId`)
 * rejected — not added (`note` says why)
 */
export const SUGGESTION_STATUSES = ['pending', 'approved', 'merged', 'rejected'];
export const MAX_OPEN_SUGGESTIONS_PER_USER = 20;

const interestSuggestionSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 60 },
    // Name folded for matching: "Pickle-Ball " → "pickleball".
    key: { type: String, required: true },
    categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'InterestCategory', required: true },
    requestedBy: { type: [String], default: [] },
    requests: { type: Number, default: 0 },
    status: { type: String, enum: SUGGESTION_STATUSES, default: 'pending', index: true },
    interestId: { type: mongoose.Schema.Types.ObjectId, ref: 'Interest', default: null },
    note: { type: String, trim: true, maxlength: 300, default: null },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    // AD-13 console: what a decision changed, so it can be undone.
    //   settledCards     — cards moved onto the activity: their values before
    //   createdInterest  — approve made a new catalog activity
    //   mergedIntoSuggestion / addedRequesters — merged into another request
    console: {
      type: new mongoose.Schema(
        {
          settledCards: { type: [mongoose.Schema.Types.Mixed], default: [] },
          createdInterest: { type: Boolean, default: false },
          mergedIntoSuggestion: { type: mongoose.Schema.Types.ObjectId, default: null },
          addedRequesters: { type: [String], default: [] },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        delete ret.key;
        delete ret.console;
        return ret;
      },
    },
  }
);

interestSuggestionSchema.index(
  { key: 1, categoryId: 1 },
  { unique: true, name: 'one_open_suggestion', partialFilterExpression: { status: 'pending' } }
);
interestSuggestionSchema.index({ requestedBy: 1, status: 1 });

export const InterestSuggestion = mongoose.model('InterestSuggestion', interestSuggestionSchema);

/** "Pickle-Ball " / "pickle ball" / "PICKLEBALL" → "pickleball". */
export const suggestionKey = (name) =>
  String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '');
