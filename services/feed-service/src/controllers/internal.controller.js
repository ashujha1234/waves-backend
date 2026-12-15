import { HiddenPost, MutedAuthor } from '../models/feedMute.model.js';
import { Post } from '../models/post.model.js';
import { Story, StoryView } from '../models/story.model.js';
import { deleteObject } from '../utils/storage.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { invalidateConnectionCache } from '../services/userService.client.js';

/**
 * Called by user-service when a profile's visibility changes. Not a client
 * route — see middlewares/internalAuth.js.
 *
 * Two things happen here, and only one of them is reversible:
 *
 *   public -> private   re-stamp authorVisibility, AND downgrade every existing
 *                       'public' post to 'connections'
 *   private -> public   re-stamp authorVisibility only
 *
 * The asymmetry is deliberate. Narrowing access automatically is safe and is
 * what the user just asked for by going private — leaving old public posts
 * visible to strangers would make "my profile is private" false. Widening
 * automatically is not: posts written for connections were written for
 * connections, and going public must not retroactively publish them.
 *
 * So a user who goes private and then public again has to re-share anything they
 * want public. That is the correct trade — the alternative silently exposes
 * content on a settings toggle.
 */
export const syncAuthorVisibility = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { visibility } = req.body;

  const stamped = await Post.updateMany({ authorId: userId }, { $set: { authorVisibility: visibility } });

  let downgraded = { modifiedCount: 0 };
  if (visibility === 'private') {
    downgraded = await Post.updateMany(
      { authorId: userId, visibility: 'public' },
      { $set: { visibility: 'connections' } }
    );
  }

  logger.info(
    `Author ${userId} is now ${visibility}: re-stamped ${stamped.modifiedCount}, downgraded ${downgraded.modifiedCount}`
  );

  res.status(200).json({
    success: true,
    data: {
      userId,
      visibility,
      postsRestamped: stamped.modifiedCount,
      postsDowngradedToConnections: downgraded.modifiedCount,
    },
  });
});

/**
 * Called when an account is deleted, so its posts stop appearing in other
 * people's feeds. Soft, not hard — comments and likes by other people are still
 * referenced, and a hard delete here would leave those dangling.
 */
export const removeAuthorPosts = asyncHandler(async (req, res) => {
  const { userId } = req.params;

  const result = await Post.updateMany(
    { authorId: userId, status: 'active' },
    { $set: { status: 'removed', removedAt: new Date(), removalReason: 'Account removed' } }
  );

  /**
   * Stories go for real, files included.
   *
   * Unlike a post, a story has nothing worth keeping for an audit trail — it was
   * going to vanish within the day anyway, and nobody else's comments reference
   * it. Leaving the rows would also leave the media on disk until expiry, which
   * is the wrong answer for a deleted account.
   *
   * Note there is no visibility to re-stamp here: stories are connections-only
   * by construction, so a privacy change cannot leave a public one behind — which
   * is why syncAuthorVisibility above touches posts only.
   */
  const stories = await Story.find({ authorId: userId }).lean();
  for (const story of stories) {
    if (story.media?.key) await deleteObject({ key: story.media.key });
    if (story.media?.posterKey) await deleteObject({ key: story.media.posterKey });
  }
  const storyIds = stories.map((story) => story._id);
  await Promise.all([
    Story.deleteMany({ _id: { $in: storyIds } }),
    StoryView.deleteMany({ storyId: { $in: storyIds } }),
    // Their own hide / mute lists, and anyone's mute of them.
    HiddenPost.deleteMany({ userId }),
    MutedAuthor.deleteMany({ $or: [{ userId }, { authorId: userId }] }),
  ]);

  res.status(200).json({
    success: true,
    data: { userId, postsRemoved: result.modifiedCount, storiesRemoved: stories.length },
  });
});

/**
 * user-service calls this when someone's connections or blocks change, so the
 * next feed read fetches a fresh context instead of a cached one up to
 * CONNECTION_CACHE_SECONDS old — a block takes effect at once, and a new
 * connection's posts show at once. Idempotent; nothing cached is a 200 too.
 */
export const contextChanged = asyncHandler(async (req, res) => {
  const dropped = invalidateConnectionCache(req.params.userId);
  res.status(200).json({ success: true, data: { userId: req.params.userId, dropped } });
});
