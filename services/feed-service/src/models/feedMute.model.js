import mongoose from 'mongoose';

/**
 * The two "show me less" switches on the post options sheet (screen 90).
 *
 * - **Not interested** hides one post from my Posts and Explore tabs.
 * - **Mute <name>** hides everything one person posts — feed, Explore and the
 *   story row — without disconnecting or telling them. Their profile still
 *   shows their posts if I go and look, which is what separates mute from block.
 *
 * Both are private to the viewer: nothing here changes what anyone else sees,
 * and the muted person is never notified.
 */
const stamped = { timestamps: { createdAt: true, updatedAt: false } };

const hiddenPostSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    postId: { type: mongoose.Schema.Types.ObjectId, ref: 'Post', required: true },
  },
  stamped
);
hiddenPostSchema.index({ userId: 1, postId: 1 }, { unique: true });

const mutedAuthorSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    authorId: { type: String, required: true },
  },
  stamped
);
mutedAuthorSchema.index({ userId: 1, authorId: 1 }, { unique: true });
// The muted list in settings: most recent first.
mutedAuthorSchema.index({ userId: 1, createdAt: -1 });

export const HiddenPost = mongoose.model('HiddenPost', hiddenPostSchema);
export const MutedAuthor = mongoose.model('MutedAuthor', mutedAuthorSchema);

/**
 * What to leave out of my Posts / Explore / story row. Two indexed lookups per
 * page; both lists are small (people hide a handful of posts, mute a few people).
 */
export const loadFeedExclusions = async (viewerId) => {
  const [hidden, muted] = await Promise.all([
    HiddenPost.find({ userId: viewerId }).select('postId').lean(),
    MutedAuthor.find({ userId: viewerId }).select('authorId').lean(),
  ]);
  return {
    hiddenPostIds: hidden.map((row) => row.postId),
    mutedAuthorIds: muted.map((row) => row.authorId),
  };
};

/** The Mongo clauses for those exclusions, for `mergeFilters`. */
export const exclusionFilters = ({ hiddenPostIds, mutedAuthorIds }) => [
  hiddenPostIds.length ? { _id: { $nin: hiddenPostIds } } : null,
  mutedAuthorIds.length ? { authorId: { $nin: mutedAuthorIds } } : null,
];
