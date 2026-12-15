import { env } from '../config/env.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadOwnHotspot } from '../utils/hostGuard.js';
import { isFinished } from '../utils/hostedVisibility.js';
import { attendedCounts, hotspotStats, ratingJson, revenueJson } from '../utils/hotspotStats.js';
import { pageMeta, readPagination } from '../utils/pagination.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Settings → Hidden hotspots, and the Recap screen behind a finished card.
 *
 * Ruled 1 Oct 2026. A host hides a **finished** hotspot (past or cancelled) from
 * their public profile; nothing else changes — reviews, payouts, insights and the
 * attendees' own history are untouched, and unhiding puts it straight back.
 * Delete from this list is the existing soft delete (`DELETE
 * /hotspots/{id}/permanent` → `archivedAt`), after which the hotspot is gone from
 * this list too.
 */

/** Owner-only load that also treats a host-deleted hotspot as gone. */
const loadOwnLive = async (req) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  if (hotspot.archivedAt) throw new ApiError(404, 'Hotspot not found');
  return hotspot;
};

const assertFinished = (hotspot) => {
  if (!isFinished(hotspot)) {
    throw new ApiError(409, 'Only a past or cancelled hotspot can be hidden or recapped', {
      code: 'HOTSPOT_NOT_FINISHED',
      phase: hotspot.phase(),
    });
  }
};

// By id, like GET /hotspots/:id/share — the slug changes on rename.
export const shareUrlFor = (hotspot) => `${env.storage.publicBaseUrl}/h/${String(hotspot._id)}`;

const hiddenActions = (id) => [
  { kind: 'unhide', label: 'Unhide', endpoint: `DELETE /hotspots/${id}/hide` },
  { kind: 'recap', label: 'Recap', endpoint: `GET /hotspots/${id}/recap` },
  { kind: 'insights', label: 'Insights', endpoint: `GET /hotspots/${id}/insights` },
  { kind: 'delete', label: 'Delete', endpoint: `DELETE /hotspots/${id}/permanent`, destructive: true },
];

/** POST /hotspots/{id}/hide — idempotent: hiding twice keeps the first `hiddenAt`. */
export const hideHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnLive(req);
  assertFinished(hotspot);

  if (!hotspot.hiddenAt) {
    hotspot.hiddenAt = new Date();
    await hotspot.save();
  }

  res.status(200).json({
    success: true,
    message: 'Hidden from your profile — reviews, payouts and insights are untouched',
    data: { id: String(hotspot._id), hidden: true, hiddenAt: hotspot.hiddenAt },
  });
});

/** DELETE /hotspots/{id}/hide — back on the profile and in the Hotspots tab. Idempotent. */
export const unhideHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnLive(req);

  if (hotspot.hiddenAt) {
    hotspot.hiddenAt = null;
    await hotspot.save();
  }

  res.status(200).json({
    success: true,
    message: 'Back on your profile',
    data: { id: String(hotspot._id), hidden: false, hiddenAt: null },
  });
});

/** POST /hotspots/me/hidden/unhide-all — the "Unhide all" link. */
export const unhideAll = asyncHandler(async (req, res) => {
  const result = await Hotspot.updateMany(
    { hostUserId: req.user.id, archivedAt: null, hiddenAt: { $ne: null } },
    { $set: { hiddenAt: null } }
  );

  res.status(200).json({
    success: true,
    message: result.modifiedCount ? `${result.modifiedCount} back on your profile` : 'Nothing was hidden',
    data: { unhidden: result.modifiedCount ?? 0 },
  });
});

/**
 * GET /hotspots/me/hidden — the list, newest hidden first.
 *
 * Cards print "18 attended · 4.8 ★ from 12 reviews", "₹3,600 collected · payout
 * settled" and "Hidden 2 Sep" — the same figures insights shows (utils/
 * hotspotStats.js), with `attended` counted in one aggregation for the page.
 */
export const listHidden = asyncHandler(async (req, res) => {
  const q = readPagination(req.query);
  const filter = { hostUserId: req.user.id, archivedAt: null, hiddenAt: { $ne: null } };

  const [items, total] = await Promise.all([
    Hotspot.find(filter).sort({ hiddenAt: -1, _id: -1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    Hotspot.countDocuments(filter),
  ]);
  const attended = await attendedCounts(items.map((item) => item._id));

  res.status(200).json({
    success: true,
    data: items.map((hotspot) => {
      const id = String(hotspot._id);
      const revenue = revenueJson(hotspot);
      return {
        id,
        title: hotspot.name,
        startsAt: hotspot.startsAt ?? null,
        endsAt: hotspot.endsAt ?? null,
        phase: hotspot.phase(),
        location: { name: hotspot.location?.name ?? null, city: hotspot.location?.city ?? null },
        coverUrl: buildPublicUrl(hotspot.coverKey),
        attended: attended.get(id) ?? 0,
        rating: ratingJson(hotspot),
        collected: revenue.collected,
        currency: revenue.currency,
        pricingMode: revenue.pricingMode,
        payoutStatus: revenue.payoutStatus,
        hiddenAt: hotspot.hiddenAt,
        actions: hiddenActions(id),
      };
    }),
    meta: pageMeta(q, total, req),
  });
});

/**
 * GET /hotspots/{id}/recap — the read-only summary behind Recap.
 *
 * Built from the same helper as insights. `photos` is the cover only today: the
 * service stores no gallery for a hotspot and feed posts are not linked to one,
 * so there is nothing else honest to show. The field is an array (max 6) so a
 * gallery can be added later without a shape change.
 */
export const getRecap = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnLive(req);
  assertFinished(hotspot);

  const stats = await hotspotStats(hotspot);
  const coverUrl = buildPublicUrl(hotspot.coverKey);
  const [lng, lat] = hotspot.location?.point?.coordinates ?? [];

  res.status(200).json({
    success: true,
    data: {
      id: String(hotspot._id),
      title: hotspot.name,
      phase: hotspot.phase(),
      startsAt: hotspot.startsAt ?? null,
      endsAt: hotspot.endsAt ?? null,
      location: {
        name: hotspot.location?.name ?? null,
        addressNote: hotspot.location?.addressNote ?? null,
        city: hotspot.location?.city ?? null,
        lat: lat ?? null,
        lng: lng ?? null,
      },
      coverUrl,
      photos: [coverUrl].filter(Boolean).slice(0, 6),
      attended: stats.attended,
      joined: stats.joined,
      rating: stats.rating,
      revenue: {
        collected: stats.revenue.collected,
        currency: stats.revenue.currency,
        payoutStatus: stats.revenue.payoutStatus,
      },
      isHidden: Boolean(hotspot.hiddenAt),
      shareUrl: shareUrlFor(hotspot),
    },
  });
});
