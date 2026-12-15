import mongoose from 'mongoose';

/**
 * Help & support — Email us, Report a problem, and the help articles above them.
 *
 * "Chat with support" is on the same screen and deliberately not here (ruling,
 * 1 Oct 2026: support chat is skipped). Both forms that *are* in scope produce
 * the same thing — a ticket a person on the support side reads and answers by
 * email — so they share one collection with a `kind` rather than two near-
 * identical ones.
 */

/**
 * The "What's it about?" dropdown on Email us. Keys are what the client sends;
 * labels are what it prints, served by `GET /support/topics` so wording changes
 * do not need an app release.
 */
export const SUPPORT_TOPICS = [
  { key: 'refunds_cancellations', label: 'Refunds and cancellations' },
  { key: 'payments', label: 'Payments and payouts' },
  { key: 'hotspots', label: 'Joining or hosting a hotspot' },
  { key: 'account', label: 'My account and verification' },
  { key: 'cards', label: 'DID cards and scanning' },
  { key: 'other', label: 'Something else' },
];

/** "What kind of problem?" on Report a problem — the five radio rows, in order. */
export const REPORT_CATEGORIES = [
  { key: 'app_broken', label: 'Something in the app is broken' },
  { key: 'payment_refund', label: 'A payment or refund issue' },
  { key: 'behaviour', label: "Someone's behaviour" },
  { key: 'hotspot_or_post', label: 'A hotspot or post' },
  { key: 'other', label: 'Something else' },
];

// `chat`: Chat with support (chat-service owns the conversation; the ticket is
// its record, so My tickets lists all three kinds together).
export const TICKET_KINDS = ['email', 'report', 'chat'];
export const TICKET_STATUSES = ['open', 'in_progress', 'waiting_on_user', 'resolved', 'closed'];

// "ATTACHMENTS · Add up to 5" on Email us; three screenshot slots on Report.
export const MAX_ATTACHMENTS = { email: 5, report: 3 };
export const MESSAGE_MAX_LENGTH = 1000;

const attachmentSchema = new mongoose.Schema(
  {
    // uploads/private/support/… — screenshots can show anything, including other
    // people's details, so they are never served statically. See the signed
    // attachment route in support.routes.js.
    key: { type: String, required: true },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    originalName: { type: String, trim: true, default: null },
  },
  { _id: false }
);

const statusChangeSchema = new mongoose.Schema(
  {
    from: { type: String, default: null },
    to: { type: String, required: true },
    by: { type: String, default: null },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false }
);

const supportTicketSchema = new mongoose.Schema(
  {
    // "SP-2291" — what the user quotes back, and what support types into a search.
    ref: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    kind: { type: String, enum: TICKET_KINDS, required: true },

    // Email us has a topic; Report a problem has a category. Never both.
    topic: { type: String, enum: [...SUPPORT_TOPICS.map((t) => t.key), null], default: null },
    category: { type: String, enum: [...REPORT_CATEGORIES.map((c) => c.key), null], default: null },

    message: { type: String, required: true, trim: true, maxlength: MESSAGE_MAX_LENGTH },
    // "Related hotspot (optional)" on Email us. Stored as given — the id belongs
    // to hotspot-service, and support can open it from there.
    hotspotId: { type: String, default: null },
    // AD-14 "Report" on someone's profile: who the report is about (kind report).
    reportedUserId: { type: String, default: null, index: true },

    /**
     * "Send device details" — App 1.0.4 · iPhone 13 · iOS 18.2. Only stored when
     * the toggle was on; with it off the object is absent rather than filled with
     * whatever the client happened to send anyway.
     */
    device: {
      type: new mongoose.Schema(
        {
          appVersion: { type: String, trim: true, maxlength: 40, default: null },
          deviceModel: { type: String, trim: true, maxlength: 80, default: null },
          osVersion: { type: String, trim: true, maxlength: 40, default: null },
        },
        { _id: false }
      ),
      default: null,
    },

    attachments: { type: [attachmentSchema], default: [] },

    /**
     * The locked "Reply to" field. Never taken from the request — a client that
     * could set it could make support email a stranger. Read from auth-service
     * at filing time; null when auth-service could not be reached, and
     * `replyToSource` says so, so support knows to reply in-app instead.
     */
    replyTo: { type: String, default: null },
    replyToSource: { type: String, enum: ['auth', 'unavailable', 'scrubbed'], default: 'auth' },

    status: { type: String, enum: TICKET_STATUSES, default: 'open', index: true },
    statusHistory: { type: [statusChangeSchema], default: [] },
    // Support's own notes. Never returned on the user's endpoints.
    internalNote: { type: String, trim: true, maxlength: 2000, default: null },
    resolvedAt: { type: Date, default: null },
    // kind chat: the support conversation in chat-service, and the stars the
    // user gave when it was resolved.
    conversationId: { type: String, default: null },
    rating: {
      type: new mongoose.Schema(
        { stars: { type: Number, min: 1, max: 5 }, comment: { type: String, trim: true, maxlength: 500, default: null }, at: Date },
        { _id: false }
      ),
      default: null,
    },

    /**
     * AD-14 support console. Never on the user's endpoints.
     *   priority     high | medium | low (null = worked out from topic / category)
     *   assigneeId   console admin working it
     *   escalatedAt  handed to the payments team
     *   thread       console replies and notes on Email / Report tickets (a
     *                chat ticket's messages live in its chat)
     */
    console: {
      type: new mongoose.Schema(
        {
          priority: { type: String, enum: ['high', 'medium', 'low', null], default: null },
          assigneeId: { type: String, default: null, index: true },
          assignedAt: { type: Date, default: null },
          escalatedAt: { type: Date, default: null },
          escalatedBy: { type: String, default: null },
          firstReplyAt: { type: Date, default: null },
          thread: {
            type: [
              new mongoose.Schema(
                {
                  from: { type: String, enum: ['agent', 'note', 'system'], required: true },
                  authorId: { type: String, default: null },
                  text: { type: String, maxlength: 2000, required: true },
                  at: { type: Date, default: () => new Date() },
                },
                { _id: true }
              ),
            ],
            default: [],
          },
        },
        { _id: false }
      ),
      default: null,
    },
  },
  { timestamps: true }
);

supportTicketSchema.index({ userId: 1, createdAt: -1 });
supportTicketSchema.index({ status: 1, createdAt: 1 });

export const SupportTicket = mongoose.model('SupportTicket', supportTicketSchema);

/**
 * A help article — the POPULAR TOPICS rows and the "Search help articles" box.
 *
 * `topic` reuses the Email us keys so an article and a ticket about the same
 * thing can be joined later ("did they read the refunds article before
 * writing?"). `order` sorts the Popular list; `popular` decides whether a row is
 * on it at all. Unpublished articles exist only on the admin side.
 */
const helpArticleSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, trim: true, lowercase: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    topic: { type: String, enum: SUPPORT_TOPICS.map((t) => t.key), default: 'other' },
    // Plain text with blank-line paragraphs. Markdown-ish at most; the client
    // renders it, this service never does.
    body: { type: String, required: true, maxlength: 20000 },
    // The row icon on Help & support — a token, not an image.
    icon: { type: String, trim: true, maxlength: 40, default: null },
    popular: { type: Boolean, default: false, index: true },
    order: { type: Number, default: 0 },
    published: { type: Boolean, default: true, index: true },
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

helpArticleSchema.index({ published: 1, popular: 1, order: 1 });

export const HelpArticle = mongoose.model('HelpArticle', helpArticleSchema);
