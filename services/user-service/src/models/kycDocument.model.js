import mongoose from 'mongoose';

export const KYC_STATUSES = ['draft', 'pending', 'in_review', 'verified', 'rejected'];

/**
 * Identity documents live in their own collection, never inside `profiles`.
 *
 * Government ID scans are regulated personal data. Keeping them separate means
 * an ordinary profile read can never accidentally include them, and the
 * collection can be locked down, audited and purged on its own schedule.
 *
 * `fileKey` points into uploads/private/, which is never served statically.
 */
const kycDocumentSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    countryCode: { type: String, required: true, uppercase: true, trim: true },
    documentType: { type: String, required: true, lowercase: true, trim: true },
    side: { type: String, enum: ['front', 'back'], default: 'front' },

    fileKey: { type: String, required: true },
    originalName: { type: String, trim: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },

    status: { type: String, enum: KYC_STATUSES, default: 'draft', index: true },
    submittedAt: Date,
    reviewedAt: Date,
    reviewedBy: String,
    rejectionReason: { type: String, trim: true, maxlength: 500 },

    // AD-9 console: the team asked for a clearer photo (sent to the app as a
    // rejection the user can answer by uploading again). Not shown to the app.
    console: {
      type: new mongoose.Schema(
        { retakeRequestedAt: Date, retakeRequestedBy: String, note: { type: String, trim: true, maxlength: 500 } },
        { _id: false }
      ),
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        // The storage key must never reach a client. Reviewers receive a
        // short-lived signed URL built by the controller instead.
        delete ret.fileKey;
        delete ret.console;
        return ret;
      },
    },
  }
);

kycDocumentSchema.index({ userId: 1, side: 1 });

export const KycDocument = mongoose.model('KycDocument', kycDocumentSchema);
