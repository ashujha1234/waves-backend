import mongoose from 'mongoose';

/**
 * Received / saved cards (BE-8) — Card Studio → Received (RCA–RCI).
 *
 * One row per person per card they kept. The card itself is never copied for
 * keeps: every read builds it again from the owner's live card, as that reader
 * is allowed to see it (stranger or connection). `snapshot` is only the version
 * the saver last looked at, so the app can say what changed since ("what
 * changed", RCI), and what to show — with the note and where they met — once
 * the owner archives or deletes the card (RCE "unavailable").
 *
 * A team card (BE-7) can be saved too: `teamMemberId` instead of `cardId`, and
 * `ownerId` is the member, the person on the card.
 */
export const SAVED_VIA = ['qr', 'link', 'hotspot', 'nearby', 'chat'];
export const SAVED_CARD_LIMIT = 500;

const snapshotFieldSchema = new mongoose.Schema(
  {
    kind: { type: String, default: null },
    label: { type: String, default: null },
    value: { type: String, default: null },
  },
  { _id: false }
);

const snapshotSchema = new mongoose.Schema(
  {
    kind: { type: String, default: null },
    name: { type: String, default: null },
    title: { type: String, default: null },
    role: { type: String, default: null },
    city: { type: String, default: null },
    // General card's activity / category ("Cricket"); company name on work cards.
    tag: { type: String, default: null },
    company: { type: String, default: null },
    photoUrl: { type: String, default: null },
    colour: { type: String, default: null },
    fields: { type: [snapshotFieldSchema], default: [] },
    // Work email badge domain, or null (Self-declared).
    badge: { type: String, default: null },
    verifiedBusiness: { type: Boolean, default: false },
    // The card's own updatedAt when this snapshot was taken.
    cardUpdatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const savedCardSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    slug: { type: String, required: true },
    cardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', default: null, index: true },
    teamMemberId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', default: null },
    // Whose card it is: the card owner, or the team member on a team card.
    ownerId: { type: String, required: true, index: true },
    via: { type: String, enum: SAVED_VIA, default: 'qr' },
    // "Aryan Stadium" — where they met, when the app knows it.
    where: { type: String, trim: true, maxlength: 80, default: null },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    snapshot: { type: snapshotSchema, default: () => ({}) },
    // When the saver last looked at the card (save, or "seen" on what changed).
    seenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

savedCardSchema.index({ userId: 1, slug: 1 }, { unique: true });
savedCardSchema.index({ userId: 1, createdAt: -1 });

export const SavedCard = mongoose.model('SavedCard', savedCardSchema);
