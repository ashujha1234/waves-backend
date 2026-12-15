import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * The two numbers in the profile stats bar that this service does not own.
 *
 * "24 Posts · 8 Hotspots · 156 Connections" is one row, and the connections half
 * is a local query. The other two live in feed-service and hotspot-service, and
 * the choice is between this service fetching them once or the client making
 * three requests to draw a single row of text. One request wins, and this is
 * where the fan-out lives.
 *
 * The caller's own bearer token is forwarded rather than the internal key, which
 * matters for somebody else's profile: each service applies its own visibility
 * rules to the count, so a stranger's "24 Posts" is 24 posts *they can see*. A
 * count computed with a service credential would leak the true total.
 *
 * Every failure degrades to `null` rather than throwing. A profile with a missing
 * count is a profile with a dash where a number goes; a 502 is a screen that does
 * not open. `null` is passed through to the client so it can tell "none" from
 * "could not say", which "0" would hide.
 */
const fetchCount = async (label, url, token, pick, timeoutMs) => {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      logger.warn(`${label} returned ${response.status} for a profile count`);
      return null;
    }

    const body = await response.json();
    const value = pick(body);
    return Number.isFinite(value) ? value : null;
  } catch (error) {
    logger.warn(`Could not read the ${label} count:`, error.message);
    return null;
  }
};

export const getPostCount = (token, userId) =>
  fetchCount(
    'feed-service',
    `${env.feedService.url}${env.apiPrefix}/posts/user/${userId}/count`,
    token,
    (body) => body?.data?.count,
    env.feedService.timeoutMs
  );

/**
 * Hotspots **hosted**, not hotspots attended.
 *
 * That is what the profile stats bar counts: the Hotspots tab underneath it lists
 * the ones you run, so a figure that also counted the ones you merely joined
 * would not match the list it sits above.
 *
 * Asked by userId rather than through `/hotspots/me/hosting`, so the same call
 * serves your own profile and somebody else's. The `me` route would only ever
 * answer for the token holder, which would have meant a second code path the day
 * the other-profile screen needed this number.
 */
export const getHostedHotspotCount = (token, userId) =>
  fetchCount(
    'hotspot-service',
    `${env.hotspotService.url}${env.apiPrefix}/hotspots/user/${userId}/count`,
    token,
    (body) => body?.data?.count,
    env.hotspotService.timeoutMs
  );
