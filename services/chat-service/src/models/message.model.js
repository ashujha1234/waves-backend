import mongoose from 'mongoose';

import { MESSAGE_KINDS } from './conversation.model.js';

/**
 * One message in one topic of one conversation.
 *
 * Receipts are not stored per message. Each Member row carries how far that
 * person has received (`lastDeliveredAt`) and read (`lastReadAt`), and a
 * message's ticks are worked out from those two timestamps when it is read
 * out — one write per "read up to here" instead of one per message, and the
 * same pointers serve "Seen by N" in groups (slice 4).
 *
 * Slice 2 sends text. The other kinds are listed so a row written by a later
 * slice parses in an older reader; their fields arrive with slice 6.
 *
 * Slice 6a adds what people do to a message: reply (a snapshot of what was
 * replied to, so it still draws after the original is deleted for someone),
 * reactions (one per person), star and delete-for-me (both private, so stored
 * as lists of user ids), and the "Forwarded" label. Pins live on the topic.
 */
const systemSchema = new mongoose.Schema(
  {
    // e.g. request_accepted, topic_created, member_added — the app words it.
    type: { type: String, required: true },
    data: { type: mongoose.Schema.Types.Mixed, default: undefined },
  },
  { _id: false }
);

/** What a reply quotes, copied when the reply is sent. */
const replyToSchema = new mongoose.Schema(
  {
    messageId: { type: mongoose.Schema.Types.ObjectId, required: true },
    senderId: { type: String, default: null },
    // The name at the time; readers prefer the current one when they have it.
    senderName: { type: String, default: null },
    kind: { type: String, default: 'text' },
    preview: { type: String, default: '' },
    // Slice 6b: the photo / video frame to draw in the quote.
    thumbnailKey: { type: String, default: null },
  },
  { _id: false }
);

const reactionSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    emoji: { type: String, required: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

// --- slice 6b: media, location, polls, stories, links ---------------------------

/** A copy of the Attachment row, taken when the message claimed it. */
const fileSchema = new mongoose.Schema(
  {
    attachmentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    kind: { type: String, required: true },
    key: { type: String, required: true },
    thumbnailKey: { type: String, default: null },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    name: { type: String, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    durationMs: { type: Number, default: null },
    waveform: { type: [Number], default: undefined },
    fromCamera: { type: Boolean, default: false },
  },
  { _id: false }
);

const locationSchema = new mongoose.Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    address: { type: String, default: null },
    city: { type: String, default: null },
    country: { type: String, default: null },
    // 'auto' (GPS) or 'search' — as the app's LocationData has it.
    source: { type: String, default: null },
  },
  { _id: false }
);

const pollSchema = new mongoose.Schema(
  {
    question: { type: String, required: true },
    options: [{ _id: false, id: { type: String, required: true }, text: { type: String, required: true } }],
    allowMultiple: { type: Boolean, default: false },
    // One row per voter: their current choice. Retracting removes the row.
    votes: [{ _id: false, userId: { type: String, required: true }, optionIds: [String], at: { type: Date, default: Date.now } }],
  },
  { _id: false }
);

/** A reply to, or like of, someone's story — a copy, because stories expire. */
const storySchema = new mongoose.Schema(
  {
    storyId: { type: String, required: true },
    authorId: { type: String, required: true },
    action: { type: String, enum: ['reply', 'like'], required: true },
    mediaType: { type: String, default: null },
    thumbnailUrl: { type: String, default: null },
    expiresAt: { type: Date, default: null },
  },
  { _id: false }
);

/**
 * A shared DID card (#88) — a copy of what the bubble draws, taken when it was
 * sent, so the bubble still reads after the card is edited or archived.
 * Opening it goes to user-service by slug, which applies the card's reach.
 */
const cardSchema = new mongoose.Schema(
  {
    cardId: { type: String, required: true },
    slug: { type: String, required: true },
    ownerId: { type: String, required: true },
    kind: { type: String, default: null },
    title: { type: String, default: null },
    name: { type: String, default: null },
    headline: { type: String, default: null },
    photoUrl: { type: String, default: null },
    colour: { type: String, default: null },
  },
  { _id: false }
);

/** URLs found in the text, for Shared Media → Links; titles fill in a moment later. */
const linkSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    domain: { type: String, default: null },
    title: { type: String, default: null },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: 'Topic', required: true },
    // null on a system line.
    senderId: { type: String, default: null },
    // Support chats: the console admin who wrote a reply sent as SUPPORT_SENDER_ID.
    // Console only - never part of what the app gets (toMessageView lists its fields).
    supportAuthorId: { type: String, default: undefined },
    kind: { type: String, enum: MESSAGE_KINDS, default: 'text' },
    text: { type: String, default: '' },
    // #65: set when the sender edits the text (PATCH /messages/{id}); the app shows "edited".
    editedAt: { type: Date, default: undefined },

    /**
     * Made by the app before sending. A retry after a timeout carries the same
     * one, and the unique index below turns the second insert into "here is
     * the message you already sent" instead of a duplicate bubble.
     */
    clientMessageId: { type: String, default: undefined },

    system: { type: systemSchema, default: undefined },

    replyTo: { type: replyToSchema, default: undefined },
    // Only the label travels (13 Oct decision #10): no original sender or chat.
    forwarded: { type: Boolean, default: undefined },
    reactions: { type: [reactionSchema], default: undefined },
    // Private to each person: who starred it, who deleted it for themselves.
    starredBy: { type: [String], default: undefined },
    deletedFor: { type: [String], default: undefined },

    // Slice 6b. For a photo / video `text` is its caption.
    attachments: { type: [fileSchema], default: undefined },
    location: { type: locationSchema, default: undefined },
    poll: { type: pollSchema, default: undefined },
    story: { type: storySchema, default: undefined },
    card: { type: cardSchema, default: undefined },
    links: { type: [linkSchema], default: undefined },

    seed: { type: Boolean, default: undefined },
  },
  { timestamps: true }
);

// The thread: one topic, newest first, paged by (createdAt, _id).
messageSchema.index({ conversationId: 1, topicId: 1, createdAt: -1, _id: -1 });
messageSchema.index(
  { conversationId: 1, senderId: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: 'string' } } }
);

// Shared media: one chat's photos / videos, docs, links, newest first.
messageSchema.index({ conversationId: 1, kind: 1, createdAt: -1 });
messageSchema.index({ conversationId: 1, 'links.0': 1, createdAt: -1 }, { partialFilterExpression: { 'links.0': { $exists: true } } });

// "Starred messages" of one chat, newest first.
messageSchema.index({ conversationId: 1, starredBy: 1, createdAt: -1 });

export const Message = mongoose.model('Message', messageSchema);
