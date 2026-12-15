import mongoose from 'mongoose';

import { consoleFieldDefinition } from '../utils/contentCase.js';

/**
 * "Report this card" (BE-9) — scan_screens.dart ReportCardScreen.
 *
 * The four reasons are the app's four options, in its order:
 * "Pretending to be someone" (fake name, photo or company), "Spam or scam",
 * "Offensive content", "Something else".
 *
 * `snapshot` is the card as the reporter saw it when they reported it: an owner
 * can edit a card after it was reported, and the reviewer has to judge what was
 * shown, not what is there now. The owner is never told who reported.
 */
export const CARD_REPORT_REASONS = ['impersonation', 'spam', 'offensive', 'other'];
export const CARD_REPORT_STATUSES = ['open', 'actioned', 'dismissed'];

const cardReportSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, index: true },
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', default: null, index: true },
    // A team card (BE-7) is reported as itself: the member row, not the business.
    teamMemberId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    // The person on the card.
    ownerId: { type: String, required: true, index: true },
    reporterId: { type: String, required: true, index: true },
    reason: { type: String, enum: CARD_REPORT_REASONS, required: true },
    note: { type: String, trim: true, maxlength: 500, default: null },
    snapshot: { type: mongoose.Schema.Types.Mixed, default: null },

    status: { type: String, enum: CARD_REPORT_STATUSES, default: 'open', index: true },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: 500, default: null },

    // AD-8 Content queue: assignee and the console's decision (utils/contentCase.js).
    console: { type: new mongoose.Schema(consoleFieldDefinition, { _id: false }), default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One report per person per card. Reporting again is a no-op, not a way to
// weight the queue.
cardReportSchema.index({ slug: 1, reporterId: 1 }, { unique: true });
cardReportSchema.index({ status: 1, createdAt: -1 });

export const CardReport = mongoose.model('CardReport', cardReportSchema);
