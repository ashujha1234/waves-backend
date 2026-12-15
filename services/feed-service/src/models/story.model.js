import mongoose from 'mongoose';

import { env } from '../config/env.js';

export const STORY_MEDIA_TYPES = ['image', 'video'];

/**
 * A story: one piece of media that disappears after a day.
 *
 * **Stories have no `visibility` field, and that is deliberate.** They are always
 * connections-only — the rule is a constant, not a setting, so nobody can
 * misconfigure it and there is no state where a story is public. That also means
 * the privacy flip in internal.controller.js has nothing to downgrade here: a
 * story cannot be public, so going private cannot leave a public one behind.
 *
 * If a host wants strangers to see something, a post is the right tool — it is
 * permanent, categorised, and shows up in interest feeds and search. A thing that
 * vanishes in 24 hours is a poor advert.
 *
 * Expiry is enforced in two places, on purpose:
 *
 *   1. Every read filters `expiresAt > now`, so a lapsed story is invisible the
 *      moment it lapses.
 *   2. A sweeper deletes the *files* first, then the row — see
 *      services/storyCleanup.js. There is deliberately no TTL index: Mongo would
 *      remove rows behind the sweeper's back and leave their media on disk.
 */
const storySchema = new mongoose.Schema(
  {
    // The auth-service account id. Profiles live in user-service, so no ref.
    authorId: { type: String, required: true, index: true },

    media: {
      type: { type: String, enum: STORY_MEDIA_TYPES, required: true },
      key: { type: String, required: true },
      // Video only. Extracted server-side with ffmpeg; null when it failed.
      posterKey: { type: String, default: null },
      durationSeconds: { type: Number, default: null },
      // Measured at upload, rotation already applied — see post.model.js. A
      // story renders full-screen, so this is for letterboxing rather than
      // layout, but it comes free from the same probe.
      width: { type: Number, default: null },
      height: { type: Number, default: null },
      mimeType: { type: String, required: true },
      sizeBytes: { type: Number, required: true },
    },

    /**
     * Any text the user typed with the `Aa` button is already burned into the
     * image by the client before upload, so there is nothing to render here.
     * This is kept only as a plain caption for accessibility and search.
     */
    caption: { type: String, trim: true, maxlength: 280, default: '' },

    location: {
      name: { type: String, trim: true, maxlength: 160, default: null },
      point: {
        type: { type: String, enum: ['Point'], default: undefined },
        coordinates: { type: [Number], default: undefined },
      },
    },

    viewCount: { type: Number, default: 0, min: 0 },
    // Author-only, like viewCount. Moved only by an insert or delete that
    // actually happened — see StoryLike.
    likeCount: { type: Number, default: 0, min: 0 },

    expiresAt: { type: Date, required: true },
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

// The story row: my connections' live stories, newest last within each author.
storySchema.index({ authorId: 1, createdAt: 1 });
// Live filter and the sweeper's lookup. Not a TTL index (see the note above).
storySchema.index({ expiresAt: 1 });

storySchema.statics.expiryFromNow = () =>
  new Date(Date.now() + env.story.ttlHours * 60 * 60 * 1000);

/** Only live stories, ever. Used by every read path. */
export const liveFilter = () => ({ expiresAt: { $gt: new Date() } });

/**
 * One row per (story, viewer).
 *
 * The unique index is what makes the ring state correct: it decides whether this
 * is the first view, and the counter moves only for the insert that created a
 * row. Re-watching cannot inflate the count.
 */
const storyViewSchema = new mongoose.Schema(
  {
    storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

storyViewSchema.index({ storyId: 1, userId: 1 }, { unique: true });
// Views outlive nothing: once the story is gone they are noise, so they expire
// on the same clock.
storyViewSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 2 });

/**
 * One row per (story, liker) — the heart in the story viewer.
 *
 * Same shape and the same reasoning as StoryView: the unique index decides
 * whether a tap is the first, so a double tap cannot inflate the count, and the
 * rows expire on the story's clock.
 */
const storyLikeSchema = new mongoose.Schema(
  {
    storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

storyLikeSchema.index({ storyId: 1, userId: 1 }, { unique: true });
storyLikeSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 2 });

export const Story = mongoose.model('Story', storySchema);
export const StoryView = mongoose.model('StoryView', storyViewSchema);
export const StoryLike = mongoose.model('StoryLike', storyLikeSchema);
