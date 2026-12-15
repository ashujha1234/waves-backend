import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * The only door to user-service.
 *
 * Profiles, the connection graph and the interest catalog live in waves_user.
 * This service reads them over HTTP and never opens that database — the same
 * rule that keeps user-service out of waves_auth.
 *
 * The caller's own bearer token is forwarded rather than a service credential,
 * so a request can never see more through this service than it could see
 * directly.
 */

const request = async (path, token) => {
  const response = await fetch(`${env.userService.url}${env.apiPrefix}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(env.userService.timeoutMs),
  });

  if (!response.ok) {
    throw new ApiError(
      response.status === 401 || response.status === 403 ? response.status : 502,
      `user-service returned ${response.status} for ${path}`
    );
  }

  return response.json();
};

// --- interest catalog -------------------------------------------------------

let catalogCache = { expiresAt: 0, categories: [] };

export const getInterestCatalog = async (token, { force = false } = {}) => {
  if (!force && catalogCache.expiresAt > Date.now()) return catalogCache.categories;

  const body = await request('/catalog/interests', token);
  catalogCache = {
    categories: body.data.categories,
    expiresAt: Date.now() + env.userService.catalogCacheSeconds * 1000,
  };

  return catalogCache.categories;
};

/**
 * Resolves the category chip on a new post. Category level only — the same
 * selection depth profile step 5 uses, not the nested activities the hotspot
 * pickers reach for.
 */
export const resolveCategory = async (token, categoryId) => {
  if (!categoryId) return null;

  let categories = await getInterestCatalog(token);
  let category = categories.find((entry) => entry.id === categoryId);

  // A category added seconds ago would miss the cache; re-fetch once before
  // calling it invalid.
  if (!category) {
    categories = await getInterestCatalog(token, { force: true });
    category = categories.find((entry) => entry.id === categoryId);
  }

  if (!category) throw new ApiError(400, 'Unknown category');

  return { id: category.id, slug: category.slug, label: category.label };
};

// --- feed context: connections, pending requests, chosen interests ----------

/**
 * Cached per viewer for a few seconds.
 *
 * This is read on essentially every feed request, so the round trip matters. The
 * TTL is deliberately short: accepting a connection request should show that
 * person's posts almost immediately, and a stale list means either missing posts
 * or — worse — showing posts to someone who was just disconnected.
 */
const contextCache = new Map();

const EMPTY_CONTEXT = {
  connectionIds: [],
  // Everyone the viewer blocked or was blocked by (user-service, 26 Oct). Their
  // posts, stories and comments are left out everywhere in this service.
  blockedIds: [],
  pendingOutgoing: [],
  pendingIncoming: [],
  interestCategoryIds: [],
  visibility: 'private',
};

/**
 * One call for the three things a feed page needs: who the viewer is connected
 * to, which requests are outstanding in either direction, and which interest
 * categories they picked at step 5.
 */
export const getFeedContext = async (token, viewerId, { force = false } = {}) => {
  const cached = contextCache.get(viewerId);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.context;

  try {
    const body = await request('/users/me/feed-context', token);
    const context = { ...EMPTY_CONTEXT, ...body.data };
    contextCache.set(viewerId, {
      context,
      expiresAt: Date.now() + env.userService.connectionCacheSeconds * 1000,
    });
    return context;
  } catch (error) {
    // Failing closed is the only safe direction. An empty context hides
    // connections-only posts, which is a worse feed; the alternative — assuming
    // everyone is connected — would leak them.
    logger.warn('Feed context lookup failed, treating viewer as unconnected:', error.message);
    return EMPTY_CONTEXT;
  }
};

/**
 * The feed context, sure about one person.
 *
 * The cache can be up to CONNECTION_CACHE_SECONDS old, so someone you connected
 * with a moment ago may not be in it yet — their connections-only post would
 * 404 and a tag would never notify. When `otherId` is missing from the cached
 * list, look again without the cache. Only the "not connected" answer pays for
 * the extra call; a hit costs nothing.
 */
export const getFeedContextKnowing = async (token, viewerId, otherId) => {
  const context = await getFeedContext(token, viewerId);
  if (!otherId || String(otherId) === String(viewerId)) return context;
  if (context.connectionIds.some((id) => String(id) === String(otherId))) return context;
  return getFeedContext(token, viewerId, { force: true });
};

/** True when the viewer and this person have blocked each other, either way. */
export const isBlockedFor = (context, userId) =>
  Boolean(userId) && (context?.blockedIds ?? []).some((id) => String(id) === String(userId));

/** A Mongo clause leaving out blocked authors, for `mergeFilters`; null when there are none. */
export const blockedAuthorFilter = (context) =>
  context?.blockedIds?.length ? { authorId: { $nin: context.blockedIds.map(String) } } : null;

/** Connection ids alone, for the paths that only need to answer "may I read this". */
export const getConnectionIds = async (token, viewerId, options) =>
  (await getFeedContext(token, viewerId, options)).connectionIds;

/**
 * What the Connect button on a card should say, for a batch of authors at once.
 * Derived from the cached context, so rendering twenty cards costs no extra
 * calls.
 */
export const connectionStateFor = (context, authorId) => {
  const id = String(authorId);
  if (context.connectionIds.some((entry) => String(entry) === id)) return 'connected';
  if (context.pendingOutgoing.some((entry) => String(entry) === id)) return 'requested';
  if (context.pendingIncoming.some((entry) => String(entry) === id)) return 'awaiting_your_approval';
  return 'none';
};

export const invalidateConnectionCache = (viewerId) => contextCache.delete(viewerId);

// --- profile cards ----------------------------------------------------------

/**
 * Author cards for the feed, comment rows and the participant-style avatar
 * stacks.
 *
 * A failure here degrades rather than breaks: a post is still readable without
 * the author's avatar, so an outage in user-service must not turn the feed into
 * a 502.
 */
export const getProfiles = async (token, userIds) => {
  const unique = [...new Set(userIds)].filter(Boolean);
  if (!unique.length) return new Map();

  try {
    const body = await request(`/users/bulk?ids=${unique.join(',')}`, token);
    return new Map(body.data.map((profile) => [profile.userId, profile]));
  } catch (error) {
    logger.warn('Profile lookup failed, rendering without profile data:', error.message);
    return new Map();
  }
};

/**
 * The author's own profile visibility, needed before a post is created so the
 * public-visibility rule can be enforced at write time.
 *
 * Unlike the calls above, a *failure* here must not degrade quietly: guessing
 * "public" would let a private account publish publicly. So a broken call is a
 * 502 rather than an assumption.
 *
 * A missing profile is not a failure, though. Someone who skipped the wizard has
 * no profile row yet, and the documented default for a new account is private —
 * so 404 resolves to 'private'. That errs toward the narrower setting, which is
 * the only safe direction to guess in.
 */
export const getMyVisibility = async (token) => {
  const response = await fetch(`${env.userService.url}${env.apiPrefix}/users/me`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(env.userService.timeoutMs),
  });

  if (response.status === 404) return 'private';

  if (!response.ok) {
    throw new ApiError(
      response.status === 401 || response.status === 403 ? response.status : 502,
      `user-service returned ${response.status} for /users/me`
    );
  }

  const body = await response.json();
  const visibility = body.data?.profile?.visibility ?? body.data?.visibility;

  if (visibility !== 'public' && visibility !== 'private') {
    throw new ApiError(502, 'user-service did not report a profile visibility');
  }

  return visibility;
};
