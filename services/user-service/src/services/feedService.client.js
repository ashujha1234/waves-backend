import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { callInternal } from './internalHttp.js';

/**
 * Outbound calls to feed-service.
 *
 * The only one today is telling it a profile's visibility changed, so it can
 * re-stamp that author's posts and downgrade any public ones. That call carries
 * the shared INTERNAL_API_KEY rather than a user token: the decision was already
 * authorised here, and the operation touches every post by the author rather
 * than one row the caller owns.
 *
 * A failure is logged, not thrown. Refusing to save the privacy setting because
 * another service is down would be worse — and feed-service checks
 * `authorVisibility` against the post's own visibility on every read anyway, so
 * a missed notification degrades to posts staying out of Explore rather than
 * leaking into it.
 */
export const notifyVisibilityChange = async (userId, visibility) => {
  if (!env.feedService.url || !env.internalApiKey) {
    logger.warn('feed-service not configured; profile visibility change not propagated');
    return { ok: false, reason: 'not_configured' };
  }

  try {
    const response = await fetch(
      `${env.feedService.url}${env.apiPrefix}/internal/authors/${userId}/visibility`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-key': env.internalApiKey,
        },
        body: JSON.stringify({ visibility }),
        signal: AbortSignal.timeout(env.feedService.timeoutMs),
      }
    );

    if (!response.ok) {
      logger.warn(`feed-service returned ${response.status} for visibility change`);
      return { ok: false, reason: `status_${response.status}` };
    }

    const body = await response.json();
    logger.info(
      `Propagated ${visibility} for ${userId}: ${JSON.stringify(body.data ?? {})}`
    );
    return { ok: true, data: body.data };
  } catch (error) {
    logger.warn('Could not reach feed-service for visibility change:', error.message);
    return { ok: false, reason: error.message };
  }
};

/**
 * Delete account, step 2: feed-service's existing
 * `DELETE /internal/authors/{userId}/posts`.
 *
 * Read from feed-service's internal.routes.js before wiring it: it **soft**
 * removes the author's active posts (`status: 'removed'`, reason "Account
 * removed" — other people's comments and likes still point at them) and
 * hard-deletes their stories with the media files. Only `active` posts are
 * touched, so a retry is a no-op that answers `postsRemoved: 0`. Answers
 * `{ userId, postsRemoved, storiesRemoved }`.
 *
 * Unlike `notifyVisibilityChange` above, a failure here is reported to the
 * caller rather than swallowed: the deletion flow records it and stops, so the
 * next attempt can pick this step up again.
 */
export const removeAuthorPosts = (userId) =>
  callInternal({
    service: 'feed-service',
    baseUrl: env.feedService.url,
    method: 'DELETE',
    path: `/internal/authors/${encodeURIComponent(userId)}/posts`,
    timeoutMs: env.accountDeletion.timeoutMs,
  });

/**
 * Tell feed-service that these people's connections or blocks just changed, so
 * it drops their cached feed context (a block must hide posts at once, not after
 * the cache runs out).
 *
 * Callers await it before answering. Fire-and-forget raced the app's next feed
 * read: the block response could reach the app, and its feed refresh reach
 * feed-service, before the invalidation did, so the blocked person's posts
 * stayed in the feed for up to CONNECTION_CACHE_SECONDS. Never rejects, and the
 * wait is capped short — a slow or down feed-service only means the old
 * context lives on for CONNECTION_CACHE_SECONDS, which must not hold up a block.
 */
const CONTEXT_NOTIFY_MAX_WAIT_MS = 1500;

export const notifyFeedContextChanged = (...userIds) =>
  Promise.all(
    userIds.filter(Boolean).map((userId) =>
      callInternal({
        service: 'feed-service',
        baseUrl: env.feedService.url,
        method: 'POST',
        path: `/internal/users/${encodeURIComponent(String(userId))}/context-changed`,
        timeoutMs: Math.min(env.feedService.timeoutMs, CONTEXT_NOTIFY_MAX_WAIT_MS),
      }).catch(() => {})
    )
  ).then(() => undefined);
