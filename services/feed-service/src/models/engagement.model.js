import mongoose from 'mongoose';

/**
 * One row per (target, user) for every kind of engagement, each with a unique
 * compound index.
 *
 * The index is what makes these operations safe, not the controller: two taps of
 * the heart arriving at once both try to insert, one gets a duplicate-key error,
 * and the counter is incremented only for the insert that actually created a
 * row. Without it, double-tapping would inflate the count.
 */

const stamped = {
  timestamps: { createdAt: true, updatedAt: false },
  toJSON: {
    transform: (doc, ret) => {
      ret.id = ret._id;
      delete ret._id;
      delete ret.__v;
      return ret;
    },
  },
};

const postLikeSchema = new mongoose.Schema(
  {
    postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Post', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  stamped
);
postLikeSchema.index({ postId: 1, userId: 1 }, { unique: true });

const commentLikeSchema = new mongoose.Schema(
  {
    commentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Comment', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  stamped
);
commentLikeSchema.index({ commentId: 1, userId: 1 }, { unique: true });

const savedPostSchema = new mongoose.Schema(
  {
    postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Post', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  stamped
);
savedPostSchema.index({ postId: 1, userId: 1 }, { unique: true });
// The bookmarks screen: my saves, most recent first.
savedPostSchema.index({ userId: 1, createdAt: -1 });

/**
 * Views are counted per viewer, not per playback.
 *
 * "100k views" meaning 100k distinct people is a number that means something;
 * counting every replay would let one user inflate it by scrolling back and
 * forth. Anonymous viewers arriving through a share link are not counted at all,
 * because there is no id to deduplicate them by.
 */
const postViewSchema = new mongoose.Schema(
  {
    postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Post', required: true, index: true },
    userId: { type: String, required: true, index: true },
  },
  stamped
);
postViewSchema.index({ postId: 1, userId: 1 }, { unique: true });

export const PostLike = mongoose.model('PostLike', postLikeSchema);
export const CommentLike = mongoose.model('CommentLike', commentLikeSchema);
export const SavedPost = mongoose.model('SavedPost', savedPostSchema);
export const PostView = mongoose.model('PostView', postViewSchema);
