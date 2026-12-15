import { ApiError } from '../utils/ApiError.js';

/**
 * Who may read a post. Every read path goes through here.
 *
 * The rules, in the order they are applied:
 *
 *   author                     -> always, whatever the visibility
 *   status !== 'active'        -> nobody (admin takedown)
 *   visibility 'private'       -> author only
 *   visibility 'connections'   -> accepted connections
 *   visibility 'public'  + public profile   -> anyone, signed in or not
 *   visibility 'public'  + private profile  -> connections only
 *
 * That last line is the one worth being careful about: a post published while
 * the profile was public, whose author has since gone private. The stored
 * visibility still says 'public', so reading it alone would keep serving the
 * post to strangers. Pairing it with authorVisibility is what makes "my profile
 * is private" true.
 *
 * When a profile flips to private, user-service also asks this service to
 * downgrade those rows from 'public' to 'connections' — so in practice both the
 * stored value and this check agree. The check stays because a downgrade that
 * fails halfway must not open a hole.
 */
export const canViewPost = (post, viewerId, connectionIds = []) => {
  if (!post) return false;

  const authorId = String(post.authorId);
  if (viewerId && authorId === String(viewerId)) return true;

  if (post.status !== 'active') return false;
  if (post.visibility === 'private') return false;

  const isConnected = connectionIds.some((id) => String(id) === authorId);
  if (post.visibility === 'connections') return isConnected;

  // visibility === 'public'
  return post.authorVisibility === 'public' ? true : isConnected;
};

/**
 * 404 rather than 403 for a post the viewer may not see.
 *
 * "You are not allowed to see this post" confirms the post exists, which is
 * itself the information being protected — someone probing share codes or ids
 * learns nothing from a 404.
 */
export const assertCanViewPost = (post, viewerId, connectionIds) => {
  if (!canViewPost(post, viewerId, connectionIds)) {
    throw new ApiError(404, 'Post not found');
  }
  return post;
};

/**
 * The Posts tab draws from three sources:
 *
 *   1. my own posts, whatever their visibility
 *   2. my connections' posts, unless they marked them private
 *   3. **public posts by people I am not connected to, in the interest
 *      categories I picked at step 5**
 *
 * The third is why a Connect button belongs on a feed card: some of these
 * authors are strangers. It is also the only branch that needs the category
 * filter — a stranger's post earns its place by being relevant, whereas a
 * connection's earns it by being a connection.
 *
 * With no interests picked the third branch is dropped entirely rather than left
 * unfiltered. An empty `$in` matches nothing, but leaving the clause out makes
 * that intent explicit instead of relying on it.
 */
export const feedFilter = (viewerId, connectionIds, interestCategoryIds = []) => {
  const sources = [
    { authorId: String(viewerId) },
    {
      authorId: { $in: connectionIds.map(String) },
      visibility: { $in: ['public', 'connections'] },
    },
  ];

  if (interestCategoryIds.length) {
    sources.push({
      // Not me, not a connection — those are already covered above, and
      // repeating them here would surface the same post twice.
      authorId: { $nin: [String(viewerId), ...connectionIds.map(String)] },
      visibility: 'public',
      authorVisibility: 'public',
      'category.id': { $in: interestCategoryIds.map(String) },
    });
  }

  return { status: 'active', $or: sources };
};

/**
 * Explore is discovery: public posts by people the viewer is **not** connected
 * to, media only, ranked by trending.
 *
 * Own posts and connections' posts are excluded because they already have a home
 * in the Posts tab — a grid that repeats what the reader just scrolled past
 * discovers nothing.
 *
 * Both visibility fields are still checked. Filtering on `visibility` alone
 * would surface a private account's older public posts in a discovery grid,
 * which is exactly the leak the two-field design exists to prevent.
 *
 * `windowDays` bounds the ranking. Without it a post that went viral months ago
 * would hold the top of "trending" forever, since the score's age term never
 * decays.
 */
export const exploreFilter = ({ viewerId, connectionIds = [], windowDays } = {}) => {
  const excluded = [viewerId, ...connectionIds].filter(Boolean).map(String);

  return {
    status: 'active',
    visibility: 'public',
    authorVisibility: 'public',
    'media.0': { $exists: true },
    ...(excluded.length ? { authorId: { $nin: excluded } } : {}),
    ...(windowDays
      ? { createdAt: { $gte: new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000) } }
      : {}),
  };
};

/**
 * What visibilities an author may choose, given their own profile setting.
 * A private profile cannot publish publicly — the whole point of being private.
 */
export const allowedVisibilities = (authorVisibility) =>
  authorVisibility === 'public' ? ['public', 'connections', 'private'] : ['connections', 'private'];

export const assertVisibilityAllowed = (visibility, authorVisibility) => {
  if (!allowedVisibilities(authorVisibility).includes(visibility)) {
    throw new ApiError(
      400,
      'Your profile is private, so this post cannot be public. Choose "connections" or "private", or make your profile public first.'
    );
  }
};
