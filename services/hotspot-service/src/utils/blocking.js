import { getBlockedIds, getRelationship } from '../services/userInternal.client.js';

import { ApiError } from './ApiError.js';
import { logger } from './logger.js';

/**
 * Blocks, enforced on the way into a hotspot.
 *
 * **Blocked (either direction) → 404 "Hotspot not found"**, not 403 `BLOCKED`.
 * A 403 would confirm both that the hotspot exists and that a block stands —
 * the second is exactly what a block is meant not to tell the other person.
 * Applied to: request to join, the legacy Join, and accepting an invite.
 *
 * Who may ask to join at all is the hotspot's own Visibility (public /
 * connections only / private — utils/visibility.js). The host-wide
 * `joinRequestsFrom` setting that also gated requests was removed on
 * 13 Oct 2026: the design has no row for it, and Visibility already answers
 * the same question per hotspot.
 *
 * **Fail open.** If user-service cannot be reached, the request is let through
 * and a warning is logged. A block check that makes joining impossible whenever
 * a dependency hiccups is a worse product than one that is briefly lenient; the
 * host still approves every request by hand, so nobody gets in unseen.
 */
const NOT_FOUND = () => new ApiError(404, 'Hotspot not found');

export const assertNotBlocked = async (hostUserId, userId) => {
  if (!hostUserId || !userId || hostUserId === userId) return;
  const rel = await getRelationship(hostUserId, userId);
  if (!rel) {
    logger.warn(`Block check unavailable for ${userId} → host ${hostUserId}; failing open`);
    return;
  }
  if (rel.blocked) throw NOT_FOUND();
};

/** The block check for POST /hotspots/{id}/requests. */
export const assertMayRequest = (hostUserId, userId) => assertNotBlocked(hostUserId, userId);

/**
 * Everyone the host blocked or is blocked by, as a Set — for filtering the
 * invite picker and the send-invites batch. Empty (fail open) if unreachable.
 */
export const blockedSetFor = async (userId) => {
  const ids = await getBlockedIds(userId);
  if (!ids) logger.warn(`Blocked-ids lookup unavailable for ${userId}; not filtering`);
  return new Set(ids ?? []);
};
