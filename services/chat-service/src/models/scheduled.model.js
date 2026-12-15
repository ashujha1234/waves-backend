import mongoose from 'mongoose';

/**
 * A text message set to go later (slice 7), once or repeating daily / weekly.
 * Only its sender ever sees it; when its time comes the worker
 * (services/scheduled.js) sends it as an ordinary message — `message.new` to
 * everyone, as if typed then.
 *
 * `sendAt` is always the next send. A repeat keeps its local time and weekday
 * in `timezone`, so "every day at 08:00" stays 08:00 there.
 */
export const REPEATS = ['none', 'daily', 'weekly'];
export const SCHEDULED_STATUSES = ['active', 'done', 'cancelled'];

const scheduledSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: 'Topic', required: true },
    senderId: { type: String, required: true },
    text: { type: String, required: true },

    sendAt: { type: Date, required: true },
    timezone: { type: String, required: true },
    repeat: { type: String, enum: REPEATS, default: 'none' },
    localTime: { type: String, required: true },
    weekday: { type: Number, required: true },

    status: { type: String, enum: SCHEDULED_STATUSES, default: 'active' },
    // Why it stopped: CANCELLED (by the sender) or the code a send got —
    // BLOCKED, READ_ONLY, TOPIC_CLOSED, CONVERSATION_NOT_FOUND (left), …
    cancelReason: { type: String, default: null },
    sentCount: { type: Number, default: 0 },
    lastSentAt: { type: Date, default: null },
    lastMessageId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // The worker's claim, so two ticks never send the same one.
    lockedUntil: { type: Date, default: null },
    // The sender's card when it was made: the worker has no user token.
    sender: {
      displayName: { type: String, default: null },
      username: { type: String, default: null },
      avatarUrl: { type: String, default: null },
    },
    // Made by the app; the same one again returns the first (a retried create).
    clientScheduleId: { type: String, default: undefined },
  },
  { timestamps: true }
);

scheduledSchema.index({ status: 1, sendAt: 1 });
scheduledSchema.index({ senderId: 1, status: 1, conversationId: 1 });
scheduledSchema.index(
  { senderId: 1, clientScheduleId: 1 },
  { unique: true, partialFilterExpression: { clientScheduleId: { $type: 'string' } } }
);

export const Scheduled = mongoose.model('Scheduled', scheduledSchema);
