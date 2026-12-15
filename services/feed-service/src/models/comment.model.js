import mongoose from 'mongoose';

const commentSchema = new mongoose.Schema(
  {
    postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Post', required: true, index: true },
    authorId: { type: String, required: true, index: true },
    body: { type: String, required: true, trim: true, maxlength: 1000 },

    /**
     * null for a top-level comment, the parent's id for a reply.
     *
     * One level only — the design shows a flat list with a "Reply" link, and a
     * reply-to-a-reply has nowhere to render. The controller rejects a parent
     * that is itself a reply.
     */
    parentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Comment', default: null, index: true },

    likeCount: { type: Number, default: 0, min: 0 },
    replyCount: { type: Number, default: 0, min: 0 },

    status: { type: String, enum: ['active', 'removed'], default: 'active', index: true },
    removedAt: Date,
    removedBy: String,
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

// The top-level list for one post, newest first.
commentSchema.index({ postId: 1, parentId: 1, createdAt: 1 });

/**
 * Replies under one comment, oldest first — both the preview embedded in the
 * comment list and the cursor-paginated thread endpoint.
 *
 * Those queries start at `parentId` and never mention `postId`, so the index
 * above cannot serve them: its leading key is `postId`, which leaves the sort to
 * be done in memory. `_id` is in here because it is the cursor's tiebreaker.
 */
commentSchema.index({ parentId: 1, createdAt: 1, _id: 1 });

export const Comment = mongoose.model('Comment', commentSchema);
