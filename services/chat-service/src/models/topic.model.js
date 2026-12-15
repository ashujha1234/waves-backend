import mongoose from 'mongoose';

/**
 * A thread inside a conversation. Every conversation is born with "General"
 * (slice 1 creates it with the conversation), because the 1:1 thread already
 * draws the topics row and every message carries a `topicId` (slice 2).
 * Slice 3 adds creating, renaming, closing and per-person muting.
 *
 * Topics are never deleted, only closed: a closed topic keeps its history and
 * refuses new messages (TOPIC_CLOSED). General can be neither renamed nor
 * closed.
 */
export const GENERAL_TOPIC_NAME = 'General';

// The app's own limit (chat_message_model.dart:77).
export const TOPIC_NAME_MAX = 30;
export const TOPIC_DESCRIPTION_MAX = 200;
// General included. No limit existed in the app; 20 chosen on 14 Oct.
export const MAX_TOPICS_PER_CONVERSATION = 20;

// Slice 6a: pinned messages, shared by everyone in the chat, in bar order.
export const MAX_PINS_PER_TOPIC = 3;

const pinSchema = new mongoose.Schema(
  {
    messageId: { type: mongoose.Schema.Types.ObjectId, required: true },
    pinnedBy: { type: String, required: true },
    pinnedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const topicSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: null },
    isGeneral: { type: Boolean, default: false },
    // General is 0; new topics append after the highest.
    order: { type: Number, default: 0 },
    closed: { type: Boolean, default: false },
    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },
    createdBy: { type: String, required: true },
    // The Create Topic dialog's "Notify members": on sent a push when it was made.
    notifyMembers: { type: Boolean, default: true },
    pins: { type: [pinSchema], default: undefined },
    seed: { type: Boolean, default: undefined },
  },
  { timestamps: true }
);

topicSchema.index({ conversationId: 1, order: 1 });
// One General per conversation.
topicSchema.index(
  { conversationId: 1, isGeneral: 1 },
  { unique: true, partialFilterExpression: { isGeneral: true } }
);

export const Topic = mongoose.model('Topic', topicSchema);
