import mongoose from 'mongoose';

import { CONVERSATION_KINDS } from './conversation.model.js';

/**
 * One person's seat in one conversation, and everything about the chat that is
 * theirs alone.
 *
 * The inbox is a query over this collection: filter, sort and page all run on
 * fields here, which is why `lastMessageAt` and `kind` are copied from the
 * conversation. Every write that moves a conversation's last message updates
 * its members' copy in the same step (slice 2).
 */
export const ROLES = ['member', 'admin', 'host'];

/**
 * Where a 1:1 stands between two people who are not connected (slice 5 acts on
 * it; slice 1 already sets it so the Requests tab has something to filter):
 *
 *   accepted     a normal chat — connected, or the request was accepted
 *   pending_out  I started it; the other side has not accepted
 *   pending_in   they started it; it sits in my Requests
 *
 * Groups and hotspots are always `accepted`.
 */
export const REQUEST_STATES = ['accepted', 'pending_in', 'pending_out'];

const categorySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    slug: { type: String, required: true },
    label: { type: String, required: true },
  },
  { _id: false }
);

const memberSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    userId: { type: String, required: true },
    kind: { type: String, enum: CONVERSATION_KINDS, required: true },
    role: { type: String, enum: ROLES, default: 'member' },

    // Direct chats: the other person. Lets presence and search find a user's
    // 1:1 partners without a second query.
    peerId: { type: String, default: null },

    requestState: { type: String, enum: REQUEST_STATES, default: 'accepted' },
    // The chip this row filters under, as this viewer sees it.
    category: { type: categorySchema, default: null },

    /**
     * Unread per topic, keyed by topicId, and their sum. The sum is what the
     * inbox badge shows; the map drives the unread dot on each topic chip.
     * Every write changes both in the same update.
     */
    unreadCount: { type: Number, default: 0 },
    topicUnread: { type: Map, of: Number, default: undefined },

    /**
     * How far this person has received and read, as timestamps. A message
     * someone else sent is "delivered" to me once it is older than my
     * lastDeliveredAt, and "seen" once older than my lastReadAt — see
     * models/message.model.js for why these live here.
     */
    lastDeliveredAt: { type: Date, default: null },
    lastReadMessageId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // The latest read anywhere in the chat. Ticks do not use it — see topicReadAt.
    lastReadAt: { type: Date, default: null },
    /**
     * How far this person has read in each topic, keyed by topicId. "Seen" is
     * per topic: reading Football Sunday says nothing about General. Delivery
     * stays per chat (`lastDeliveredAt`) — a phone receives every topic at once.
     */
    topicReadAt: { type: Map, of: Date, default: undefined },

    archived: { type: Boolean, default: false },
    muted: { type: Boolean, default: false },
    // Topics this person muted, keyed by topicId. Either this or `muted` stops
    // the push (13 Oct decision #4); neither hides anything.
    topicMuted: { type: Map, of: Boolean, default: undefined },
    pinned: { type: Boolean, default: false },
    pinnedAt: { type: Date, default: null },

    /**
     * "Delete chat" for me (slice 5): messages older than this are never
     * returned to me again. `hidden` keeps the row out of the inbox until the
     * next message arrives, which clears it.
     */
    clearedAt: { type: Date, default: null },
    hidden: { type: Boolean, default: false },

    // Copy of the conversation's, for sorting and filtering the inbox.
    lastMessageAt: { type: Date, default: null },

    joinedAt: { type: Date, default: Date.now },
    // Left or removed (slice 4). The row stays so history still opens.
    leftAt: { type: Date, default: null },

    seed: { type: Boolean, default: undefined },
  },
  { timestamps: true }
);

memberSchema.index({ conversationId: 1, userId: 1 }, { unique: true });
// The inbox: one user's rows, pinned first, newest first.
memberSchema.index({ userId: 1, pinned: -1, lastMessageAt: -1, _id: -1 });
// Presence: "who has a 1:1 with me".
memberSchema.index({ peerId: 1, kind: 1 });

export const Member = mongoose.model('Member', memberSchema);
