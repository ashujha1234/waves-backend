import mongoose from 'mongoose';

import { consoleFieldDefinition } from '../utils/contentCase.js';

/**
 * A report of a group (slice 4) or a person in chat (slice 5), for the admin
 * moderation queue. The six reasons are the Report sheet's
 * (widgets/report_reason_dialog.dart:20-25).
 */
export const REPORT_REASONS = [
  'spam',
  'harassment',
  'hate_speech',
  'inappropriate_content',
  'misinformation',
  'something_else',
];

const reportSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['group', 'user'], required: true },
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    // The person reported, on a user report.
    targetUserId: { type: String, default: null },
    reporterId: { type: String, required: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, trim: true, default: null },
    status: { type: String, enum: ['open', 'reviewed', 'dismissed'], default: 'open' },

    // AD-8 Content queue: assignee and the console's decision (utils/contentCase.js).
    console: { type: new mongoose.Schema(consoleFieldDefinition, { _id: false }), default: null },
  },
  { timestamps: true }
);

// One open report per person per thing: a second tap updates the first.
reportSchema.index({ kind: 1, conversationId: 1, targetUserId: 1, reporterId: 1, status: 1 });

export const Report = mongoose.model('Report', reportSchema);
