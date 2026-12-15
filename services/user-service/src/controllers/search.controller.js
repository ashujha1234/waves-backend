import mongoose from 'mongoose';

import { Profile } from '../models/profile.model.js';
import {
  RECENT_SEARCH_KEEP,
  SearchHistory,
  normalizeQuery,
} from '../models/searchHistory.model.js';
import { countCards, searchCards } from '../services/cardSearch.js';
import { searchHotspots } from '../services/hotspotSearch.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { blockedIdsFor } from '../utils/blocks.js';
import { pageMeta, readOffsetPage, readTopSlice } from '../utils/pagination.js';
import { PERSON_PROJECTION, peopleSearchFilter, toPersonCards } from '../utils/personCards.js';

export const SEARCH_TYPES = ['all', 'hotspots', 'people', 'cards'];
const RECENT_SHOWN = 10;

const readCoordinates = (query) => {
  const hasLat = query.lat !== undefined && query.lat !== '';
  const hasLng = query.lng !== undefined && query.lng !== '';
  if (hasLat !== hasLng) throw new ApiError(400, 'Send lat and lng together, or neither');
  if (!hasLat) return {};

  const lat = Number(query.lat);
  const lng = Number(query.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new ApiError(400, 'lat must be between -90 and 90');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw new ApiError(400, 'lng must be between -180 and 180');
  return { lat, lng };
};

/**
 * Records a submitted search. Upserted on the normalised text, so a repeat moves
 * the existing row to the top, then everything past the newest
 * RECENT_SEARCH_KEEP is trimmed.
 *
 * Only on `record=true` — the client sends it on keyboard submit and on "See
 * all results", never on the as-you-type calls, or the Recent list would fill
 * with "f", "fo", "foo".
 */
const recordSearch = async (userId, query) => {
  await SearchHistory.updateOne(
    { userId, normalized: normalizeQuery(query) },
    { $set: { query, searchedAt: new Date() } },
    { upsert: true }
  );

  const overflow = await SearchHistory.find({ userId })
    .sort({ searchedAt: -1 })
    .skip(RECENT_SEARCH_KEEP)
    .select('_id')
    .lean();
  if (overflow.length) await SearchHistory.deleteMany({ _id: { $in: overflow.map((row) => row._id) } });
};

// Both people helpers read the viewer's block set themselves (either direction —
// utils/blocks.js), so no caller can forget to pass it and leak a blocked person
// into a count or a row.
const countPeople = async (viewerId, query) =>
  Profile.countDocuments(peopleSearchFilter(viewerId, query, [...(await blockedIdsFor(viewerId))]));

/**
 * The tab bar, in display order. `key` is what goes back as `type`, so the
 * client never branches on a label.
 *
 * `hotspotsTotal` is null when hotspot-service did not answer: that tab says
 * `unavailable: true`, and All has no honest count either, so it is null too
 * rather than a people-only number that looks like the whole total.
 *
 * Cards counts only the searcher's own and saved cards (services/cardSearch.js).
 */
const buildTabs = ({ hotspotsTotal, peopleTotal, cardsTotal }) => {
  const hotspotsDown = hotspotsTotal === null;
  return [
    {
      key: 'all',
      label: 'All',
      count: hotspotsDown ? null : hotspotsTotal + peopleTotal + cardsTotal,
      enabled: true,
    },
    {
      key: 'hotspots',
      label: 'Hotspots',
      count: hotspotsTotal,
      enabled: true,
      ...(hotspotsDown ? { unavailable: true } : {}),
    },
    { key: 'people', label: 'People', count: peopleTotal, enabled: true },
    { key: 'cards', label: 'Cards', count: cardsTotal, enabled: true },
  ];
};

const findPeople = async (viewerId, query, { skip, limit }) => {
  const filter = peopleSearchFilter(viewerId, query, [...(await blockedIdsFor(viewerId))]);
  const [profiles, total] = await Promise.all([
    Profile.find(filter).select(PERSON_PROJECTION).sort({ displayName: 1 }).skip(skip).limit(limit),
    Profile.countDocuments(filter),
  ]);

  return { items: await toPersonCards(viewerId, profiles), total };
};

/**
 * Search — Results. One box, sections for hotspots and people, each with its
 * own count ("HOTSPOTS · 3", "PEOPLE · 2").
 *
 *   type=all       the first few of each section plus each total — the All tab
 *   type=hotspots  one section, paged — the Hotspots tab and "See all results"
 *   type=people    one section, paged — the People tab
 *
 * The two halves come from different services and are fetched side by side. A
 * hotspot-service failure degrades that section to `unavailable: true` instead
 * of failing the whole response.
 *
 *   type=cards     one section, paged — the Cards tab: only the searcher's own
 *                  cards and the cards they saved, never anyone else's
 */
export const search = asyncHandler(async (req, res) => {
  const query = String(req.query.q ?? '').trim();
  if (query.length < 2) throw new ApiError(400, 'Search needs at least 2 characters');
  if (query.length > 120) throw new ApiError(400, 'Search is limited to 120 characters');

  const type = req.query.type ?? 'all';
  if (!SEARCH_TYPES.includes(type)) {
    throw new ApiError(400, `type must be one of ${SEARCH_TYPES.join(', ')}`, { field: 'type' });
  }

  const coordinates = readCoordinates(req.query);
  if (req.query.record === 'true') await recordSearch(req.user.id, query);

  if (type === 'all') {
    const q = readTopSlice(req.query, { fallback: 3, maxLimit: 10 });

    const [hotspots, people, cards] = await Promise.all([
      searchHotspots(req.accessToken, { query, ...coordinates, limit: q.limit }),
      findPeople(req.user.id, query, { skip: 0, limit: q.limit }),
      searchCards(req.user.id, query, { skip: 0, limit: q.limit }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        query,
        tabs: buildTabs({
          hotspotsTotal: hotspots?.total ?? null,
          peopleTotal: people.total,
          cardsTotal: cards.total,
        }),
        hotspots: hotspots
          ? { total: hotspots.total, items: hotspots.items }
          : { total: null, items: [], unavailable: true },
        people: { total: people.total, items: people.items },
        cards: { total: cards.total, items: cards.items },
      },
      meta: pageMeta(q),
    });
  }

  const q = readOffsetPage(req.query);
  const skip = (q.page - 1) * q.limit;

  // The paged tabs carry the same `tabs` array so the counts stay right after a
  // tab switch. The other section is only counted — a one-row hotspot call, a
  // countDocuments for people — never fetched.
  if (type === 'cards') {
    const [cards, hotspotCount, peopleTotal] = await Promise.all([
      searchCards(req.user.id, query, { skip, limit: q.limit }),
      searchHotspots(req.accessToken, { query, ...coordinates, limit: 1 }),
      countPeople(req.user.id, query),
    ]);
    return res.status(200).json({
      success: true,
      data: cards.items,
      tabs: buildTabs({ hotspotsTotal: hotspotCount?.total ?? null, peopleTotal, cardsTotal: cards.total }),
      meta: { ...pageMeta(q, cards.total), type, query, mine: cards.mineTotal, saved: cards.savedTotal },
    });
  }

  if (type === 'people') {
    const [people, hotspotCount, cardsTotal] = await Promise.all([
      findPeople(req.user.id, query, { skip, limit: q.limit }),
      searchHotspots(req.accessToken, { query, ...coordinates, limit: 1 }),
      countCards(req.user.id, query),
    ]);
    return res.status(200).json({
      success: true,
      data: people.items,
      tabs: buildTabs({ hotspotsTotal: hotspotCount?.total ?? null, peopleTotal: people.total, cardsTotal }),
      meta: { ...pageMeta(q, people.total), type, query },
    });
  }

  const [hotspots, peopleTotal, cardsTotal] = await Promise.all([
    searchHotspots(req.accessToken, { query, ...coordinates, page: q.page, limit: q.limit }),
    countPeople(req.user.id, query),
    countCards(req.user.id, query),
  ]);
  if (!hotspots) throw new ApiError(503, 'Hotspot search is unavailable right now — try again');

  return res.status(200).json({
    success: true,
    data: hotspots.items,
    tabs: buildTabs({ hotspotsTotal: hotspots.total, peopleTotal, cardsTotal }),
    meta: { ...pageMeta(q, hotspots.total ?? undefined), type, query },
  });
});

/** The RECENT list — newest first. */
export const listRecentSearches = asyncHandler(async (req, res) => {
  const rows = await SearchHistory.find({ userId: req.user.id })
    .sort({ searchedAt: -1 })
    .limit(RECENT_SHOWN);

  res.status(200).json({ success: true, data: rows.map((row) => row.toJSON()) });
});

/** The × on one Recent row. 404 for a row that is not the caller's. */
export const deleteRecentSearch = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Recent search not found');

  const removed = await SearchHistory.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
  if (!removed) throw new ApiError(404, 'Recent search not found');

  res.status(204).send();
});

/** "Clear" — the whole Recent list. */
export const clearRecentSearches = asyncHandler(async (req, res) => {
  const { deletedCount } = await SearchHistory.deleteMany({ userId: req.user.id });
  res.status(200).json({ success: true, data: { deleted: deletedCount } });
});
