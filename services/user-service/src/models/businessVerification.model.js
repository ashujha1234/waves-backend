import mongoose from 'mongoose';

/**
 * One Business-card check request (BE-6), for the admin review queue.
 *
 * The app's check is deliberately light — "Show us the business online": the
 * business name, its phone, and one public page (Instagram, Google Maps,
 * Justdial) where both can be seen. No documents. A person opens the page and
 * approves it, or sends it back with a note ("The phone number on your page
 * doesn't match…").
 *
 * Every submission is its own row, so the queue and the history stay honest;
 * the card's `businessCheck` carries only what the card needs to show.
 */
export const BUSINESS_REQUEST_STATUSES = ['pending', 'approved', 'needs_changes', 'superseded', 'closed'];

// Valid for a year from the day a person checked it (app: businessValidUntil).
export const BUSINESS_CHECK_VALID_MS = 365 * 24 * 60 * 60 * 1000;

const businessVerificationSchema = new mongoose.Schema(
  {
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', required: true, index: true },
    userId: { type: String, required: true, index: true },
    businessName: { type: String, required: true, trim: true, maxlength: 80 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    link: { type: String, required: true, trim: true, maxlength: 300 },
    // Why this request exists: the owner sent it, it is the yearly re-check, or
    // the card's business name changed and the old approval no longer applies.
    reason: { type: String, enum: ['first', 'recheck', 'rename'], default: 'first' },
    status: { type: String, enum: BUSINESS_REQUEST_STATUSES, default: 'pending', index: true },
    note: { type: String, trim: true, maxlength: 500, default: null },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: String, default: null },
    // "Remind me 30 days before" the yearly re-check — stored for the reminder job.
    recheckReminder: { type: Boolean, default: true },

    // AD-10 console: `byConsole` = the team made this row itself (re-approve or
    // remove a badge on a due re-check, no owner submission); `newPageRequestedAt`
    // = asked for another public page (Waiting until the owner sends one);
    // `cardCheckBefore` = the card's businessCheck before the decision, for undo.
    console: {
      type: new mongoose.Schema(
        {
          byConsole: { type: Boolean, default: false },
          kind: { type: String, default: null },
          newPageRequestedAt: { type: Date, default: null },
          cardCheckBefore: { type: mongoose.Schema.Types.Mixed, default: null },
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
        ret.cardId = String(ret.cardId);
        delete ret._id;
        delete ret.__v;
        delete ret.console;
        return ret;
      },
    },
  }
);
businessVerificationSchema.index({ status: 1, createdAt: 1 });

export const BusinessVerification = mongoose.model('BusinessVerification', businessVerificationSchema);
