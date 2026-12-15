import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { generateShareCode } from '../utils/shareCode.js';
import { scoreFor } from '../utils/trending.js';

export const POST_VISIBILITIES = ['public', 'connections', 'private'];
export const AUTHOR_VISIBILITIES = ['public', 'private'];
export const MEDIA_TYPES = ['image', 'video'];

const mediaSchema = new mongoose.Schema(
  {
    type: { type: String, enum: MEDIA_TYPES, required: true },
    key: { type: String, required: true },
    // Video only. Extracted server-side with ffmpeg; null when extraction failed.
    posterKey: { type: String, default: null },
    durationSeconds: { type: Number, default: null },
    /**
     * Display dimensions, measured with ffprobe at upload and already corrected
     * for the rotation flag phones write. The Explore grid is a mosaic of
     * differently-shaped tiles, so the client has to know a tile's shape before
     * the bytes arrive or the layout reflows as images load.
     *
     * Null on anything uploaded before this was recorded, and on a file ffprobe
     * could not read — clients fall back to a square.
     */
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    mimeType: { type: String, required: true },
    sizeBytes: { type: Number, required: true },
    originalName: { type: String, trim: true },
  },
  { _id: false }
);

const postSchema = new mongoose.Schema(
  {
    // The auth-service account id. Profiles live in user-service, so there is no
    // ref here — a populate() would cross a service boundary.
    authorId: { type: String, required: true, index: true },

    body: { type: String, trim: true, maxlength: env.post.bodyMaxChars, default: '' },

    visibility: { type: String, enum: POST_VISIBILITIES, default: 'connections', index: true },

    /**
     * Copy of the author's profile visibility at write time.
     *
     * Explore has to exclude posts by private accounts, and this service cannot
     * join against a database it does not own. Denormalising it means Explore is
     * one indexed query instead of a profile lookup per row. user-service calls
     * POST /internal/authors/:userId/visibility whenever a profile flips, which
     * re-stamps every post by that author.
     */
    authorVisibility: { type: String, enum: AUTHOR_VISIBILITIES, default: 'private', index: true },

    // Denormalised interest category — the All / Music / Sports / Art chips.
    category: {
      id: { type: String, default: null },
      slug: { type: String, default: null },
      label: { type: String, default: null },
    },

    location: {
      name: { type: String, trim: true, maxlength: 160, default: null },
      point: {
        type: { type: String, enum: ['Point'], default: undefined },
        coordinates: { type: [Number], default: undefined },
      },
    },

    taggedUserIds: { type: [String], default: [] },

    media: { type: [mediaSchema], default: [] },

    counts: {
      likes: { type: Number, default: 0, min: 0 },
      comments: { type: Number, default: 0, min: 0 },
      views: { type: Number, default: 0, min: 0 },
      saves: { type: Number, default: 0, min: 0 },
    },

    /**
     * Ranking for Explore. Recomputed in the same atomic write as any counter
     * change — see utils/trending.js for the formula and why the age term is
     * fixed at creation rather than decayed at read time.
     */
    trending: {
      score: { type: Number, default: 0, index: true },
    },

    // Random, never derived from _id — see utils/shareCode.js.
    shareCode: { type: String, unique: true, index: true, default: generateShareCode },

    // Soft delete so an admin takedown keeps the audit trail and the counters
    // on other rows stay honest.
    status: { type: String, enum: ['active', 'removed'], default: 'active', index: true },
    removedAt: Date,
    removedBy: String,
    removalReason: { type: String, trim: true, maxlength: 500 },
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

// The Posts tab: my own posts plus my connections', newest first.
postSchema.index({ authorId: 1, createdAt: -1 });
// Explore, newest-first fallback and the trending sort.
postSchema.index({ status: 1, visibility: 1, authorVisibility: 1, createdAt: -1 });
postSchema.index({ status: 1, visibility: 1, authorVisibility: 1, 'trending.score': -1, _id: -1 });
// The Posts tab's third source: public posts in the categories a viewer picked.
postSchema.index({ status: 1, visibility: 1, authorVisibility: 1, 'category.id': 1, createdAt: -1 });
// Category chips.
postSchema.index({ 'category.id': 1, createdAt: -1 });
// Header search over post text.
postSchema.index({ body: 'text' });
postSchema.index({ 'location.point': '2dsphere' }, { sparse: true });

postSchema.virtual('hasMedia').get(function hasMedia() {
  return this.media.length > 0;
});

/**
 * A new post starts with zero engagement, so its score is purely the age term.
 * Set here rather than left at 0, or every fresh post would sort below every
 * scored one and never be discovered.
 */
postSchema.pre('save', function seedTrendingScore(next) {
  if (this.isNew) {
    this.trending.score = scoreFor(this.counts, this.createdAt ?? new Date());
  }
  next();
});

/**
 * A private profile cannot publish publicly.
 *
 * Enforced on the model rather than only in the controller, so no future code
 * path can create a public post for a private account by accident.
 */
postSchema.pre('validate', function guardVisibility(next) {
  if (this.authorVisibility === 'private' && this.visibility === 'public') {
    this.invalidate(
      'visibility',
      'A private profile cannot post publicly. Use "connections" or "private", or make the profile public first.'
    );
  }
  next();
});

export const Post = mongoose.model('Post', postSchema);
