import { PostLike, SavedPost } from '../models/engagement.model.js';
import { buildShareUrl } from '../utils/shareCode.js';
import { buildDimensions, buildPublicUrl } from '../utils/storage.js';

/**
 * Single place that turns a Post document into API shape.
 *
 * Storage keys are internal; clients only ever see resolved URLs. `likedByMe`
 * and `savedByMe` are looked up in bulk for the whole page rather than per row,
 * so a 20-post feed is two extra queries rather than forty.
 */

const toMediaJson = (media) => ({
  type: media.type,
  url: buildPublicUrl(media.key),
  posterUrl: buildPublicUrl(media.posterKey),
  durationSeconds: media.durationSeconds ?? null,
  ...buildDimensions(media),
  mimeType: media.mimeType,
  sizeBytes: media.sizeBytes,
});

export const toPostJson = (
  post,
  { viewerId, likedIds, savedIds, author, taggedProfiles, connectionState } = {}
) => {
  const json = typeof post.toJSON === 'function' ? post.toJSON() : { ...post };
  const id = String(json.id ?? json._id);

  return {
    id,
    authorId: json.authorId,
    author: author ?? null,
    body: json.body,
    visibility: json.visibility,
    category: json.category?.id ? json.category : null,
    location: json.location?.name
      ? {
          name: json.location.name,
          lat: json.location.point?.coordinates?.[1] ?? null,
          lng: json.location.point?.coordinates?.[0] ?? null,
        }
      : null,
    taggedUsers: taggedProfiles ?? [],
    media: (json.media ?? []).map(toMediaJson),
    counts: {
      likes: json.counts?.likes ?? 0,
      comments: json.counts?.comments ?? 0,
      views: json.counts?.views ?? 0,
      saves: json.counts?.saves ?? 0,
    },
    likedByMe: likedIds ? likedIds.has(id) : false,
    savedByMe: savedIds ? savedIds.has(id) : false,
    isMine: Boolean(viewerId) && String(json.authorId) === String(viewerId),
    /**
     * What the Connect button on this card should say. The Posts tab carries
     * strangers' posts now — public posts in the categories the viewer picked —
     * so a card cannot assume its author is already a connection.
     *
     * Resolved from the cached feed context rather than a lookup per card, which
     * is what keeps a twenty-post page at one profile call.
     */
    connectionState: connectionState ?? null,
    shareUrl: buildShareUrl(json.shareCode),
    createdAt: json.createdAt,
    updatedAt: json.updatedAt,
  };
};

/**
 * Explore tiles need far less than a full card — media, counts, nothing else.
 *
 * `likedIds` / `savedIds` are the page-wide sets from `loadViewerState`. Without
 * them `viewerState` reports false, which is what a read with no viewer wants.
 */
export const toExploreJson = (post, { likedIds, savedIds, author, connectionState } = {}) => {
  const primary = post.media?.[0];
  const id = String(post._id ?? post.id);

  return {
    id,
    /**
     * Who posted it. `id` is always here; the rest comes from user-service and
     * is null when that lookup failed, because a grid that renders without an
     * avatar is better than a grid that 502s. This replaces the flat `authorId`
     * that used to sit here — same value, now at `author.id`.
     */
    author: {
      id: String(post.authorId),
      username: author?.username ?? null,
      displayName: author?.displayName ?? null,
      avatarUrl: author?.avatarUrl ?? null,
      isVerified: author?.identityVerified ?? false,
    },
    /**
     * What the Connect button should say — `none`, `requested` or
     * `awaiting_your_approval`.
     *
     * Never `connected`: Explore excludes posts by people the viewer is already
     * connected to, so that state cannot occur here. An `isFollowing` flag would
     * be the same false on every tile and tell a client nothing.
     */
    connectionState: connectionState ?? null,
    // The reel shows the caption under the author (design 49), and Share sends
    // the post's own link — never the raw media URL, which skips visibility.
    body: post.body ?? '',
    shareUrl: buildShareUrl(post.shareCode),
    type: primary?.type ?? 'image',
    thumbnailUrl: buildPublicUrl(primary?.posterKey ?? primary?.key),
    url: buildPublicUrl(primary?.key),
    durationSeconds: primary?.durationSeconds ?? null,
    // The grid is a mosaic, so a tile has to know its own shape before its image
    // loads — otherwise the whole column reflows as each one arrives.
    ...buildDimensions(primary),
    mediaCount: post.media?.length ?? 0,
    /**
     * Every counter the tile reports, in one block. They were once also spelled
     * flat alongside it — `views`, `likes`, `comments` — which meant the same
     * number arrived twice and a reader had to guess which one was authoritative.
     * One shape, one source.
     *
     * No `shares` key: sharing is a link, not an event this service records, so
     * there is nothing to report. A permanent 0 would read as "nobody shared
     * this" rather than "this is not counted".
     */
    stats: {
      likes: post.counts?.likes ?? 0,
      comments: post.counts?.comments ?? 0,
      views: post.counts?.views ?? 0,
    },
    /**
     * Whether *this* viewer already liked or saved the tile, so the full-screen
     * viewer opens with the buttons already filled in instead of showing the
     * wrong state until a second call lands.
     */
    viewerState: {
      isLiked: likedIds ? likedIds.has(id) : false,
      isSaved: savedIds ? savedIds.has(id) : false,
    },
    // Exposed so a client can see why the grid is ordered the way it is, and so
    // the ordering is testable from outside.
    trendingScore: post.trending?.score ?? 0,
    createdAt: post.createdAt,
  };
};

/**
 * Which of these posts the viewer has already liked or saved. Two queries for
 * the whole page — the alternative is a lookup per row, which is what makes
 * feeds slow.
 */
export const loadViewerState = async (viewerId, postIds) => {
  if (!viewerId || !postIds.length) return { likedIds: new Set(), savedIds: new Set() };

  const [likes, saves] = await Promise.all([
    PostLike.find({ userId: viewerId, postId: { $in: postIds } }).select('postId').lean(),
    SavedPost.find({ userId: viewerId, postId: { $in: postIds } }).select('postId').lean(),
  ]);

  return {
    likedIds: new Set(likes.map((row) => String(row.postId))),
    savedIds: new Set(saves.map((row) => String(row.postId))),
  };
};
