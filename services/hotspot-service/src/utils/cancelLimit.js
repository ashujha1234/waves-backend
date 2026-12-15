import { env } from '../config/env.js';
import { HostCancellation } from '../models/hostCancellation.model.js';
import { activeRestriction } from '../models/hostRestriction.model.js';

import { ApiError } from './ApiError.js';

const DAY = 86_400_000;

/**
 * Whether a host may publish right now, and why not.
 *
 * The rule: `limit` cancellations that affected somebody, all inside one
 * `windowDays` stretch, block publishing for `blockDays` from the one that
 * completed the set. Checked over every run of `limit` consecutive
 * cancellations rather than only the latest, so the block is the same whichever
 * order the screens ask in.
 *
 * `recent` is the count inside the window ending now — the "2 of 3" the Cancel
 * screen warns with. A block that has expired does not reset it: an old
 * cancellation still in the window still counts.
 */
export const postingStatus = async (hostUserId, now = new Date()) => {
  const status = await cancelLimitStatus(hostUserId, now);
  // AD-3: an admin hosting suspension blocks the same doors. Additive fields
  // only: `blockReason` says which rule blocks (null when canPost).
  const restriction = await activeRestriction(hostUserId, now);
  if (restriction) {
    return {
      ...status,
      canPost: false,
      blockedUntil: restriction.until ?? null,
      blockReason: 'hosting_suspended',
      suspension: { since: restriction.since, until: restriction.until ?? null, untilReviewed: !restriction.until },
    };
  }
  return { ...status, blockReason: status.canPost ? null : 'cancel_limit', suspension: null };
};

const cancelLimitStatus = async (hostUserId, now) => {
  const limit = env.hotspot.cancelLimitCount;
  const windowDays = env.hotspot.cancelLimitWindowDays;
  const blockDays = env.hotspot.cancelBlockDays;
  const base = { limit, windowDays, blockDays };

  if (!limit) return { ...base, canPost: true, blockedUntil: null, recent: 0 };

  const rows = await HostCancellation.find({
    hostUserId,
    countsTowardLimit: true,
    cancelledAt: { $gte: new Date(now.getTime() - (windowDays + blockDays) * DAY) },
  })
    .sort({ cancelledAt: 1 })
    .select('cancelledAt')
    .lean();

  let blockedUntil = null;
  for (let i = limit - 1; i < rows.length; i += 1) {
    const first = rows[i - limit + 1].cancelledAt.getTime();
    const last = rows[i].cancelledAt.getTime();
    if (last - first <= windowDays * DAY) {
      const until = new Date(last + blockDays * DAY);
      if (!blockedUntil || until > blockedUntil) blockedUntil = until;
    }
  }
  if (blockedUntil && blockedUntil <= now) blockedUntil = null;

  const recent = rows.filter((r) => r.cancelledAt.getTime() >= now.getTime() - windowDays * DAY).length;

  return { ...base, canPost: !blockedUntil, blockedUntil, recent };
};

/** Throws the 403 every publishing door answers while a host is blocked. */
export const assertCanPost = async (hostUserId) => {
  const status = await postingStatus(hostUserId);
  if (status.canPost) return status;

  if (status.blockReason === 'hosting_suspended') {
    throw new ApiError(
      403,
      status.blockedUntil
        ? `chum has paused your hosting until ${status.blockedUntil.toISOString().slice(0, 10)}. Contact support if you think this is a mistake.`
        : 'chum has paused your hosting while your account is reviewed. Contact support if you think this is a mistake.',
      { reason: 'hosting_suspended', blockedUntil: status.blockedUntil }
    );
  }

  throw new ApiError(
    403,
    `You cancelled ${status.limit} hotspots within ${status.windowDays} days, so you can post again on ${status.blockedUntil.toISOString().slice(0, 10)}`,
    {
      reason: 'cancel_limit',
      blockedUntil: status.blockedUntil,
      limit: status.limit,
      windowDays: status.windowDays,
      blockDays: status.blockDays,
    }
  );
};

/**
 * Writes the ledger row for a cancellation. Idempotent on the hotspot, so a
 * retried cancel never counts twice. Only the host's own cancellations are
 * recorded — an admin taking a hotspot down is not the host's choice.
 */
export const recordCancellation = async (hotspot, { actorId, affected }) => {
  if (actorId !== hotspot.hostUserId) return null;
  return HostCancellation.updateOne(
    { hotspot: hotspot._id },
    {
      $setOnInsert: {
        hostUserId: hotspot.hostUserId,
        hotspot: hotspot._id,
        hotspotName: hotspot.name,
        cancelledAt: hotspot.cancellation?.cancelledAt ?? new Date(),
        reason: hotspot.cancellation?.reason ?? null,
        affected,
        countsTowardLimit: affected > 0,
      },
    },
    { upsert: true }
  );
};
