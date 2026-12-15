import mongoose from 'mongoose';

/**
 * One chat: a 1:1, a group, or the group behind a hotspot.
 *
 * Holds only what is the same for every member. Anything that differs per
 * person — unread, archived, muted, pinned, the request state, which category
 * chip it sits under — lives on that person's Member row, so the inbox is a
 * query over Member alone and never has to merge per-user state into this.
 *
 * The full field set is here from slice 1 even where a later slice fills it
 * (title and avatar in slice 4, hotspotId and readOnly in slice 8), so the
 * shape the app parses does not change slice to slice.
 */
// `support`: Chat with support — one per user, between the user and the support
// team (accounts with role admin). Never in the chat inbox; see services/support.js.
export const CONVERSATION_KINDS = ['direct', 'group', 'hotspot', 'support'];

/** What a last-message preview can be. Grows with slice 6; the app falls back to text. */
export const MESSAGE_KINDS = [
  'text',
  'image',
  'video',
  'voice',
  'doc',
  'location',
  'poll',
  'card',
  'story_ref',
  'system',
];

const categorySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    slug: { type: String, required: true },
    label: { type: String, required: true },
  },
  { _id: false }
);

const lastMessageSchema = new mongoose.Schema(
  {
    messageId: { type: mongoose.Schema.Types.ObjectId, default: null },
    kind: { type: String, enum: MESSAGE_KINDS, default: 'text' },
    // Already cut to a preview. A photo carries its caption, a voice note none.
    text: { type: String, default: '' },
    senderId: { type: String, default: null },
    // Denormalised at write time: a group row prints "Rohit: …" without a
    // profile lookup per row.
    senderName: { type: String, default: null },
    durationMs: { type: Number, default: null },
    createdAt: { type: Date, default: null },
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: CONVERSATION_KINDS, required: true },

    /**
     * "<smaller userId>:<larger userId>" on a direct chat, absent otherwise.
     * Unique, so two people racing to open the same chat get one row: the
     * loser's insert fails with 11000 and it reads the winner's.
     */
    directKey: { type: String, default: undefined },

    // Group and hotspot only. A direct chat is titled by the other person.
    title: { type: String, trim: true, default: null },
    description: { type: String, trim: true, default: null },
    avatarKey: { type: String, default: null },
    // Group and hotspot: the chip it sits under. Direct chats keep theirs per
    // member, because "the other person's first interest" differs by viewer.
    category: { type: categorySchema, default: null },

    // Group only. Open: anyone with the link joins (slice 8). Private: joining
    // by link sends a request admins approve.
    groupType: { type: String, enum: ['open', 'private', null], default: null },

    /**
     * Slice 8: the group's one active invite link (13 Oct audit: one at a
     * time, a new one after revoke, no expiry). Null when revoked or never made.
     */
    inviteLink: {
      type: new mongoose.Schema(
        {
          code: { type: String, required: true },
          createdBy: { type: String, required: true },
          createdAt: { type: Date, default: Date.now },
        },
        { _id: false }
      ),
      default: null,
    },

    hotspotId: { type: String, default: null },
    /**
     * Slice 8: the hotspot facts its group draws in the header and inbox row,
     * copied from hotspot-service on every change (services/hotspotChat.js).
     */
    hotspot: {
      type: new mongoose.Schema(
        {
          name: { type: String, default: null },
          hostUserId: { type: String, default: null },
          status: { type: String, default: null },
          startsAt: { type: Date, default: null },
          endsAt: { type: Date, default: null },
          place: { type: String, default: null },
          city: { type: String, default: null },
          coverUrl: { type: String, default: null },
          cancelledAt: { type: Date, default: null },
          cancelMessage: { type: String, default: null },
          archived: { type: Boolean, default: false },
          // The pinned "Meet here" system line, replaced when time or place change.
          infoMessageId: { type: mongoose.Schema.Types.ObjectId, default: null },
          // Set once the group went read-only, and why (cancelled / ended / archived).
          readOnlyReason: { type: String, default: null },
        },
        { _id: false }
      ),
      default: null,
    },
    // kind support only. `status` follows the ticket: open → in_progress ⇄
    // waiting_on_user → resolved → closed. The ticket (SP-…) lives in
    // user-service; a new one starts each time a closed chat gets a message.
    support: {
      type: new mongoose.Schema(
        {
          userId: { type: String, required: true },
          status: { type: String, enum: ['new', 'open', 'in_progress', 'waiting_on_user', 'resolved', 'closed'], default: 'new' },
          ticketRef: { type: String, default: null },
          ticketId: { type: String, default: null },
          ticketOpenedAt: { type: Date, default: null },
          firstResponseAt: { type: Date, default: null },
          waitingSince: { type: Date, default: null },
          reminderSentAt: { type: Date, default: null },
          resolvedAt: { type: Date, default: null },
          closedAt: { type: Date, default: null },
          lastUserMessageAt: { type: Date, default: null },
          lastAgentMessageAt: { type: Date, default: null },
          awayNoticeAt: { type: Date, default: null },
          rating: {
            type: new mongoose.Schema(
              { stars: Number, comment: { type: String, default: null }, at: Date, ticketRef: String },
              { _id: false }
            ),
            default: null,
          },
        },
        { _id: false }
      ),
      default: null,
    },
    createdBy: { type: String, required: true },
    memberCount: { type: Number, default: 0 },

    lastMessage: { type: lastMessageSchema, default: null },
    /**
     * null on a direct chat nobody has written in yet. The inbox skips those,
     * so opening someone's chat and backing out leaves nothing behind. Groups
     * and hotspots set it at creation, so they show at once.
     */
    lastMessageAt: { type: Date, default: null },

    // Hotspot cancelled (slice 8): history stays, nobody can send.
    readOnly: { type: Boolean, default: false },

    /**
     * Direct chats: the receiver declined the request (slice 5). Decline is
     * silent (13 Oct decision #5), so this is never shown to the sender; it
     * only makes anything the sender writes later — even after withdrawing
     * and asking again — go nowhere, until the two connect or the receiver
     * accepts after all.
     */
    requestDeclinedAt: { type: Date, default: null },
    requestDeclinedBy: { type: String, default: null },
    status: { type: String, enum: ['active', 'deleted'], default: 'active' },

    // Rows written by scripts/seedDemo.js, so --clean removes only those, and
    // whose inbox they were seeded for, so one person's can be redone alone.
    seed: { type: Boolean, default: undefined },
    seedFor: { type: String, default: undefined },
  },
  { timestamps: true }
);

conversationSchema.index(
  { directKey: 1 },
  { unique: true, partialFilterExpression: { directKey: { $type: 'string' } } }
);
conversationSchema.index(
  { 'inviteLink.code': 1 },
  { unique: true, partialFilterExpression: { 'inviteLink.code': { $type: 'string' } } }
);
// One group per hotspot (slice 8), so two first seats at once cannot make two.
conversationSchema.index(
  { hotspotId: 1, kind: 1 },
  { unique: true, partialFilterExpression: { hotspotId: { $type: 'string' } } }
);
conversationSchema.index({ hotspotId: 1 },{ partialFilterExpression: { hotspotId: { $type: 'string' } } });

// One support chat per user, so two taps at once cannot make two.
conversationSchema.index(
  { 'support.userId': 1 },
  { unique: true, partialFilterExpression: { 'support.userId': { $type: 'string' } } }
);

export const directKeyFor = (a, b) => [String(a), String(b)].sort().join(':');

export const Conversation = mongoose.model('Conversation', conversationSchema);
