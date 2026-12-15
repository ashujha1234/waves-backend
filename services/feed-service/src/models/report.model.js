import mongoose from 'mongoose';

import { consoleFieldDefinition } from '../utils/contentCase.js';

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'nudity',
  'violence',
  'hate_speech',
  'misinformation',
  'other',
];

const reportSchema = new mongoose.Schema(
  {
    targetType: { type: String, enum: ['post', 'comment'], required: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    reporterId: { type: String, required: true, index: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    note: { type: String, trim: true, maxlength: 500 },

    status: { type: String, enum: ['open', 'actioned', 'dismissed'], default: 'open', index: true },
    reviewedBy: String,
    reviewedAt: Date,
    reviewNote: { type: String, trim: true, maxlength: 500 },

    // AD-8 Content queue: assignee and the console's decision (utils/contentCase.js).
    console: { type: new mongoose.Schema(consoleFieldDefinition, { _id: false }), default: null },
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

// One report per person per item. Reporting twice is a no-op rather than a way
// to weight the queue.
reportSchema.index({ targetType: 1, targetId: 1, reporterId: 1 }, { unique: true });
reportSchema.index({ status: 1, createdAt: -1 });

export const Report = mongoose.model('Report', reportSchema);
