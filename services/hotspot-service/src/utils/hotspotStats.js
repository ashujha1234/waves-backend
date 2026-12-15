import { Participant } from '../models/participant.model.js';

/**
 * The figures the Insights screen, the Recap screen and the Hidden hotspots
 * cards all print — "18 attended · 4.8 ★ from 12 reviews · ₹3,600 collected ·
 * payout settled".
 *
 * One place so the three screens can never disagree about the same hotspot:
 *
 *   - `attended` — participants the host checked in (`checkedInAt` set). The
 *     insights headline's number, not `funnel.attended`.
 *   - `joined`   — `funnel.joined`, the historical count: it does not fall when
 *     somebody leaves, because the recap is a record of the event.
 *   - `rating`   — the denormalised `{ average, count }` on the hotspot.
 *   - `revenue`  — `revenue.collected` is the host's price summed over paid seats
 *     (never the 2% fee, per the 29 Aug ruling), in rupees; `payoutStatus` is the
 *     same stored `not_applicable | pending | settled` insights shows.
 */
export const revenueJson = (hotspot) => ({
  collected: hotspot.revenue?.collected ?? 0,
  pendingAmount: hotspot.revenue?.pendingAmount ?? 0,
  currency: hotspot.pricing?.currency ?? 'INR',
  pricingMode: hotspot.pricing?.mode ?? 'free',
  perPerson: hotspot.pricing?.splitPerPerson ?? 0,
  payoutStatus: hotspot.revenue?.payoutStatus ?? 'not_applicable',
  payoutSettledAt: hotspot.revenue?.payoutSettledAt ?? null,
});

export const ratingJson = (hotspot) => ({
  average: hotspot.rating?.average ?? 0,
  count: hotspot.rating?.count ?? 0,
});

/** Checked-in counts for a page of hotspots, in one aggregation. Map<idString, n>. */
export const attendedCounts = async (hotspotIds) => {
  if (!hotspotIds.length) return new Map();
  const rows = await Participant.aggregate([
    { $match: { hotspot: { $in: hotspotIds }, checkedInAt: { $ne: null } } },
    { $group: { _id: '$hotspot', count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row) => [String(row._id), row.count]));
};

/** Everything one hotspot's insights / recap needs beyond the document itself. */
export const hotspotStats = async (hotspot) => {
  const [attended, going] = await Promise.all([
    Participant.countDocuments({ hotspot: hotspot._id, checkedInAt: { $ne: null } }),
    Participant.countDocuments({ hotspot: hotspot._id, status: 'going' }),
  ]);
  return {
    attended,
    going,
    joined: hotspot.funnel?.joined ?? 0,
    views: hotspot.funnel?.saw ?? 0,
    rating: ratingJson(hotspot),
    revenue: revenueJson(hotspot),
  };
};
