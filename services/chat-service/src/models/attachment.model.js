import mongoose from 'mongoose';

/**
 * A file uploaded for a message (slice 6b), before and after it is sent.
 *
 * Uploading and sending are two calls (13 Oct audit): POST /chat/uploads
 * stores the file and returns its id; the message then names the ids. A retry
 * of the send reuses the same ids, so nothing is uploaded twice. An upload no
 * message claims within a day is removed with its files (see
 * services/attachments.js).
 *
 * The message keeps its own copy of these fields once sent, so a thread page
 * never joins this collection.
 */
export const ATTACHMENT_KINDS = ['image', 'video', 'voice', 'doc'];

const attachmentSchema = new mongoose.Schema(
  {
    ownerId: { type: String, required: true },
    kind: { type: String, enum: ATTACHMENT_KINDS, required: true },
    // Path under uploads/public, served at /chat-uploads/<key>.
    key: { type: String, required: true },
    // Video: a frame extracted with ffmpeg. Null when that failed.
    thumbnailKey: { type: String, default: null },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    // The file name the phone sent — shown on document cards and searched.
    name: { type: String, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    durationMs: { type: Number, default: null },
    // Voice: bar heights 0–1 from the phone, if it sends them.
    waveform: { type: [Number], default: undefined },
    fromCamera: { type: Boolean, default: false },

    // Set when a message claims it; null while it waits.
    messageId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

attachmentSchema.index({ ownerId: 1, messageId: 1 });
// The sweeper: unclaimed uploads, oldest first.
attachmentSchema.index({ messageId: 1, createdAt: 1 });

export const Attachment = mongoose.model('Attachment', attachmentSchema);
