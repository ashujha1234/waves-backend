import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { InterestCategory } from '../models/catalog.model.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { notify, resolveNotification, retractNotification } from '../services/notification.client.js';
import { notifyChatUserChanged } from '../services/chatService.client.js';
import { notifyFeedContextChanged } from '../services/feedService.client.js';
import { buildSuggestions } from '../services/suggestions.js';
import { blockedIdsFor, isBlockedPair } from '../utils/blocks.js';
import { acceptedConnectionIds, countMutuals } from '../utils/mutuals.js';
import { toPublicProfileJson } from '../utils/profileView.js';
import { loadVerifiedUserIds } from '../utils/verified.js';
import { pageMeta, readCursorPage } from '../utils/pagination.js';
import {
  cursorFilter,
  decodeCursor,
  decodeScoreCursor,
  encodeCursor,
  encodeScoreCursor,
  mergeFilters,
  paginate,
} from '../utils/cursor.js';

const DUPLICATE_KEY = 11000;

const findPair = (one, two) => Connection.findOne(pairKey(one, two));

/**
 * The Connect button.
 *
 * Where it lands depends on the *target's* privacy, not the caller's:
 *
 *   target profile public   -> connected immediately, 201
 *   target profile private  -> a pending request, 202
 *
 * That asymmetry is the whole point of a private profile: a public account has
 * already said anyone may follow along, a private one has said each person is
 * approved individually.
 */
export const connect = asyncHandler(async (req, res) => {
  const targetId = req.params.userId;

  if (targetId === req.user.id) throw new ApiError(400, 'You cannot connect with yourself');

  const target = await Profile.findOne({ userId: targetId });
  // A block either way, or a deleted account, answers exactly like a missing
  // profile — see buildProfileView in user.controller.js for why not 403.
  if (!target || target.status === 'deleted' || (await isBlockedPair(req.user.id, targetId))) {
    throw new ApiError(404, 'Profile not found');
  }

  const existing = await findPair(req.user.id, targetId);
  if (existing) {
    if (existing.status === 'accepted') {
      throw new ApiError(409, 'You are already connected', undefined, 'ALREADY_CONNECTED');
    }
    // A pending request already exists. If they asked us, treat this tap as
    // accepting — pressing "Connect" on someone who just requested you is the
    // same intent, and forcing them through the request list instead would be
    // needless.
    if (existing.requestedBy !== req.user.id) {
      existing.status = 'accepted';
      existing.acceptedAt = new Date();
      await existing.save();
      await notifyFeedContextChanged(req.user.id, targetId);
      notifyChatUserChanged(req.user.id, targetId);
      // Their "wants to connect" row in my bell is settled now.
      resolveNotification({ userId: req.user.id, type: 'connection_request', subjectId: targetId, state: 'accepted' });

      // Same as acceptRequest: the person who asked has been waiting to hear
      // (2 Nov 2026 — the inbox "Accept" button comes through here).
      const me = await Profile.findOne({ userId: req.user.id });
      notify({
        userId: targetId,
        type: 'connection_accepted',
        actor: {
          userId: req.user.id,
          displayName: me?.displayName || me?.fullName || null,
          username: me?.username ?? null,
          avatarUrl: me ? toPublicProfileJson(me).avatarUrl ?? null : null,
        },
        subject: { kind: 'connection', id: req.user.id },
        deepLink: `/users/${req.user.id}`,
      });

      return res.status(200).json({
        success: true,
        message: 'You are now connected',
        data: { state: 'connected', userId: targetId },
      });
    }
    // You asked them and they have not answered — not the same as connected,
    // so the app must not show "Connected" on this one.
    throw new ApiError(409, 'A request is already pending', undefined, 'REQUEST_PENDING');
  }

  const instant = target.visibility === 'public';

  try {
    await Connection.create({
      ...pairKey(req.user.id, targetId),
      requestedBy: req.user.id,
      status: instant ? 'accepted' : 'pending',
      acceptedAt: instant ? new Date() : undefined,
    });
  } catch (error) {
    // Two taps arriving together — the index caught the second one.
    if (error?.code !== DUPLICATE_KEY) throw error;
    throw new ApiError(409, 'A connection or request already exists');
  }
  await notifyFeedContextChanged(req.user.id, targetId);
  notifyChatUserChanged(req.user.id, targetId);

  const me = await Profile.findOne({ userId: req.user.id });
  const card = {
    userId: req.user.id,
    displayName: me?.displayName || me?.fullName || null,
    username: me?.username ?? null,
    avatarUrl: me ? toPublicProfileJson(me).avatarUrl ?? null : null,
  };

  // Not awaited: the connection is already saved, and a quiet bell must never
  // turn a successful connect into an error.
  notify({
    userId: targetId,
    type: instant ? 'connection_accepted' : 'connection_request',
    actor: card,
    subject: { kind: 'connection', id: req.user.id },
    deepLink: instant ? `/users/${req.user.id}` : '/connections/requests',
  });

  return res.status(instant ? 201 : 202).json({
    success: true,
    message: instant ? 'You are now connected' : 'Request sent, waiting for approval',
    data: { state: instant ? 'connected' : 'requested', userId: targetId },
  });
});

/**
 * Drops the "wants to connect" row from the bell of whoever the request was sent to.
 *
 * Twice: the request's own notify() is fire-and-forget too, so a withdraw tapped
 * right after Connect can reach notification-service before the row is written.
 * The second pass, a few seconds later, catches that row — unless a new request
 * is pending by then, whose row must stay.
 */
const RETRACT_AGAIN_MS = 5000;
const retractRequestNotification = (request) => {
  const requester = String(request.requestedBy);
  const recipient = [String(request.userA), String(request.userB)].find((id) => id !== requester);
  const args = { userId: recipient, type: 'connection_request', subjectId: requester };
  retractNotification(args);
  setTimeout(async () => {
    try {
      const again = await findPair(requester, recipient);
      if (again?.status === 'pending') return;
      retractNotification(args);
    } catch (error) {
      logger.warn('Second retract skipped:', error.message);
    }
  }, RETRACT_AGAIN_MS).unref?.();
};

/**
 * Disconnect, or withdraw a request you sent, or reject one sent to you — all
 * three are "remove this row", so they are one endpoint rather than three
 * near-identical ones.
 */
export const disconnect = asyncHandler(async (req, res) => {
  const existing = await findPair(req.user.id, req.params.userId);
  if (!existing) throw new ApiError(404, 'No connection or request to remove');

  await existing.deleteOne();
  await notifyFeedContextChanged(req.user.id, req.params.userId);
  notifyChatUserChanged(req.user.id, req.params.userId);

  // A withdrawn (or rejected) request must not keep ringing the other person's
  // bell with "wants to connect" for a request that no longer exists.
  if (existing.status === 'pending') retractRequestNotification(existing);

  res.status(200).json({
    success: true,
    message: existing.status === 'accepted' ? 'Disconnected' : 'Request removed',
    data: { state: 'none', userId: req.params.userId },
  });
});

/**
 * "People You Might Know" on the home screen.
 *
 * Each card carries what the design shows — name, job title, interest chips — plus
 * the mutual count and a distance **band**.
 *
 * The band is the important detail. The mock reads "0.4 km", and that is precise
 * enough to walk to; next to a name and a photo it is a stalking tool. The card
 * answers the question the user actually has — "is this person near me?" — without
 * pinpointing anybody. The exact metres never leave the service.
 *
 * `score` comes back too, so the ordering can be checked from outside rather than
 * being a number nobody can argue with.
 *
 * Cursor-paginated: send the previous response's `nextCursor` back as `cursor`.
 * `nextCursor: null` means the ranked pool is used up. `page` is refused.
 */
export const listSuggestions = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query, { fallback: env.suggestions.defaultLimit });
  const limit = q.limit;
  const after = decodeScoreCursor(req.query.cursor);

  const { suggestions, reason, nextEntry } = await buildSuggestions(req.user.id, { limit, after });
  const verified = await loadVerifiedUserIds(suggestions.map((entry) => entry.candidate.userId));

  res.status(200).json({
    success: true,
    data: {
      suggestions: suggestions.map(({ candidate, mutualCount, shared, distance, score }) => ({
        ...toPublicProfileJson(candidate),
        identityVerified: verified.has(candidate.userId),
        jobTitle: candidate.professional?.jobTitle ?? null,
        mutualConnections: mutualCount,
        sharedInterests: shared.length,
        // A band, never a number. See above.
        distance,
        score: Math.round(score * 100) / 100,
      })),
      // Send back as `cursor` for the next page; null when there is none.
      nextCursor: encodeScoreCursor(nextEntry),
      // Said plainly so the client can show the right empty state rather than
      // guessing why the list is short.
      reason,
      radiusKm: env.suggestions.radiusKm,
      ...pageMeta(q),
    },
  });
});

/** What the Connect button should say for one person. */
export const getConnectionState = asyncHandler(async (req, res) => {
  const targetId = req.params.userId;
  const existing = await findPair(req.user.id, targetId);

  let state = 'none';
  // "Connected since …" on the other person's profile.
  const connectedAt = existing?.status === 'accepted' ? existing.acceptedAt ?? null : null;
  if (existing?.status === 'accepted') state = 'connected';
  else if (existing?.status === 'pending') {
    state = existing.requestedBy === req.user.id ? 'requested' : 'awaiting_your_approval';
  }

  res.status(200).json({ success: true, data: { userId: targetId, state, connectedAt } });
});

/**
 * Accepted connections, as profile cards.
 *
 * A private account's connection list is theirs alone — someone else's is only
 * readable when their profile is public or you are connected to them. Otherwise
 * the list would be a way to enumerate a private account's circle.
 */
export const listConnections = asyncHandler(async (req, res) => {
  const ownerId = req.params.userId ?? req.user.id;

  if (ownerId !== req.user.id) {
    const owner = await Profile.findOne({ userId: ownerId });
    if (!owner || owner.status === 'deleted' || (await isBlockedPair(req.user.id, ownerId))) {
      throw new ApiError(404, 'Profile not found');
    }

    if (owner.visibility === 'private') {
      const link = await findPair(req.user.id, ownerId);
      if (link?.status !== 'accepted') {
        throw new ApiError(403, 'This account is private');
      }
    }
  }

  const q = readCursorPage(req.query);
  const limit = q.limit;
  const search = String(req.query.q ?? '').trim();

  const filter = { status: 'accepted', $or: [{ userA: ownerId }, { userB: ownerId }] };

  /**
   * "Search your connections".
   *
   * Deliberately **not** `/users/search` with a filter bolted on. That endpoint
   * searches everybody and is ranked for discovery; this one is a lookup inside a
   * list you already have, and the two want different results for the same word.
   *
   * The search runs over the connection's *profiles*, so the connection rows have
   * to be resolved first — which means paging on the profile query rather than on
   * the connection query. Without a search there is nothing to resolve, so that
   * path keeps paging on the cheaper collection.
   */
  /**
   * The interest chips on screen 64 — All / Sports / Music / Tech / Gaming / Food.
   *
   * Filters on the *connection's* chosen interest categories, not the viewer's, so
   * the Sports chip answers "which of my connections are into sports" rather than
   * "which of them share my interests". The second reading would make the chips
   * useless on a profile where the two happen not to overlap.
   *
   * Resolved into an id set up front and then intersected with the page, for the
   * same reason `search` is: the filter is a property of the profile, and the
   * connection rows have to be turned into profiles before it can be applied.
   */
  const categoryId = String(req.query.categoryId ?? '').trim();
  let allowedByCategory = null;

  if (categoryId) {
    if (!mongoose.isValidObjectId(categoryId)) {
      throw new ApiError(400, 'categoryId must be an interest category id');
    }
    const inCategory = await Profile.find({ interests: categoryId }).select('userId');
    allowedByCategory = new Set(inCategory.map((profile) => profile.userId));
  }

  /**
   * People the *viewer* has a block with never appear in a connection list —
   * mine or anybody else's. My own list cannot contain them anyway (blocking
   * deletes the connection row), but somebody else's can: B's list includes C,
   * and C blocked me. Dropped after paging rather than in the query, because
   * the rows belong to the owner, not the viewer; a page can therefore come back
   * one or two short, which is the price of not revealing the block.
   */
  const viewerBlocks = await blockedIdsFor(req.user.id);

  let orderedIds;
  let nextCursor;

  /**
   * A category filter forces the same path as a search: both need profiles
   * resolved before they can be applied, so paging has to happen after the
   * intersection rather than on the connection collection.
   *
   * The cursor still means the same thing on both paths — the (acceptedAt, _id)
   * of the last connection row handed back — so a client cannot tell from the
   * cursor alone which branch built its page, and switching a search on or off
   * mid-scroll does not require a different kind of token.
   */
  if (search || allowedByCategory) {
    const allRows = await Connection.find(filter).sort({ acceptedAt: -1, _id: -1 }).select('userA userB acceptedAt');

    const decoded = decodeCursor(req.query.cursor);
    const startIndex = decoded
      ? allRows.findIndex((row) => {
          const acceptedAt = new Date(row.acceptedAt).getTime();
          const cursorAt = decoded.acceptedAt.getTime();
          return acceptedAt < cursorAt || (acceptedAt === cursorAt && String(row._id) < decoded.id);
        })
      : 0;
    // Cursor position no longer in the set (e.g. that connection row is gone) —
    // an empty remainder rather than silently restarting from the top.
    const rowsFromCursor = decoded && startIndex === -1 ? [] : allRows.slice(startIndex === -1 ? 0 : startIndex);

    const allIds = rowsFromCursor.map((row) => row.otherThan(ownerId));

    let matchedIds = null;

    if (search) {
      // Escaped before it reaches a regex, for the same reason people search is.
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);
      const pattern = { $regex: safe, $options: 'i' };

      const matched = await Profile.find({
        userId: { $in: allIds },
        $or: [{ displayName: pattern }, { fullName: pattern }, { username: pattern }],
      }).select('userId');

      matchedIds = new Set(matched.map((profile) => profile.userId));
    }

    // Kept in accepted-at order rather than re-sorted by relevance: the list the
    // user is filtering has an order, and narrowing it should preserve that order
    // rather than shuffle it. Both filters apply together when both are sent.
    const filteredRows = rowsFromCursor.filter((row, i) => {
      const id = allIds[i];
      return (!matchedIds || matchedIds.has(id)) && (!allowedByCategory || allowedByCategory.has(id));
    });

    const page = filteredRows.slice(0, limit);
    orderedIds = page.map((row) => row.otherThan(ownerId));
    nextCursor = filteredRows.length > limit ? encodeCursor(page[page.length - 1]) : null;
  } else {
    const docs = await Connection.find(mergeFilters(filter, cursorFilter(req.query.cursor)))
      .sort({ acceptedAt: -1, _id: -1 })
      .limit(limit + 1);
    const paged = paginate(docs, limit);
    orderedIds = paged.page.map((row) => row.otherThan(ownerId));
    nextCursor = paged.nextCursor;
  }

  orderedIds = orderedIds.filter((id) => !viewerBlocks.has(String(id)));

  const profiles = await Profile.find({ userId: { $in: orderedIds }, status: { $ne: 'deleted' } });
  const byId = new Map(profiles.map((profile) => [profile.userId, profile]));

  /**
   * The full interest-category catalog, not just what this page's connections
   * happen to have picked — same reasoning as the Posts-tab chips (screen 42):
   * a fixed set is cheap (no per-request aggregation over everyone's
   * `interests`) and does not reshuffle as connections change. Reused below to
   * resolve each connection's own `interests` (a bare array of category ids on
   * the Profile document) into the same `{id, slug, label}` shape, so a client
   * never has to cross-reference two different id formats.
   */
  const categories = await InterestCategory.find({ isActive: true }).sort({ sortOrder: 1, label: 1 });
  const categoryById = new Map(categories.map((c) => [String(c._id), { id: String(c._id), slug: c.slug, label: c.label }]));
  const resolveInterests = (profile) =>
    (profile.interests ?? []).map((id) => categoryById.get(String(id))).filter(Boolean);

  /**
   * Mutual counts, but only on your own list.
   *
   * "12 mutuals" means *shared with you*. On somebody else's connection list the
   * figure would be theirs, not yours, and printing it under their name on their
   * screen would be answering a question nobody asked. One batched aggregation
   * for the page either way — see utils/mutuals.js.
   */
  const viewerConnections = await acceptedConnectionIds(req.user.id);
  const mutuals = ownerId === req.user.id
    ? await countMutuals(viewerConnections, { only: orderedIds })
    : new Map();

  const [verified] = await Promise.all([loadVerifiedUserIds(orderedIds)]);

  res.status(200).json({
    success: true,
    data: {
      categories: categories.map((c) => ({ id: String(c._id), slug: c.slug, label: c.label })),
      connections: orderedIds
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((profile) => ({
          // On somebody else's list, the dot only for people the viewer is
          // connected to — their connections are not automatically yours.
          ...toPublicProfileJson(profile, {
            showPresence: profile.userId === req.user.id || viewerConnections.has(profile.userId),
          }),
          identityVerified: verified.has(profile.userId),
          /**
           * Absent rather than zero on somebody else's list, so a client can tell
           * "we did not work this out" from "you have nobody in common". Zero
           * would render as "0 mutuals", which is a claim rather than a blank.
           */
          mutualConnections: ownerId === req.user.id ? (mutuals.get(profile.userId) ?? 0) : undefined,
          // The connection's own picked categories, full list — same shape as
          // `categories` above, so a client never cross-references two id formats.
          interests: resolveInterests(profile),
        })),
      nextCursor,
      ...pageMeta(q),
      query: search || null,
    },
  });
});

/**
 * Mutual counts for a named set of accounts — what hotspot-service reads to put
 * "12 mutuals" on a join-request card.
 *
 * Batched because the request list renders a dozen cards at once and a lookup per
 * card would be a dozen round trips for one screen. Returns an object keyed by
 * userId rather than an array, so the caller can index it directly instead of
 * building its own map.
 */
export const getMutualCounts = asyncHandler(async (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  if (!ids.length) throw new ApiError(400, 'Provide ids as a comma-separated list');
  if (ids.length > 100) throw new ApiError(400, 'At most 100 ids per request');

  const [counts, blocked] = await Promise.all([
    countMutuals(await acceptedConnectionIds(req.user.id), { only: ids }),
    blockedIdsFor(req.user.id),
  ]);

  res.status(200).json({
    success: true,
    // Every requested id appears, so an absent key never has to be interpreted.
    // A blocked pair reads 0 — a mutual count is a statement about the two of
    // you, and there is no "two of you" across a block.
    data: {
      mutuals: Object.fromEntries(ids.map((id) => [id, blocked.has(id) ? 0 : (counts.get(id) ?? 0)])),
    },
  });
});

/**
 * Ids only — what feed-service calls on every feed read.
 *
 * Deliberately thin: the feed needs to know who you are connected to in order to
 * filter posts, and shipping full profile cards for that would be far more data
 * for no benefit.
 */
export const listConnectionIds = asyncHandler(async (req, res) => {
  const rows = await Connection.find({
    status: 'accepted',
    $or: [{ userA: req.user.id }, { userB: req.user.id }],
  })
    .select('userA userB')
    .lean();

  const connectionIds = rows.map((row) =>
    String(row.userA) === req.user.id ? row.userB : row.userA
  );

  res.status(200).json({ success: true, data: { connectionIds, count: connectionIds.length } });
});

/**
 * Everything feed-service needs to build one page of the feed, in one call.
 *
 * Three separate round trips — connections, pending requests, chosen interests —
 * would run on every feed read. They are combined here because they are always
 * wanted together and never wanted separately.
 *
 * `pendingOutgoing` and `pendingIncoming` are what let a feed card render the
 * right Connect button for a stranger without a lookup per card: "Requested" for
 * someone you already asked, "Approve" for someone who asked you.
 *
 * `interestCategoryIds` are the step 5 selections, which decide which strangers'
 * public posts belong in the Posts tab at all.
 */
export const getFeedContext = asyncHandler(async (req, res) => {
  const [rows, profile] = await Promise.all([
    Connection.find({ $or: [{ userA: req.user.id }, { userB: req.user.id }] })
      .select('userA userB status requestedBy')
      .lean(),
    Profile.findOne({ userId: req.user.id }).select('interests visibility').lean(),
  ]);
  // Blocked either way — feed-service hides their posts, stories and comments.
  const blockedIds = [...(await blockedIdsFor(req.user.id))];

  const other = (row) => (String(row.userA) === req.user.id ? row.userB : row.userA);

  const connectionIds = [];
  const pendingOutgoing = [];
  const pendingIncoming = [];

  for (const row of rows) {
    if (row.status === 'accepted') connectionIds.push(other(row));
    else if (row.requestedBy === req.user.id) pendingOutgoing.push(other(row));
    else pendingIncoming.push(other(row));
  }

  res.status(200).json({
    success: true,
    data: {
      connectionIds,
      pendingOutgoing,
      pendingIncoming,
      interestCategoryIds: (profile?.interests ?? []).map(String),
      visibility: profile?.visibility ?? 'private',
      blockedIds,
    },
  });
});

/** The approval inbox, and the requests you have sent. */
export const listRequests = asyncHandler(async (req, res) => {
  const direction = req.query.direction === 'outgoing' ? 'outgoing' : 'incoming';

  const rows = await Connection.find({
    status: 'pending',
    $or: [{ userA: req.user.id }, { userB: req.user.id }],
    ...(direction === 'outgoing'
      ? { requestedBy: req.user.id }
      : { requestedBy: { $ne: req.user.id } }),
  }).sort({ createdAt: -1 });

  const otherIds = rows.map((row) => row.otherThan(req.user.id));
  const profiles = await Profile.find({ userId: { $in: otherIds } });
  const byId = new Map(profiles.map((profile) => [profile.userId, profile]));

  res.status(200).json({
    success: true,
    data: {
      direction,
      requests: rows
        .map((row) => {
          const otherId = row.otherThan(req.user.id);
          const profile = byId.get(otherId);
          return profile
            ? {
                requestId: String(row._id),
                requestedAt: row.createdAt,
                profile: toPublicProfileJson(profile),
              }
            : null;
        })
        .filter(Boolean),
    },
  });
});

/**
 * Only the person who *received* the request may accept it. Without that check
 * the requester could approve their own request and walk straight into a private
 * account.
 */
export const acceptRequest = asyncHandler(async (req, res) => {
  const request = await Connection.findById(req.params.requestId);
  if (!request || request.status !== 'pending') throw new ApiError(404, 'Request not found');

  const involves = [String(request.userA), String(request.userB)].includes(req.user.id);
  if (!involves) throw new ApiError(404, 'Request not found');
  if (request.requestedBy === req.user.id) {
    throw new ApiError(403, 'You cannot accept your own request');
  }

  request.status = 'accepted';
  request.acceptedAt = new Date();
  await request.save();
  await notifyFeedContextChanged(String(request.userA), String(request.userB));
  notifyChatUserChanged(String(request.userA), String(request.userB));

  const otherId = request.otherThan(req.user.id);
  // Their "wants to connect" row in my bell is settled now.
  resolveNotification({ userId: req.user.id, type: 'connection_request', subjectId: otherId, state: 'accepted' });
  const me = await Profile.findOne({ userId: req.user.id });

  // The person who asked is the one who has been waiting to hear.
  notify({
    userId: otherId,
    type: 'connection_accepted',
    actor: {
      userId: req.user.id,
      displayName: me?.displayName || me?.fullName || null,
      username: me?.username ?? null,
    },
    subject: { kind: 'connection', id: req.user.id },
    deepLink: `/users/${req.user.id}`,
  });

  res.status(200).json({
    success: true,
    message: 'You are now connected',
    data: { state: 'connected', userId: otherId },
  });
});

export const declineRequest = asyncHandler(async (req, res) => {
  const request = await Connection.findById(req.params.requestId);
  if (!request || request.status !== 'pending') throw new ApiError(404, 'Request not found');

  const involves = [String(request.userA), String(request.userB)].includes(req.user.id);
  if (!involves) throw new ApiError(404, 'Request not found');
  if (request.requestedBy === req.user.id) {
    throw new ApiError(403, 'Use DELETE /users/{userId}/connect to withdraw your own request');
  }

  await request.deleteOne();
  retractRequestNotification(request);
  await notifyFeedContextChanged(String(request.userA), String(request.userB));
  notifyChatUserChanged(String(request.userA), String(request.userB));

  res.status(200).json({ success: true, message: 'Request declined', data: { state: 'none' } });
});
