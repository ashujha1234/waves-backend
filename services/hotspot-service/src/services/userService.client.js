import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * The only door to user-service.
 *
 * Interests, categories and profiles live in waves_user, owned by user-service.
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
    /**
     * The upstream status is carried in `details`, not just collapsed into 502.
     *
     * Everything that is not an auth failure becomes a 502 to the caller, which is
     * the right default — a client of *this* service should not be told that some
     * other service 404'd. But a few callers genuinely need to tell "upstream said
     * no" from "upstream is broken": an unknown card code is an answer, and
     * reporting it as a lookup outage told a host the system was down when the
     * truth was that the code was wrong.
     */
    throw new ApiError(
      response.status === 401 || response.status === 403 ? response.status : 502,
      `user-service returned ${response.status} for ${path}`,
      { upstreamStatus: response.status }
    );
  }

  return response.json();
};

// The interest catalog changes rarely and is read on every hotspot write, so a
// short in-process cache saves a round trip without risking stale data for long.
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
 * The slug behind an activity id — `football` for the ObjectId the create form
 * sends.
 *
 * Requirements are mapped to activities by slug, so the id arriving in
 * `?activityId=` has to be translated before the catalog can be filtered. Reads
 * the same cached catalog as everything else here, so this is a Map lookup on
 * the common path rather than a round trip.
 *
 * Returns null for an id in no category. The caller decides what that means: the
 * requirements list treats it as an unknown activity and returns only the
 * universal rows, which is honest — nothing activity-specific can apply to an
 * activity that does not exist.
 */
export const resolveActivitySlug = async (token, activityId) => {
  if (!activityId) return null;

  const find = (categories) => {
    for (const category of categories) {
      const match = category.interests?.find((entry) => entry.id === activityId);
      if (match) return match.slug;
    }
    return null;
  };

  const slug = find(await getInterestCatalog(token));
  // Same reason as `resolveCategoryAndActivity`: an activity added seconds ago
  // would miss the cache, and one re-fetch is cheaper than a wrong answer.
  return slug ?? find(await getInterestCatalog(token, { force: true }));
};

/**
 * Validates that the activity exists and really belongs to the category, then
 * returns the denormalised copies stored on the hotspot. Checking the pairing
 * matters: "Football" under "Music" would otherwise be accepted and render as a
 * nonsense filter later.
 */
export const resolveCategoryAndActivity = async (token, categoryId, activityId) => {
  let categories = await getInterestCatalog(token);
  let category = categories.find((entry) => entry.id === categoryId);

  // A brand-new category added seconds ago would miss the cache; re-fetch once
  // before calling it invalid.
  if (!category) {
    categories = await getInterestCatalog(token, { force: true });
    category = categories.find((entry) => entry.id === categoryId);
  }

  if (!category) throw new ApiError(400, 'Unknown category');

  const activity = category.interests.find((entry) => entry.id === activityId);
  if (!activity) {
    throw new ApiError(400, `Activity does not belong to category "${category.label}"`);
  }

  return {
    category: { id: category.id, slug: category.slug, label: category.label },
    activity: {
      id: activity.id,
      slug: activity.slug,
      label: activity.label,
      imageUrl: activity.imageUrl ?? null,
    },
  };
};

/**
 * The interest categories this person picked at step 5, for "Recommended".
 *
 * Cached briefly per viewer: a recommendation list is read far more often than
 * the selection changes, and the cost of being a few seconds stale is that one
 * newly-added category takes a moment to influence the list.
 *
 * Degrades to an empty list rather than failing. A recommendations screen with
 * generic results is still a screen; a 502 is not.
 */
const interestCache = new Map();

export const getMyInterestCategoryIds = async (token) => {
  const cached = interestCache.get(token);
  if (cached && cached.expiresAt > Date.now()) return cached.ids;

  try {
    const body = await request('/users/me/feed-context', token);
    const ids = body.data?.interestCategoryIds ?? [];
    interestCache.set(token, {
      ids,
      expiresAt: Date.now() + env.userService.catalogCacheSeconds * 1000,
    });
    return ids;
  } catch (error) {
    logger.warn('Interest lookup failed, recommending without it:', error.message);
    return [];
  }
};

/**
 * Profile cards for the host and the participant avatar stack.
 *
 * A failure here degrades rather than breaks: a hotspot is still perfectly
 * readable without avatars, so an outage in user-service must not turn the
 * detail screen into a 502.
 */
export const getProfiles = async (token, userIds) => {
  const unique = [...new Set(userIds)].filter(Boolean);
  if (!unique.length) return new Map();

  /**
   * Chunked, because `/users/bulk` refuses more than 100 ids with a 400.
   *
   * One page used to be one host per card and stayed well inside that. Now the
   * avatar stack is resolved from the same call — up to three more ids per card —
   * so a twenty-item page asks for as many as eighty, and a larger page size
   * would have crossed the line. Without this the symptom is a whole feed
   * rendering with no names at all, because the single request 400s and the catch
   * below returns an empty map.
   *
   * Sequential rather than parallel: this is a fallback for an unusually large
   * page, not the common path, and firing five at once at user-service to draw
   * one screen is the wrong trade.
   */
  const CHUNK = 100;
  const profiles = new Map();

  try {
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      // eslint-disable-next-line no-await-in-loop -- see the note above
      const body = await request(`/users/bulk?ids=${slice.join(',')}`, token);
      for (const profile of body.data) profiles.set(profile.userId, profile);
    }
    return profiles;
  } catch (error) {
    logger.warn('Profile lookup failed, rendering without profile data:', error.message);
    /**
     * Whatever resolved before the failure is kept rather than thrown away. A
     * partial page of names beats a page of blanks, and every caller already
     * treats a missing id as "no profile".
     */
    return profiles;
  }
};

/**
 * The caller's accepted connections — the "Connections" tab of the invite picker.
 *
 * Uses the ids-only endpoint feed-service already relies on. The full cards come
 * from `getProfiles` afterwards, on the page actually being shown, so inviting
 * from a 400-connection list does not ship 400 profile cards to build one screen.
 *
 * Degrades to an empty list: the picker still has Nearby, and an unreachable
 * user-service should thin the options rather than break the screen.
 */
export const getConnectionIds = async (token) => {
  try {
    const body = await request('/users/me/connections/ids', token);
    return body.data?.connectionIds ?? [];
  } catch (error) {
    logger.warn('Connection lookup failed, inviting without it:', error.message);
    return [];
  }
};

/**
 * People near the caller who are not already connected — the "Nearby" tab.
 *
 * Deliberately reuses `/users/suggestions` rather than asking for raw
 * coordinates. That endpoint already excludes people you are connected to and
 * already refuses to hand out exact distances, returning a band instead. Adding
 * a second nearby-people path here would mean a second place where that privacy
 * decision could be got wrong.
 */
export const getNearbyCandidates = async (token, { limit = 20 } = {}) => {
  try {
    const body = await request(`/users/suggestions?limit=${limit}`, token);
    return body.data?.suggestions ?? [];
  } catch (error) {
    logger.warn('Nearby lookup failed, inviting without it:', error.message);
    return [];
  }
};

/**
 * How many connections the caller shares with each of these accounts — the
 * "12 mutuals" line on a join-request card.
 *
 * Batched into one call because the request list renders a dozen cards at once
 * and a lookup per card would be a dozen round trips for one screen.
 */
export const getMutualCounts = async (token, userIds) => {
  const unique = [...new Set(userIds)].filter(Boolean);
  if (!unique.length) return new Map();

  try {
    const body = await request(`/users/me/mutuals?ids=${unique.join(',')}`, token);
    return new Map(Object.entries(body.data?.mutuals ?? {}));
  } catch (error) {
    logger.warn('Mutual count lookup failed, omitting counts:', error.message);
    return new Map();
  }
};

/**
 * Turns a scanned digital ID card into the account it belongs to.
 *
 * The QR on an attendee's card is the check-in mechanism on the attendees
 * screen. Resolution happens in user-service because that is where cards live;
 * this service only ever learns a userId, and never what else is on the card.
 *
 * Unlike the other helpers this one does **not** degrade quietly. A scan that
 * silently resolves to nobody would look to the host like a card that does not
 * work, and they would keep scanning it.
 */
export const resolveCardCode = async (token, code) => {
  try {
    const body = await request(`/cards/resolve?code=${encodeURIComponent(code)}`, token);
    return body.data?.userId ?? null;
  } catch (error) {
    /**
     * A 404 means "no card with that code", which is an **answer**, not a failure.
     *
     * `request` turns every non-2xx into a 502, so a genuinely unknown code was
     * reaching the scanner as "card lookup is unavailable right now — check them
     * in by name" while user-service was up and had answered perfectly clearly.
     * The host was told the system was broken when the truth was that the code was
     * wrong.
     *
     * Everything else still throws, so a real outage keeps its own message.
     *
     * Read from `details.upstreamStatus` rather than `statusCode`: `request`
     * deliberately collapses non-auth failures to 502 for the caller, so the
     * upstream 404 is only visible there.
     */
    if (error.details?.upstreamStatus === 404) return null;
    throw error;
  }
};
