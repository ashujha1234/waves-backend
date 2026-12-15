import mongoose from 'mongoose';

/**
 * One broadcast (slice 7): the same text sent as a normal 1:1 message to each
 * recipient (13 Oct decision #9). Kept for the hourly limit, for retries with
 * the same clientBroadcastId, and so the sender can see who it reached.
 */
const broadcastSchema = new mongoose.Schema(
  {
    senderId: { type: String, required: true },
    text: { type: String, required: true },
    recipientIds: { type: [String], required: true },
    results: [
      {
        _id: false,
        userId: { type: String, required: true },
        conversationId: { type: String, default: null },
        status: { type: String, enum: ['sent', 'skipped'], required: true },
        code: { type: String, default: null },
        messageId: { type: String, default: null },
      },
    ],
    sent: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    clientBroadcastId: { type: String, default: undefined },
  },
  { timestamps: true }
);

broadcastSchema.index({ senderId: 1, createdAt: -1 });
broadcastSchema.index(
  { senderId: 1, clientBroadcastId: 1 },
  { unique: true, partialFilterExpression: { clientBroadcastId: { $type: 'string' } } }
);

export const Broadcast = mongoose.model('Broadcast', broadcastSchema);
