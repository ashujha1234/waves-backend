import { Block } from '../models/block.model.js';
import { Interest, InterestCategory } from '../models/catalog.model.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { ONLINE_WINDOW_MS, Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { blockedIdsFor, isBlockedPair } from '../utils/blocks.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Service-to-service reads (own-profile contract, 1 Oct 2026). Names and shapes
 * are fixed — hotspot-service, notification-service and chat build against them
 * in parallel — so nothing here is renamed without changing the contract.
 *
 * None of these is a privacy leak in the usual sense: they answer only the
 * yes/no questions another service needs to enforce a rule *this* service owns
 * (a block, a "who may send me join requests" setting), and they are reachable
 * only with INTERNAL_API_KEY. The gateway never routes /internal.
 */

/**
 * Everyone hidden from this user, both directions — the people they blocked and
 * the people who blocked them. A feed, a hotspot list or a chat picker filters
 * on the union because that is what a block means (see models/block.model.js).
 * An unknown userId answers an empty list, not 404: "blocks nobody" is true.
 */
export const getBlockedIds = asyncHandler(async (req, res) => {
  const ids = await blockedIdsFor(req.params.userId);
  res.status(200).json({ success: true, data: { ids: [...ids] } });
});

/**
 * The settings other services enforce. A missing profile answers the schema
 * defaults — the same values a brand-new profile would have — so a caller never
 * has to special-case "no row yet".
 */
export const getPrivacySettings = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.params.userId }).select('visibility privacy presence').lean();
  const p = profile?.privacy ?? {};

  res.status(200).json({
    success: true,
    data: {
      messagesFrom: p.messagesFrom ?? 'everyone',
      readReceipts: p.readReceipts !== false,
      visibility: profile?.visibility ?? 'private',
      // "Show online status". chat-service reads it before pushing a
      // presence.update, so switching it off hides the dot live, not only on
      // the next /users/bulk read.
      shareStatus: profile?.presence?.shareStatus !== false,
    },
  });
});

/**
 * The interest categories a user picked at step 5, in the order they picked
 * them, as `{ id, slug, label }`. chat-service files a 1:1 chat under the
 * pair's shared interest (or the other person's first one) so the inbox chips
 * filter it. Inactive categories are left out. No profile answers [].
 */
export const getInterestCategories = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.params.userId }).select('interests').lean();
  const ids = (profile?.interests ?? []).map(String);

  const categories = ids.length
    ? await InterestCategory.find({ _id: { $in: ids }, isActive: true }).select('slug label').lean()
    : [];
  const byId = new Map(categories.map((category) => [String(category._id), category]));

  res.status(200).json({
    success: true,
    data: {
      categories: ids
        .filter((id) => byId.has(id))
        .map((id) => ({ id, slug: byId.get(id).slug, label: byId.get(id).label })),
    },
  });
});

/**
 * Every activity's current image URL, active or not.
 *
 * Hotspots keep a frozen copy of their activity's `imageUrl`. When storage
 * moves (local disk to Azure, or a new public host) those copies point at the
 * old place; hotspot-service calls this to rewrite them. Inactive interests are
 * included because old hotspots can still name one.
 */
export const getInterestImages = asyncHandler(async (req, res) => {
  const interests = await Interest.find({}).select('slug imageKey');
  res.status(200).json({
    success: true,
    data: interests.map((interest) => ({
      id: String(interest._id),
      slug: interest.slug,
      imageUrl: buildPublicUrl(interest.imageKey),
    })),
  });
});

/**
 * "Are these two connected, and is either blocking the other?" — the two
 * questions behind `messagesFrom: 'connections'` and every
 * block check another service makes about a pair.
 *
 * `connected` is false whenever `blocked` is true. Blocking deletes the
 * connection row, so the two can only disagree in the instant between a block
 * being written and the row going — and in that instant the block wins.
 */
export const getConnectedWith = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const other = String(req.query.with ?? '').trim();
  if (!other) throw new ApiError(400, 'with: the other userId is required', { with: 'Required' });

  if (other === userId) {
    return res.status(200).json({
      success: true,
      data: { connected: false, blocked: false, connectionState: 'none', connectionRequestId: null },
    });
  }

  const [blocked, link, mine] = await Promise.all([
    isBlockedPair(userId, other),
    // Any row for the pair, not only accepted ones: a pending request is what
    // tells "Requested" apart from "Accept" on the hotspot host card.
    Connection.findOne(pairKey(userId, other)).select('_id status requestedBy').lean(),
    // Did *this* user block the other? Only ever told to the blocker — chat
    // uses it for "You blocked X on 2 Sep · Unblock".
    Block.findOne({ blockerId: userId, blockedId: other }).select('createdAt').lean(),
  ]);

  const connected = !blocked && link?.status === 'accepted';
  // Same states as GET /users/{userId} and GET /users/{userId}/connect, seen
  // from `userId`'s side. Blocked pairs read as 'none'.
  let connectionState = 'none';
  if (connected) connectionState = 'connected';
  else if (!blocked && link?.status === 'pending') {
    connectionState = link.requestedBy === userId ? 'requested' : 'awaiting_your_approval';
  }

  return res.status(200).json({
    success: true,
    data: {
      connected,
      connectionState,
      // Accept needs the row id: POST /users/me/connections/requests/{id}/accept.
      connectionRequestId: connectionState === 'awaiting_your_approval' ? String(link._id) : null,
      blocked,
      blockedByMe: Boolean(mine),
      blockedAt: mine?.createdAt ?? null,
    },
  });
});

/**
 * The green dot, driven by chat-service's socket instead of an app heartbeat.
 *
 * `online: true` stamps `presence.lastSeenAt` — chat-service sends it when a
 * socket opens and again every couple of minutes for everyone still connected,
 * well inside ONLINE_WINDOW_MS. `online: false` clears it when a person's last
 * socket closes, so the dot goes out on the next list read instead of lingering
 * for the rest of the window.
 *
 * `at` is when chat-service saw the change. An offline only clears a stamp that
 * is not newer than it: a phone that drops and reconnects at once can have its
 * "online" land before the old socket's "offline", and the later event wins.
 *
 * Only the timestamp is written. Who sees the dot is still `presenceOf` —
 * "Show online status" and connections only.
 */
export const setPresence = asyncHandler(async (req, res) => {
  const { userIds, online, at } = req.body ?? {};
  const ids = Array.isArray(userIds) ? [...new Set(userIds.map(String).filter(Boolean))] : [];
  if (!ids.length || ids.length > 1000) {
    throw new ApiError(400, 'userIds: 1 to 1000 ids are required', { userIds: 'Required' });
  }
  if (typeof online !== 'boolean') throw new ApiError(400, 'online: true or false is required', { online: 'Required' });

  const when = at ? new Date(at) : new Date();
  if (Number.isNaN(when.getTime())) throw new ApiError(400, 'at: not a date', { at: 'Invalid date' });

  const result = online
    ? await Profile.updateMany({ userId: { $in: ids } }, { $set: { 'presence.lastSeenAt': when } })
    : await Profile.updateMany(
        { userId: { $in: ids }, 'presence.lastSeenAt': { $lte: when } },
        { $set: { 'presence.lastSeenAt': null } }
      );

  res.status(200).json({
    success: true,
    data: { updated: result.modifiedCount, onlineWindowMs: ONLINE_WINDOW_MS },
  });
});

/**
 * The public card behind a shared `/u/<username>` link — the gateway's web page
 * reads it for a browser that has no token (slice 10).
 *
 * Only an active, **public** profile answers. A private one, a deactivated or
 * deleted one, and an unknown username are the same 404: a browser is a
 * stranger, and the in-app restricted card is for signed-in people who can
 * send a request. Fields are the public card's and nothing more.
 */
export const getProfilePreview = asyncHandler(async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase();
  const profile = username
    ? await Profile.findOne({ username }).select('fullName displayName username avatarKey bio visibility status').lean()
    : null;
  if (!profile || profile.status !== 'active' || profile.visibility !== 'public') {
    throw new ApiError(404, 'Profile not found');
  }

  res.status(200).json({
    success: true,
    data: {
      displayName: profile.displayName || profile.fullName || null,
      username: profile.username,
      avatarUrl: buildPublicUrl(profile.avatarKey),
      bio: profile.bio || '',
    },
  });
});
