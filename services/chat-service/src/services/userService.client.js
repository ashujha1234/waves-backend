import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * The only door to user-service.
 *
 * Two kinds of call, on purpose:
 *
 * - **Internal** (`X-Internal-Key`): privacy, blocks, "are these two
 *   connected". These are rules chat enforces on someone *else's* behalf — the
 *   recipient's `messagesFrom`, the recipient's block — so the sender's token
 *   could not read them anyway.
 * - **Forwarded token**: profile cards. The viewer's own token means the online
 *   dot and the blocked placeholders come back exactly as that viewer may see
 *   them, with no rule copied into this service.
 *
 * Rule lookups fail **closed** (a 502), because guessing would either let a
 * blocked person through or silently drop a message. Profile cards fail
 * **open** (an empty map), because a thread without avatars is still a thread.
 */

const base = () => `${env.userService.url}${env.apiPrefix}`;

const fetchJson = async (path, headers, { method = 'GET', body } = {}) => {
  let response;
  try {
    response = await fetch(`${base()}${path}`, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(env.userService.timeoutMs),
    });
  } catch (error) {
    throw new ApiError(502, `user-service unreachable: ${error.message}`, undefined, 'UPSTREAM_UNAVAILABLE');
  }

  if (!response.ok) {
    throw new ApiError(
      response.status === 401 || response.status === 403 ? response.status : 502,
      `user-service returned ${response.status} for ${path}`,
      undefined,
      response.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : undefined
    );
  }

  return response.json();
};

const internal = (path) => fetchJson(path, { 'x-internal-key': env.internalApiKey });
const asViewer = (path, token) => fetchJson(path, { authorization: `Bearer ${token}` });

// --- short cache for the rule lookups ----------------------------------------

/**
 * Every send reads the recipient's privacy and both block lists, so these are
 * cached for a few seconds. Short, because a block has to bite promptly; and
 * `forget()` drops a user's entries the moment chat itself learns something
 * changed (slice 5 calls it on block / unblock).
 */
const cache = new Map();

const cached = async (key, load) => {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await load();
  cache.set(key, { value, expiresAt: Date.now() + env.userService.lookupCacheSeconds * 1000 });
  return value;
};

export const forget = (userId) => {
  for (const key of cache.keys()) {
    if (key.includes(`:${userId}`)) cache.delete(key);
  }
};

// --- rules ------------------------------------------------------------------

/**
 * `{ messagesFrom: 'everyone' | 'connections' | 'nobody', readReceipts, shareStatus, visibility }`.
 * A user with no profile row gets the schema defaults from user-service itself.
 */
export const getPrivacy = (userId) =>
  cached(`privacy:${userId}`, async () => (await internal(`/internal/users/${userId}/privacy`)).data);

/** Everyone hidden from this user by a block, in either direction, as a Set. */
export const getBlockedIds = (userId) =>
  cached(`blocked:${userId}`, async () => new Set((await internal(`/internal/users/${userId}/blocked-ids`)).data.ids.map(String)));

/** `{ connected, blocked }` for a pair. `blocked` is either direction. */
export const getRelationship = (userId, otherId) =>
  cached(`pair:${userId}:${otherId}`, async () =>
    (await internal(`/internal/users/${userId}/connected?with=${encodeURIComponent(otherId)}`)).data
  );

/**
 * The categories a user picked at step 5, in their order, as `{ id, slug, label }`.
 * Fails open to [] — a 1:1 filed under no chip still shows under All, which is
 * better than refusing to open the chat.
 */
export const getInterestCategories = async (userId) => {
  try {
    return await cached(
      `interests:${userId}`,
      async () => (await internal(`/internal/users/${userId}/interest-categories`)).data.categories
    );
  } catch (error) {
    logger.warn(`Interest lookup for ${userId} failed, filing chat under no category:`, error.message);
    return [];
  }
};

/**
 * The interest catalog's categories (`{ id, slug, label }`), for a group's
 * category chip. Cached for a few minutes; it changes only when an admin edits
 * the catalog.
 */
let catalog = { expiresAt: 0, categories: [] };
export const getCatalogCategories = async (token) => {
  if (catalog.expiresAt > Date.now()) return catalog.categories;
  const body = await asViewer('/catalog/interest-categories', token);
  catalog = {
    categories: body.data.categories.map((c) => ({ id: String(c.id), slug: c.slug, label: c.label })),
    expiresAt: Date.now() + 5 * 60 * 1000,
  };
  return catalog.categories;
};

/**
 * The viewer's accepted connections, read with their own token from the
 * endpoint feed-service already uses. Presence goes only to these people.
 */
export const getConnectionIds = async (token) => {
  const body = await asViewer('/users/me/feed-context', token);
  return (body.data?.connectionIds ?? []).map(String);
};

/**
 * Stamps (`online: true`) or clears (`online: false`) the `lastSeenAt` behind
 * every `isOnline` user-service hands out, so an open socket is all the app
 * needs to show as online — no heartbeat call of its own. `at` orders a clear
 * against a newer stamp (see user-service's internal setPresence).
 */
export const setPresence = (userIds, online, at = new Date()) =>
  fetchJson('/internal/presence', { 'x-internal-key': env.internalApiKey }, {
    method: 'POST',
    body: { userIds: userIds.map(String), online, at: at.toISOString() },
  });

// --- profile cards ----------------------------------------------------------

/**
 * The sender's own card, for the name on a message they send — read on every
 * send, so kept for a minute per person (their own card looks the same to
 * them whatever token reads it). A rename shows up within that minute.
 */
const ownCards = new Map();
export const getOwnCard = async (token, userId) => {
  const hit = ownCards.get(String(userId));
  if (hit && hit.expiresAt > Date.now()) return hit.card;
  const card = (await getProfiles(token, [userId])).get(String(userId)) ?? null;
  if (card) ownCards.set(String(userId), { card, expiresAt: Date.now() + 60 * 1000 });
  return card;
};

/**
 * Cards for inbox rows, thread headers and member lists, as the viewer may see
 * them: `isOnline` only for their accepted connections, blocked and deleted
 * people as `hidden: true` placeholders. 100 ids per call is user-service's
 * ceiling, so larger sets are split.
 */
export const getProfiles = async (token, userIds) => {
  const unique = [...new Set(userIds.map(String))].filter(Boolean);
  const profiles = new Map();
  if (!unique.length) return profiles;

  const chunks = [];
  for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));

  try {
    const pages = await Promise.all(chunks.map((ids) => asViewer(`/users/bulk?ids=${ids.join(',')}`, token)));
    for (const page of pages) for (const profile of page.data) profiles.set(String(profile.userId), profile);
  } catch (error) {
    logger.warn('Profile lookup failed, rendering without profile data:', error.message);
  }

  return profiles;
};

// --- Chat with support: the ticket side lives in user-service ----------------

const internalSend = (path, method, body) =>
  fetchJson(path, { 'x-internal-key': env.internalApiKey }, { method, body });

/** A new SP- ticket for a support chat episode. */
export const createChatTicket = async ({ userId, conversationId, message, topic }) =>
  (await internalSend('/internal/support/chat-tickets', 'POST', { userId, conversationId, message, topic })).data;

/** Mirror a status change or the rating onto the ticket. Fire and forget. */
export const updateChatTicket = (ref, { status, rating, by }) =>
  internalSend(`/internal/support/chat-tickets/${encodeURIComponent(ref)}`, 'PATCH', { status, rating, by }).catch(() => null);

/** The agent's "Past tickets" for one user. */
export const listUserTickets = async (userId) =>
  (await internal(`/internal/support/users/${encodeURIComponent(userId)}/tickets`)).data;

/**
 * #88: one of the sender's own cards, read with their token, before a card
 * message goes out. GET /cards/{id} only answers the owner, so someone else's
 * card is the same "not available" as a missing one. Drafts and archived
 * cards are refused here: a link to them would not open.
 */
export const getMyCardForShare = async (token, cardId) => {
  let response;
  try {
    response = await fetch(`${base()}/cards/${encodeURIComponent(cardId)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(env.userService.timeoutMs),
    });
  } catch (error) {
    throw new ApiError(502, `user-service unreachable: ${error.message}`, undefined, 'UPSTREAM_UNAVAILABLE');
  }
  if (response.status === 404 || response.status === 400 || response.status === 403) {
    throw new ApiError(404, 'This card is not available to share', undefined, 'CARD_NOT_FOUND');
  }
  if (!response.ok) throw new ApiError(502, `user-service returned ${response.status}`, undefined, 'UPSTREAM_UNAVAILABLE');
  const card = (await response.json()).data;
  if (!card || card.status !== 'published' || card.isActive === false) {
    throw new ApiError(400, 'Publish this card before sharing it', undefined, 'CARD_NOT_LIVE');
  }
  return card;
};
