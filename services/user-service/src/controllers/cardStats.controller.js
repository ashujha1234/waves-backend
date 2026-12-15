import { CardScan } from '../models/cardScan.model.js';
import { CardStatDay, dayKey } from '../models/cardStatDay.model.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { SavedCard } from '../models/savedCard.model.js';
import { TeamMember } from '../models/teamMember.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadMyCard } from './card.controller.js';

/**
 * Card activity (BE-11) — my_cards_sheets.dart CardActivityScreen (Views / QR
 * scans / Saves, last 7 days, "Where people saw it") and the Scans / Saves /
 * Connected row on the work-card detail (CO12) and Business card screens.
 *
 * Owner only, numbers only: who looked is never listed. Counted from 3 Dec 2026
 * (BE-10); older cards start from zero. `viewCount` on the card is the old
 * every-tap counter and is left as it was.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const SOURCE = {
  qr: ['QR scans', 'In person'],
  link: ['Shared link', 'Links you sent'],
  nearby: ['Nearby', 'People near you'],
  hotspot: ['Hotspot swaps', 'At hotspots'],
  checkin: ['Hotspot check-ins', 'Scanned by the host'],
  saved: ['From Received', 'Opened from their saved cards'],
  chat: ['In chats', 'Cards you sent in a chat'],
};

/** Viewers who connected with the owner after first seeing this card. */
const countConnects = async (slug, ownerId, since = null) => {
  const viewers = await CardScan.find({ slug }).select('viewerId firstAt').lean();
  if (!viewers.length) return 0;
  const firstSeen = new Map(viewers.map((row) => [row.viewerId, row.firstAt]));
  let total = 0;
  // In slices, so a much-scanned card does not make one enormous $or.
  for (let i = 0; i < viewers.length; i += 500) {
    const slice = viewers.slice(i, i + 500);
    const rows = await Connection.find({
      status: 'accepted',
      $or: slice.map((row) => pairKey(ownerId, row.viewerId)),
    })
      .select('userA userB acceptedAt createdAt')
      .lean();
    for (const row of rows) {
      const other = row.userA === ownerId ? row.userB : row.userA;
      const at = row.acceptedAt ?? row.createdAt;
      if (at >= firstSeen.get(other) && (!since || at >= since)) total += 1;
    }
  }
  return total;
};

/**
 * GET /cards/:id/stats?days=7|30
 *
 * totals   — all time: views (people a day), scans, saves (kept now),
 *            connects (became connections after seeing it), people (distinct)
 * period   — the same for the last `days` days, ending today (India time)
 * daily    — one row a day, oldest first, today last: { day, views, scans }
 * sources  — the period's views by how the card was reached, busiest first
 */
/**
 * The numbers for one public handle: a card's slug or a team card's slug.
 * `saved` picks its saved copies; `personId` is whose connections count.
 */
const buildStats = async ({ slug, saved, personId }, days) => {
  const now = new Date();
  const keys = Array.from({ length: days }, (_, i) => dayKey(new Date(now.getTime() - (days - 1 - i) * DAY_MS)));
  const since = new Date(now.getTime() - days * DAY_MS);

  const [all, inPeriod, savesTotal, savesPeriod, people, connects, connectsPeriod] = await Promise.all([
    CardStatDay.aggregate([
      { $match: { slug } },
      { $group: { _id: null, views: { $sum: '$views' }, scans: { $sum: '$scans' } } },
    ]),
    CardStatDay.find({ slug, day: { $in: keys } }).lean(),
    SavedCard.countDocuments(saved),
    SavedCard.countDocuments({ ...saved, createdAt: { $gte: since } }),
    CardScan.countDocuments({ slug }),
    personId ? countConnects(slug, personId) : 0,
    personId ? countConnects(slug, personId, since) : 0,
  ]);

  const byDay = new Map(inPeriod.map((row) => [row.day, row]));
  const daily = keys.map((day) => ({ day, views: byDay.get(day)?.views ?? 0, scans: byDay.get(day)?.scans ?? 0 }));
  const via = {};
  for (const row of inPeriod) {
    for (const [key, n] of Object.entries(row.via ?? {})) via[key] = (via[key] ?? 0) + (n ?? 0);
  }
  const sources = Object.entries(via)
    .filter(([key, n]) => n > 0 && SOURCE[key])
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => ({ via: key, label: SOURCE[key][0], detail: SOURCE[key][1], views: n }));

  return {
      days,
      totals: {
        views: all[0]?.views ?? 0,
        scans: all[0]?.scans ?? 0,
        saves: savesTotal,
        connects,
        people,
      },
      period: {
        from: keys[0],
        to: keys[keys.length - 1],
        views: daily.reduce((sum, row) => sum + row.views, 0),
        scans: daily.reduce((sum, row) => sum + row.scans, 0),
        saves: savesPeriod,
        connects: connectsPeriod,
      },
      daily,
      sources,
  };
};

export const getCardStats = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  const days = Number(req.query.days) === 30 ? 30 : 7;
  const stats = await buildStats({ slug: card.slug, saved: { cardId: card._id }, personId: card.userId }, days);
  res.status(200).json({ success: true, data: { cardId: String(card._id), ...stats } });
});

/**
 * GET /cards/:id/team/:memberId/stats?days=7|30 — the Business card owner's
 * view of one team member's card (Team member screen: Scans / Saves /
 * Connected). Same shape as /cards/:id/stats. Counts the team card's own slug;
 * Connected = people who connected with the member after seeing it. A member
 * who never joined has no team card yet: all zeros.
 */
export const getTeamMemberStats = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  if (card.kind !== 'business') {
    throw new ApiError(409, 'Only a Business card has a team', undefined, 'CARD_KIND');
  }
  const row = await TeamMember.findOne({ _id: req.params.memberId, businessCardId: card._id }).catch(() => null);
  if (!row) throw new ApiError(404, 'Team member not found');
  const days = Number(req.query.days) === 30 ? 30 : 7;
  // No slug until they join: every count comes back 0, same shape.
  const stats = await buildStats(
    { slug: row.slug ?? `none:${row._id}`, saved: { teamMemberId: row._id }, personId: row.memberUserId },
    days
  );
  res.status(200).json({ success: true, data: { cardId: String(card._id), memberId: String(row._id), ...stats } });
});
