import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * user-service's internal routes — blocks and privacy settings.
 *
 * A separate client from `userService.client.js` on purpose. That one forwards
 * the caller's own bearer token, so a request can never see more through this
 * service than it could directly. These answer questions *about another person*
 * — "has the host blocked this user", "who does the host take requests from" —
 * that the caller's token is not entitled to ask, so they go service-to-service
 * with the shared `x-internal-key` instead (routes fixed in the 1 Oct 2026
 * own-profile contract).
 *
 * Every helper returns `null` on failure rather than throwing, and the caller
 * decides which way to fail. Today all callers fail **open** (log and carry on):
 * an unreachable user-service must not stop anybody joining a hotspot. See
 * utils/blocking.js.
 */
const call = async (path) => {
  if (!env.internalApiKey) {
    logger.warn(`INTERNAL_API_KEY not set — skipping user-service ${path}`);
    return null;
  }
  try {
    const response = await fetch(`${env.userService.url}${env.apiPrefix}/internal${path}`, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(env.userService.internalTimeoutMs),
    });
    if (!response.ok) {
      logger.warn(`user-service internal ${path} returned ${response.status}`);
      return null;
    }
    const body = await response.json();
    return body?.data ?? null;
  } catch (error) {
    logger.warn(`user-service internal ${path} failed: ${error.message}`);
    return null;
  }
};

/** Everyone this user blocked AND everyone who blocked them. `null` = could not ask. */
export const getBlockedIds = async (userId) => {
  const data = await call(`/users/${encodeURIComponent(userId)}/blocked-ids`);
  return Array.isArray(data?.ids) ? data.ids.map(String) : null;
};

/** `{ messagesFrom, readReceipts, visibility }`, or `null`. */
export const getPrivacy = (userId) => call(`/users/${encodeURIComponent(userId)}/privacy`);

/** `{ connected, blocked }` between two users (blocked = either direction), or `null`. */
export const getRelationship = (userId, otherId) =>
  call(`/users/${encodeURIComponent(userId)}/connected?with=${encodeURIComponent(otherId)}`);

/**
 * `[{ id, slug, imageUrl }]` for every activity, or null on failure. Used only
 * by the hotspot URL refresh (refreshHotspotUrls.js), never on a request path.
 */
export const getInterestImages = () => call('/catalog/interest-images');
