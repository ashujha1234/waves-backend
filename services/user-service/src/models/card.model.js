import mongoose from 'mongoose';

/**
 * Which kind of card this is — the four flows in Card Studio.
 *
 * - `general`      activity card (category → activity → about → links → look)
 * - `company`      work card, optionally carrying a Work email badge
 * - `professional` self-declared freelance / professional card
 * - `business`     business owner card (business verification and team cards later)
 *
 * `personal` and `social` are the kinds from before Card Studio (Oct 2026). They
 * stay in the schema only so existing documents still load and save; the API no
 * longer accepts them and `scripts/migrateCardsBe1.js` turns them into `general`.
 */
export const CARD_KINDS = ['general', 'company', 'professional', 'business'];
export const LEGACY_CARD_KINDS = ['personal', 'social'];

/** A card is either still being made or out in the world. */
export const CARD_STATUSES = ['draft', 'published'];

/**
 * One row on a card. `kind` lets the client pick an icon and a keyboard.
 *
 * Contact and social rows come from the General card's links step and the work
 * cards' CONTACT / LINKS sections; the rest are the work cards' detail sheets
 * (Skills, Languages, Certification, Availability, Numbers, Services, custom).
 */
export const CARD_FIELD_KINDS = [
  // contact
  'email',
  'phone',
  'address',
  // links
  'website',
  'linkedin',
  'instagram',
  'x',
  'github',
  'youtube',
  'snapchat',
  'link',
  // work card detail sheets
  'skill',
  'language',
  'certification',
  'availability',
  'number',
  'service',
  // anything else the owner typed
  'custom',
];

/**
 * Who sees a row.
 *
 * - `public`  anyone who opens or scans the card
 * - `connect` only the owner and people they are connected with ("On connect")
 * - `hidden`  only the owner — kept on the card but off every shared view
 *
 * Phone and email are never shown to non-connections whatever this says (the
 * fixed rule since 13 Oct 2026), so for those two `public` behaves as `connect`.
 */
export const FIELD_VISIBILITIES = ['public', 'connect', 'hidden'];

/** Card look — the tokens from the General card steps 5–7 and the work-card theme steps. */
export const CARD_FORMATS = ['classic', 'centered', 'banner', 'minimal'];
// Design names. The app's "Lavender" is `lilac` and its "Amber" is `sand`.
export const CARD_COLOURS = ['pitch', 'indigo', 'forest', 'ember', 'brick', 'rose', 'lilac', 'sand'];
export const CARD_SURFACES = ['dark', 'light'];
export const CARD_ELEMENTS = ['none', 'contour', 'rosette', 'orbit', 'facets', 'halftone', 'ribbons', 'aurora', 'grid'];

/**
 * Who can come across the card. Stored only for now: what each value hides is a
 * product decision still open (design says Public / Nearby only / Hidden, the app
 * offers Everyone / Nearby only / Connections only / Only by link or QR), so the
 * enum holds every option either side uses and nothing reads it yet.
 */
export const CARD_REACH = ['everyone', 'nearby', 'connections', 'link'];

export const MAX_CARD_FIELDS = 40;

/**
 * How many live (published, switched-on) cards one person may have — "You can
 * make 5 cards". Drafts and archived cards do not use a slot, same as the app's
 * allowance bar (GeneralCardController.usedCount): archiving frees one, restoring
 * or publishing takes one.
 */
export const CARD_ALLOWANCE = 5;

const cardFieldSchema = new mongoose.Schema(
  {
    _id: false,
    kind: { type: String, enum: CARD_FIELD_KINDS, required: true },
    // Shown as typed: "Work email" reads better than "EMAIL" on a card.
    label: { type: String, trim: true, maxlength: 40, required: true },
    value: { type: String, trim: true, maxlength: 300, required: true },
    visibility: { type: String, enum: FIELD_VISIBILITIES, default: 'public' },
    /**
     * Before 3 Dec 2026 a row was either public or private. Kept in step with
     * `visibility` (`isPrivate` ⇔ `hidden`) so a document written by the old code
     * still reads right; see `fieldVisibility` below.
     */
    isPrivate: { type: Boolean, default: false },
  },
  { _id: false }
);

/** General card: what the card is about. Ids come from the catalog. */
const generalSchema = new mongoose.Schema(
  {
    _id: false,
    categoryId: { type: String, trim: true, maxlength: 40, default: null },
    categorySlug: { type: String, trim: true, maxlength: 60, default: null },
    categoryLabel: { type: String, trim: true, maxlength: 60, default: null },
    activityId: { type: String, trim: true, maxlength: 40, default: null },
    activity: { type: String, trim: true, maxlength: 60, default: null },
    // Typed by the owner because the catalog did not have it ("Add Pickleball").
    activityPending: { type: Boolean, default: false },
    team: { type: String, trim: true, maxlength: 80, default: null },
    tags: { type: [{ type: String, trim: true, maxlength: 30 }], default: [] },
  },
  { _id: false }
);

/** Company, Professional and Business cards: the work around the person. */
const workSchema = new mongoose.Schema(
  {
    _id: false,
    // Company name, or the business name on a Business card.
    company: { type: String, trim: true, maxlength: 80, default: null },
    domain: { type: String, trim: true, lowercase: true, maxlength: 120, default: null },
    department: { type: String, trim: true, maxlength: 80, default: null },
    profession: { type: String, trim: true, maxlength: 80, default: null },
    industry: { type: String, trim: true, maxlength: 80, default: null },
    experience: { type: String, trim: true, maxlength: 40, default: null },
    openToWork: { type: Boolean, default: false },
  },
  { _id: false }
);

/**
 * The Work email badge. Written only by the server once a work-email code checks
 * out (BE-5); never accepted from a client, which is why the validator has no key
 * for it.
 */
const badgeSchema = new mongoose.Schema(
  {
    _id: false,
    type: { type: String, enum: ['work_email'], required: true },
    email: { type: String, trim: true, lowercase: true, required: true },
    domain: { type: String, trim: true, lowercase: true, required: true },
    verifiedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { _id: false }
);

/**
 * Business verification (BE-6), on a Business card. Server-written only.
 *
 * The badge is earned by a person checking a public page (Instagram, Maps,
 * Justdial) that shows the business name and phone. It holds while the card's
 * `work.company` is still the name that was approved and the yearly check has
 * not run out; a rename therefore drops it at once. A re-check in review keeps
 * the current badge until `expiresAt` — team cards keep working meanwhile.
 * The request itself (phone, link, reviewer note) lives in BusinessVerification.
 */
export const BUSINESS_CHECK_STATUSES = ['none', 'pending', 'approved', 'needs_changes', 'closed'];
const businessCheckSchema = new mongoose.Schema(
  {
    _id: false,
    status: { type: String, enum: BUSINESS_CHECK_STATUSES, default: 'none' },
    approvedName: { type: String, default: null },
    checkedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
  },
  { _id: false }
);

/** Does this card show Verified business right now? */
export const businessVerified = (card) => {
  const check = card.businessCheck;
  return Boolean(
    card.kind === 'business' &&
      check?.approvedName &&
      check.status !== 'closed' &&
      check.expiresAt &&
      new Date(check.expiresAt) > new Date() &&
      check.approvedName === card.work?.company
  );
};

const cardSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },

    kind: { type: String, enum: [...CARD_KINDS, ...LEGACY_CARD_KINDS], default: 'general' },
    status: { type: String, enum: CARD_STATUSES, default: 'published' },

    // The owner's own name for the card: "Cricket", "Zerodha", "Bloom Salon".
    title: { type: String, trim: true, maxlength: 60, required: true },
    // Name printed on the card. Null means "use my profile name".
    name: { type: String, trim: true, maxlength: 80, default: null },
    // Role in the activity, job title, or role in the business.
    role: { type: String, trim: true, maxlength: 80, default: null },
    headline: { type: String, trim: true, maxlength: 120, default: null },
    bio: { type: String, trim: true, maxlength: 300, default: null },
    city: { type: String, trim: true, maxlength: 60, default: null },

    general: { type: generalSchema, default: null },
    work: { type: workSchema, default: null },
    badge: { type: badgeSchema, default: null },
    businessCheck: { type: businessCheckSchema, default: null },
    // BE-9: taken down by a reviewer after reports. Switched off and locked —
    // the owner sees it (and why) but cannot switch it back on.
    moderation: {
      type: new mongoose.Schema(
        {
          removedAt: { type: Date, required: true },
          reason: { type: String, maxlength: 300 },
          by: String,
          // 6 Dec: how the card stood before it was taken down, so an undo puts it back the same way.
          // Missing on removals made before then (restore infers it).
          wasActive: Boolean,
          wasPrimary: Boolean,
        },
        { _id: false }
      ),
      default: null,
    },
    // BE-7: the Business card's shared "Show invite QR" — one code for the
    // business, good for 24 hours, scanned at the business. Server-only.
    teamInvite: {
      type: new mongoose.Schema(
        { token: { type: String, required: true }, issuedAt: Date, expiresAt: Date },
        { _id: false }
      ),
      default: null,
    },

    fields: { type: [cardFieldSchema], default: [] },

    /**
     * Presentation, stored as tokens rather than as CSS. The client owns how a
     * card looks; this owns which of its looks was chosen. `preset` and `accent`
     * are the pre-Card-Studio tokens, kept for old cards.
     */
    theme: {
      preset: { type: String, trim: true, maxlength: 40, default: 'default' },
      accent: { type: String, trim: true, maxlength: 20, default: null },
      format: { type: String, enum: CARD_FORMATS, default: 'classic' },
      colour: { type: String, enum: CARD_COLOURS, default: 'pitch' },
      surface: { type: String, enum: CARD_SURFACES, default: 'dark' },
      element: { type: String, enum: CARD_ELEMENTS, default: 'none' },
    },

    // The card's own photo (or a business logo), deliberately not the profile avatar.
    photoKey: { type: String, default: null },
    // Business cards: up to GALLERY_MAX photos of the place (Add a detail → Photos).
    galleryKeys: { type: [String], default: undefined },

    /**
     * The public handle in a shared card link, and what a scanned QR resolves
     * through. Random rather than derived from the title, so card URLs cannot be
     * enumerated. Drafts have one too but never resolve.
     */
    slug: { type: String, required: true, unique: true },

    reach: { type: String, enum: CARD_REACH, default: 'everyone' },
    // "Show in hotspots" on the General card preview.
    showInHotspots: { type: Boolean, default: true },
    // BE-13: with a Work email badge, list me on my company's page. Owner-only.
    listOnCompanyPage: { type: Boolean, default: true },
    // Who sees each work detail (Card fields screen): key → public | connect |
    // hidden. Keys: company, department, profession, industry, experience, city.
    // Missing key = public. Applied to non-owners in toCardJson.
    detailVisibility: { type: Map, of: { type: String, enum: FIELD_VISIBILITIES }, default: undefined },
    // The card shown first (My ID, hotspot check-in). At most one per user.
    isPrimary: { type: Boolean, default: false },

    /**
     * Switched off (archived) rather than deleted: links already handed out stop
     * resolving without the card's contents being lost. `archivedAt` records when.
     */
    isActive: { type: Boolean, default: true },
    archivedAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },

    viewCount: { type: Number, default: 0, min: 0 },
    lastSharedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        delete ret.photoKey;
        delete ret.galleryKeys;
        return ret;
      },
    },
  }
);

// The studio list: my cards, active first, newest first within that.
cardSchema.index({ userId: 1, isActive: -1, createdAt: -1 });
cardSchema.index({ 'teamInvite.token': 1 }, { sparse: true });
/**
 * At most one primary card per user, enforced by the database. The controller
 * clears the old primary before setting the new one; this index is what makes two
 * "set primary" requests landing together fail loudly instead of leaving two
 * primaries. Partial, so it only holds the primary cards (one per user) and also
 * serves the "which card is primary" lookup. Replaces the plain
 * { userId, isPrimary } index — run `npm run migrate:cards-be3 -- --write` once.
 */
export const PRIMARY_INDEX = 'one_primary_per_user';
// BE-13 company pages: people with a badge at a domain.
cardSchema.index({ 'badge.domain': 1 }, { name: 'company_page', partialFilterExpression: { 'badge.domain': { $exists: true } } });
cardSchema.index({ userId: 1 }, { name: PRIMARY_INDEX, unique: true, partialFilterExpression: { isPrimary: true } });

/**
 * A row's effective visibility, reading old documents too: a row written before
 * `visibility` existed has the default `public` plus `isPrivate: true`.
 */
export const fieldVisibility = (field) =>
  field.isPrivate && (field.visibility ?? 'public') === 'public' ? 'hidden' : field.visibility ?? 'public';

export const Card = mongoose.model('Card', cardSchema);
