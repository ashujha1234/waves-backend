import mongoose from 'mongoose';

import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HOTSPOT_REPORT_REASONS, HotspotReport } from '../models/hotspotReport.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ensureCaseFields } from '../utils/reportCase.js';
import { buildPublicUrl } from '../utils/storage.js';
import { ensureRef, loadBook } from './adminPayments.controller.js';
import { statusOf } from './adminPayouts.controller.js';

/**
 * Admin console AD-15 — this service's half of Overview, notifications,
 * global search and export. Internal only (x-internal-key); user-service
 * adds names and decides what each console role may see.
 */

const H = 3_600_000;
const DAY = 24 * H;
const IST = 330 * 60_000; // days on the Overview chart are India days
const CLOSED = ['actioned', 'reviewed', 'dismissed'];
const SEV_ORDER = { high: 0, medium: 1, low: 2 };
const reasonLabel = (key) => HOTSPOT_REPORT_REASONS.find((r) => r.key === key)?.label ?? key;
const consoleStatus = (s) => (s === 'actioned' || s === 'reviewed' ? 'resolved' : s);
const closedAt = (r) => r.decision?.at ?? r.reviewedAt ?? null;
const istDayStart = (t) => Math.floor((t + IST) / DAY) * DAY - IST;
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const filled = (rows) => Promise.all(rows.map((r) => (r.caseRef && r.severity ? r : ensureCaseFields(r))));

const reportRow = (r, hotspotBy, now) => {
  const h = hotspotBy.get(String(r.hotspot));
  return {
    id: String(r._id),
    caseRef: r.caseRef,
    hotspot: { id: String(r.hotspot), name: h?.name ?? null, coverUrl: h?.coverKey ? buildPublicUrl(h.coverKey) : null },
    hostUserId: r.hostUserId,
    reason: { key: r.reason, label: reasonLabel(r.reason) },
    severity: r.severity,
    status: consoleStatus(r.status),
    createdAt: r.createdAt,
    ageHours: Math.max(0, Math.floor((now - new Date(r.createdAt).getTime()) / H)),
  };
};

/** GET /internal/admin/overview — reports, hotspots, payments, payout numbers. */
export const overview = asyncHandler(async (req, res) => {
  const now = Date.now();
  const todayStart = istDayStart(now);
  const chartStart = todayStart - 6 * DAY;
  const [activeRaw, closedWeek, chartRows, reasonRows, activeHotspots, newHotspots, book, payoutRows] = await Promise.all([
    HotspotReport.find({ status: { $in: ACTIVE_REPORT_STATUSES } }).lean(),
    HotspotReport.find({ status: { $in: CLOSED }, $or: [{ 'decision.at': { $gte: new Date(now - 7 * DAY) } }, { 'decision.at': null, reviewedAt: { $gte: new Date(now - 7 * DAY) } }] })
      .select('createdAt decision reviewedAt status')
      .lean(),
    HotspotReport.find({ createdAt: { $gte: new Date(chartStart) } }).select('createdAt').lean(),
    HotspotReport.aggregate([{ $match: { createdAt: { $gte: new Date(now - 30 * DAY) } } }, { $group: { _id: '$reason', n: { $sum: 1 } } }]),
    Hotspot.countDocuments({ status: 'published', endsAt: { $gt: new Date(now) } }),
    Hotspot.countDocuments({ status: 'published', createdAt: { $gte: new Date(now - 7 * DAY) } }),
    loadBook(),
    HostPayoutAccount.find({ removedAt: null }).select('userId status lastError supportReason adminPause statusChangedAt activatedAt submittedAt updatedAt createdAt').lean(),
  ]);

  const active = await filled(activeRaw);
  const hotspotIds = [...new Set(active.map((r) => String(r.hotspot)))].map((id) => new mongoose.Types.ObjectId(id));
  const hotspots = await Hotspot.find({ _id: { $in: hotspotIds } }).select('name coverKey').lean();
  const hotspotBy = new Map(hotspots.map((h) => [String(h._id), h]));

  const needing = [...active].sort((a, b) => (SEV_ORDER[a.severity] ?? 3) - (SEV_ORDER[b.severity] ?? 3) || new Date(b.createdAt) - new Date(a.createdAt));
  const high = active.filter((r) => r.severity === 'high').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const closeHours = closedWeek.map((r) => (new Date(closedAt(r)) - new Date(r.createdAt)) / H).filter((x) => x >= 0);

  const perDay = Array.from({ length: 7 }, (_, i) => {
    const from = chartStart + i * DAY;
    return { date: new Date(from + IST).toISOString().slice(0, 10), count: chartRows.filter((r) => { const t = new Date(r.createdAt).getTime(); return t >= from && t < from + DAY; }).length };
  });
  const reasonTotal = reasonRows.reduce((t, r) => t + r.n, 0);

  const refunding = book.filter((e) => e.sum.counts.refunding > 0);
  const sinceOf = (r) => new Date(r.statusChangedAt ?? r.updatedAt ?? r.createdAt).getTime();
  const needsFix = payoutRows.filter((r) => statusOf(r) === 'needs_fix').sort((a, b) => sinceOf(b) - sinceOf(a));

  res.status(200).json({
    success: true,
    data: {
      reports: {
        open: active.filter((r) => r.status === 'open').length,
        inReview: active.filter((r) => r.status === 'in_review').length,
        active: active.length,
        openedToday: active.filter((r) => new Date(r.createdAt).getTime() >= todayStart).length,
        filedToday: chartRows.filter((r) => new Date(r.createdAt).getTime() >= todayStart).length,
        closedLast7Days: closedWeek.length,
        medianCloseHours: closeHours.length ? Math.round(median(closeHours) * 10) / 10 : null,
        perDay,
        topReasons: reasonRows
          .sort((a, b) => b.n - a.n)
          .map((r) => ({ key: r._id, label: reasonLabel(r._id), count: r.n, percent: reasonTotal ? Math.round((r.n / reasonTotal) * 100) : 0 })),
        reasonsWindowDays: 30,
        needingAction: needing.slice(0, 8).map((r) => reportRow(r, hotspotBy, now)),
        highSeverity: { count: high.length, latest: high.slice(0, 2).map((r) => reportRow(r, hotspotBy, now)) },
      },
      hotspots: { active: activeHotspots, newThisWeek: newHotspots },
      payments: {
        currency: 'INR',
        refunding: {
          amountMinor: refunding.reduce((t, e) => t + e.sum.sums.refundingMinor, 0),
          payments: refunding.reduce((t, e) => t + e.sum.counts.refunding, 0),
          transactions: refunding.length,
          refs: refunding.map((e) => e.h.moderation?.paymentRef).filter(Boolean),
        },
        readyToRelease: { amountMinor: book.reduce((t, e) => t + e.sum.sums.readyMinor, 0), hotspots: book.filter((e) => e.sum.counts.ready > 0).length },
      },
      payouts: {
        needsFix: needsFix.length,
        needsFixAccounts: needsFix.slice(0, 5).map((r) => ({
          id: String(r._id),
          userId: r.userId,
          reason: r.supportReason ?? r.lastError ?? r.status,
          since: r.statusChangedAt ?? r.updatedAt ?? r.createdAt,
        })),
      },
    },
  });
});

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** GET /internal/admin/search?q= — hotspots by name, R-xxxx case, T-xxxx transaction. */
export const search = asyncHandler(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 2) throw new ApiError(400, 'q must be at least 2 characters', undefined, 'VALIDATION_FAILED');
  const limit = Math.min(10, Math.max(1, Number.parseInt(req.query.limit, 10) || 5));
  const byId = mongoose.isValidObjectId(q) ? [{ _id: new mongoose.Types.ObjectId(q) }] : [];
  const [hotspots, report, txn] = await Promise.all([
    Hotspot.find({ status: { $ne: 'draft' }, $or: [{ name: { $regex: escapeRe(q), $options: 'i' } }, ...byId] })
      .sort({ startsAt: -1 })
      .limit(limit)
      .select('name status startsAt endsAt coverKey hostUserId location.city')
      .lean(),
    /^R-\d+$/i.test(q) ? HotspotReport.findOne({ caseRef: q.toUpperCase() }).select('caseRef hotspot reason severity status').lean() : null,
    /^T-\d+$/i.test(q) ? Hotspot.findOne({ 'moderation.paymentRef': q.toUpperCase() }).select('name moderation.paymentRef').lean() : null,
  ]);
  const reportHotspot = report ? await Hotspot.findById(report.hotspot).select('name').lean() : null;
  res.status(200).json({
    success: true,
    data: {
      hotspots: hotspots.map((h) => ({
        id: String(h._id),
        name: h.name,
        status: h.status,
        startsAt: h.startsAt ?? null,
        city: h.location?.city ?? null,
        coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null,
        hostUserId: h.hostUserId,
      })),
      report: report ? { caseRef: report.caseRef, hotspotName: reportHotspot?.name ?? null, reason: reasonLabel(report.reason), severity: report.severity, status: consoleStatus(report.status) } : null,
      transaction: txn ? { txn: txn.moderation.paymentRef, hotspotName: txn.name } : null,
    },
  });
});

const EXPORT_CAP = 20_000;
const rangeOf = (q) => {
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) throw new ApiError(400, 'from / to must be dates', undefined, 'VALIDATION_FAILED');
  return { from, to };
};
const inRange = (at, { from, to }) => {
  if (!from && !to) return true;
  const t = at ? new Date(at).getTime() : NaN;
  if (Number.isNaN(t)) return false;
  return (!from || t >= from.getTime()) && (!to || t <= to.getTime());
};

/** GET /internal/admin/export/reports?from&to — every hotspot report filed in the range. */
export const exportReports = asyncHandler(async (req, res) => {
  const range = rangeOf(req.query);
  const filter = range.from || range.to ? { createdAt: { ...(range.from ? { $gte: range.from } : {}), ...(range.to ? { $lte: range.to } : {}) } } : {};
  const rows = await filled(await HotspotReport.find(filter).sort({ createdAt: -1 }).limit(EXPORT_CAP + 1).lean());
  const hotspots = await Hotspot.find({ _id: { $in: [...new Set(rows.map((r) => String(r.hotspot)))] } }).select('name').lean();
  const nameBy = new Map(hotspots.map((h) => [String(h._id), h.name]));
  res.status(200).json({
    success: true,
    data: {
      truncated: rows.length > EXPORT_CAP,
      rows: rows.slice(0, EXPORT_CAP).map((r) => ({
        caseRef: r.caseRef,
        hotspot: nameBy.get(String(r.hotspot)) ?? null,
        hostUserId: r.hostUserId,
        reporterUserId: r.reporterUserId,
        reason: reasonLabel(r.reason),
        severity: r.severity,
        status: consoleStatus(r.status),
        outcome: r.outcome ?? null,
        decision: r.decision?.kind ?? null,
        filedAt: r.createdAt,
        closedAt: CLOSED.includes(r.status) ? closedAt(r) : null,
      })),
    },
  });
});

/** GET /internal/admin/export/payments?from&to — one row per paid hotspot (T-xxxx), first payment in the range. */
export const exportPayments = asyncHandler(async (req, res) => {
  const range = rangeOf(req.query);
  const book = await loadBook();
  const firstPaid = (e) => e.pays.reduce((m, p) => (p.capturedAt && (!m || p.capturedAt < m) ? p.capturedAt : m), null);
  const picked = book.filter((e) => inRange(firstPaid(e), range)).sort((a, b) => new Date(firstPaid(b)) - new Date(firstPaid(a)));
  const rows = [];
  for (const e of picked.slice(0, EXPORT_CAP)) {
    rows.push({
      txn: await ensureRef(e.h), // eslint-disable-line no-await-in-loop
      hotspot: e.h.name,
      hostUserId: e.h.hostUserId,
      amountMinor: e.sum.amountMinor,
      attendees: e.sum.attendees,
      status: e.sum.status,
      reason: e.sum.reason.label,
      refundedMinor: e.sum.sums.refundedMinor,
      releasedMinor: e.sum.sums.releasedMinor,
      firstPaidAt: firstPaid(e),
    });
  }
  res.status(200).json({ success: true, data: { truncated: picked.length > EXPORT_CAP, currency: 'INR', rows } });
});
