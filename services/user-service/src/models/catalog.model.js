import mongoose from 'mongoose';

/**
 * Every catalog collection in one file — they share the same shape (slug, label,
 * ordering, active flag) and are always maintained together by admins.
 */

const jsonTransform = {
  transform: (doc, ret) => {
    ret.id = ret._id;
    delete ret._id;
    delete ret.__v;
    return ret;
  },
};

// --- step 3: industries -----------------------------------------------------

const industrySchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

export const Industry = mongoose.model('Industry', industrySchema);

// --- step 3: skills ---------------------------------------------------------

const skillSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 60 },
    // "+ Add custom" on the design. Custom entries start unapproved and are
    // promoted once enough profiles use them, which stops "Figma", "figma" and
    // "FIgma" becoming three separate skills.
    isCustom: { type: Boolean, default: false },
    usageCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

export const Skill = mongoose.model('Skill', skillSchema);

// --- step 4: countries ------------------------------------------------------

const countrySchema = new mongoose.Schema(
  {
    // ISO 3166-1 alpha-2, e.g. IN
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      minlength: 2,
      maxlength: 2,
    },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    // Emoji works with no upload at all; flagKey holds an uploaded image when
    // the design wants real artwork instead.
    flagEmoji: { type: String, trim: true, default: null },
    flagKey: { type: String, default: null },
    dialCode: { type: String, trim: true, default: null },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

export const Country = mongoose.model('Country', countrySchema);

// --- step 4: document types, per country ------------------------------------

const documentTypeSchema = new mongoose.Schema(
  {
    countryCode: { type: String, required: true, uppercase: true, trim: true, index: true },
    slug: { type: String, required: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    iconKey: { type: String, default: null },
    // Which documents that country insists on, as opposed to merely accepting.
    isMandatory: { type: Boolean, default: false },
    requiresBackSide: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

// A slug is unique within a country, not globally — "national-id" exists in many.
documentTypeSchema.index({ countryCode: 1, slug: 1 }, { unique: true });

export const DocumentType = mongoose.model('DocumentType', documentTypeSchema);

// --- step 5: interest categories and interests ------------------------------

const interestCategorySchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    // Artwork for the tile. Step 5 selects categories, so the picture the user
    // taps belongs here rather than on the individual interests.
    imageKey: { type: String, default: null },
    // Small coloured glyph for the category filter chips (feed, map, nearby).
    // Separate from imageKey: the chip is an icon, the step-5 tile a photo.
    iconKey: { type: String, default: null },
    /**
     * The tint on the "BROWSE BY CATEGORY" tiles on Search — Sports indigo,
     * Music green. `#RRGGBB`. Stored with the category rather than hardcoded in
     * the app, so a category an admin adds next month arrives with its colour
     * instead of falling back to grey until a release.
     */
    color: { type: String, default: null, match: /^#[0-9a-fA-F]{6}$/ },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

export const InterestCategory = mongoose.model('InterestCategory', interestCategorySchema);

const interestSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InterestCategory',
      required: true,
      index: true,
    },
    // Background artwork for the tile.
    imageKey: { type: String, default: null },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

export const Interest = mongoose.model('Interest', interestSchema);
