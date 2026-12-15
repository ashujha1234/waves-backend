import mongoose from 'mongoose';

import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { HostRestriction, activeRestriction } from '../models/hostRestriction.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HotspotReport } from '../models/hotspotReport.model.js';
import { Payment } from '../models/payment.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * Admin console Users (AD-3) — what user-service needs from this service for
 * the Users list and User Detail. Internal only (x-internal-key).
 */

const LIVE = { status: { $ne: 'draft' } };

/**
 * GET /internal/admin/hosts — every host at once, for the Users list (tabs
 * Hosts / Flagged / Suspended, the Hotspots column and the KPIs).
 */
export const listHosts = asyncHandler(async (req, res) => {
  const now = new Date();
  const [hosts, reports, payouts, restrictions] = await Promise.all([
    Hotspot.aggregate([{ $match: LIVE }, { $group: { _id: '$hostUserId', hosted: { $sum: 1 } } }]),
    HotspotReport.aggregate([{ $match: { status: { $in: ACTIVE_REPORT_STATUSES } } }, { $group: { _id: '$hostUserId', open: { $sum: 1 } } }]),
    HostPayoutAccount.distinct('userId', { status: 'activated', removedAt: null }),
    HostRestriction.find({ active: true, $or: [{ until: null }, { until: { $gt: now } }] }).select('hostUserId since until').lean(),
  ]);
  res.status(200).json({
    success: true,
    data: {
      hosts: hosts.map((h) => ({ userId: h._id, hosted: h.hosted })),
      openReports: reports.map((r) => ({ userId: r._id, open: r.open })),
      payoutsActive: payouts,
      suspended: restrictions.map((r) => ({ userId: r.hostUserId, since: r.since, until: r.until })),
    },
  });
});

const displayStatus = (h, openReported, now) => {
  if (h.status === 'cancelled') return 'cancelled';
  if (openReported) return 'reported';
  if (h.status === 'completed' || (h.endsAt && h.endsAt < now)) return 'completed';
  if (h.startsAt && h.startsAt <= now) return 'live';
  return 'upcoming';
};

/** GET /internal/admin/users/:userId/host-summary — User Detail, hosting side. */
export const hostSummary = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const now = new Date();
  const hotspots = await Hotspot.find({ hostUserId: userId, ...LIVE })
    .select('name startsAt endsAt status joinedCount maxSpots pricing rating createdAt coverKey')
    .sort({ startsAt: -1 })
    .lean();
  const ids = hotspots.map((h) => h._id);

  const [money, reports, payout, restriction] = await Promise.all([
    Payment.aggregate([
      { $match: { hotspot: { $in: ids }, capturedAt: { $ne: null } } },
      { $group: { _id: '$hotspot', collected: { $sum: '$amountMinor' }, refunded: { $sum: '$refundedMinor' } } },
    ]),
    HotspotReport.find({ hostUserId: userId }).sort({ createdAt: -1 }).limit(50).lean(),
    HostPayoutAccount.findOne({ userId, removedAt: null }).sort({ createdAt: -1 }).select('status settlement.method settlement.ifsc settlement.vpa').lean(),
    activeRestriction(userId, now),
  ]);
  const moneyBy = new Map(money.map((m) => [String(m._id), m]));
  const nameBy = new Map(hotspots.map((h) => [String(h._id), h.name]));
  const openReported = new Set(reports.filter((r) => ACTIVE_REPORT_STATUSES.includes(r.status)).map((r) => String(r.hotspot)));

  let ratingSum = 0;
  let ratingCount = 0;
  let attendees = 0;
  for (const h of hotspots) {
    ratingSum += (h.rating?.average ?? 0) * (h.rating?.count ?? 0);
    ratingCount += h.rating?.count ?? 0;
    if (h.status !== 'cancelled' && h.endsAt && h.endsAt < now) attendees += h.joinedCount ?? 0;
  }
  const reportedHotspots = new Set(reports.map((r) => String(r.hotspot)));

  res.status(200).json({
    success: true,
    data: {
      hosted: hotspots.length,
      hostSince: hotspots.length ? hotspots.reduce((min, h) => (h.createdAt < min ? h.createdAt : min), hotspots[0].createdAt) : null,
      attendeesServed: attendees,
      rating: ratingCount ? { average: Math.round((ratingSum / ratingCount) * 10) / 10, count: ratingCount } : null,
      collectedMinor: money.reduce((s, m) => s + (m.collected ?? 0), 0),
      refundsIssuedMinor: money.reduce((s, m) => s + (m.refunded ?? 0), 0),
      reportRate: { reportedHotspots: reportedHotspots.size, hosted: hotspots.length },
      reports: reports.map((r) => ({
        id: String(r._id),
        hotspotId: String(r.hotspot),
        hotspotName: nameBy.get(String(r.hotspot)) ?? null,
        reason: r.reason,
        status: r.status,
        reporterUserId: r.reporterUserId,
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt ?? null,
      })),
      recent: hotspots.slice(0, 5).map((h) => ({
        id: String(h._id),
        name: h.name,
        startsAt: h.startsAt ?? null,
        joined: h.joinedCount ?? 0,
        capacity: h.maxSpots ?? null,
        price: h.pricing?.mode === 'free' ? 0 : h.pricing?.splitPerPerson ?? null,
        collectedMinor: moneyBy.get(String(h._id))?.collected ?? 0,
        status: displayStatus(h, openReported.has(String(h._id)), now),
      })),
      upcomingCount: hotspots.filter((h) => h.status === 'published' && h.startsAt && h.startsAt > now).length,
      payout: payout
        ? { method: payout.settlement?.method ?? 'bank', status: payout.status, active: payout.status === 'activated', ifsc: payout.settlement?.ifsc ?? null, vpa: payout.settlement?.vpa ?? null }
        : null,
      suspension: restriction
        ? { since: restriction.since, until: restriction.until ?? null, untilReviewed: !restriction.until, reason: restriction.reason }
        : null,
    },
  });
});

/**
 * PUT /internal/admin/users/:userId/hosting-restriction { until: ISO | null, reason, by }
 * Starts (or replaces) a hosting suspension. `until: null` = until reviewed.
 */
export const setHostingRestriction = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { until = null, reason = null, by = null } = req.body ?? {};
  let untilDate = null;
  if (until !== null) {
    untilDate = new Date(until);
    if (Number.isNaN(untilDate.getTime()) || untilDate <= new Date()) {
      throw new ApiError(400, 'until must be a future date or null', undefined, 'VALIDATION_FAILED');
    }
  }
  const row = await HostRestriction.findOneAndUpdate(
    { hostUserId: String(userId) },
    { $set: { active: true, since: new Date(), until: untilDate, reason, by, liftedAt: null, liftedBy: null } },
    { upsert: true, new: true }
  ).lean();
  res.status(200).json({ success: true, data: { since: row.since, until: row.until, untilReviewed: !row.until } });
});

/** DELETE /internal/admin/users/:userId/hosting-restriction { by } — lift it. */
export const liftHostingRestriction = asyncHandler(async (req, res) => {
  const row = await HostRestriction.findOneAndUpdate(
    { hostUserId: String(req.params.userId), active: true },
    { $set: { active: false, liftedAt: new Date(), liftedBy: req.body?.by ?? null } },
    { new: true }
  ).lean();
  res.status(200).json({ success: true, data: { lifted: Boolean(row) } });
});

/**
 * GET /internal/admin/activity-usage?ids=a,b — AD-13 Activities: hotspots per
 * activity id (all but drafts; `upcoming` = published and not started yet).
 * No ids = every activity that has a hotspot.
 */
export const activityUsage = asyncHandler(async (req, res) => {
  const ids = String(req.query.ids ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 500);
  const now = new Date();
  const rows = await Hotspot.aggregate([
    { $match: { status: { $ne: 'draft' }, ...(ids.length ? { 'activity.id': { $in: ids } } : { 'activity.id': { $type: 'string' } }) } },
    {
      $group: {
        _id: '$activity.id',
        hotspots: { $sum: 1 },
        upcoming: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'published'] }, { $gt: ['$startsAt', now] }] }, 1, 0] } },
      },
    },
  ]);
  res.status(200).json({ success: true, data: Object.fromEntries(rows.map((r) => [r._id, { hotspots: r.hotspots, upcoming: r.upcoming }])) });
});

/**
 * GET /internal/admin/users/:userId/payments?hotspotId= — AD-14 Support: a
 * user's paid seats and their refunds, for the ticket's "Linked refund" box.
 * Newest first, at most 10 (or that one hotspot's).
 */
export const userPayments = asyncHandler(async (req, res) => {
  const filter = { userId: String(req.params.userId), status: { $in: ['captured', 'refunded'] } };
  if (req.query.hotspotId) {
    if (!mongoose.isValidObjectId(req.query.hotspotId)) throw new ApiError(400, 'hotspotId is not an id', undefined, 'VALIDATION_FAILED');
    filter.hotspot = req.query.hotspotId;
  }
  const rows = await Payment.find(filter).sort({ createdAt: -1 }).limit(10).populate('hotspot', 'name startsAt status').lean();
  res.status(200).json({
    success: true,
    data: rows.map((p) => ({
      id: String(p._id),
      hotspot: p.hotspot ? { id: String(p.hotspot._id), name: p.hotspot.name, startsAt: p.hotspot.startsAt ?? null, status: p.hotspot.status } : null,
      status: p.status,
      amountMinor: p.amountMinor,
      currency: p.currency,
      paidAt: p.capturedAt ?? p.createdAt,
      refund: p.refund?.status
        ? {
            reference: p.refund.reference ?? null,
            reason: p.refund.reason ?? null,
            status: p.refund.status,
            amountMinor: p.refund.amountMinor,
            sentAt: p.refund.sentAt ?? null,
            processedAt: p.refund.processedAt ?? null,
            failedAt: p.refund.failedAt ?? null,
            failureReason: p.refund.failureReason ?? null,
            expectedBy: p.refund.expectedBy ?? null,
          }
        : null,
    })),
  });
});
