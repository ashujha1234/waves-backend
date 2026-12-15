import mongoose from 'mongoose';

import { auditReq } from '../middlewares/adminAudit.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { activeRestriction } from '../models/hostRestriction.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HotspotReport } from '../models/hotspotReport.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { addStrike, messageUserAsSupport } from '../services/adminInternal.client.js';
import { notify } from '../services/notification.client.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';
import { runCancellation } from './hotspot.controller.js';

/**
 * Admin console Hotspots (AD-4): list, KPIs, detail, unlist / relist,
 * cancel & refund everyone, message host.
 *
 * Status shown (one word, the console's): cancelled | removed (cancelled by an
 * admin decision) | reported (an open report) | completed | live | upcoming.
 * Drafts never appear. Money is in minor units (paise) from the payment
 * ledger; prices are in rupees as the app stores them.
 *
 * Payment state: none (nothing collected) | held (escrow until the hotspot
 * ends) | released (paid out) | refunded. "on_hold" (paused because of a
 * report) comes with AD-6.
 */

const DAY = 86_400_000;
const TABS = ['all', 'live', 'upcoming', 'completed', 'cancelled', 'reported'];
const NOT_DRAFT = { status: { $ne: 'draft' } };
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameOf = (p) => p?.displayName || p?.fullName || (p?.username ? `@${p.username}` : null);

/** Start of this month in India (UTC+05:30), the console's month. */
const monthStartIst = (now = new Date()) => {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000);
};

const reportedIds = async () => HotspotReport.distinct('hotspot', { status: { $in: ACTIVE_REPORT_STATUSES } });

const tabFilter = (tab, now, reported) => {
  const notReported = { _id: { $nin: reported } };
  switch (tab) {
    case 'live':
      return { status: 'published', startsAt: { $lte: now }, endsAt: { $gt: now }, ...notReported };
    case 'upcoming':
      return { status: 'published', startsAt: { $gt: now }, ...notReported };
    case 'completed':
      return { $or: [{ status: 'completed' }, { status: 'published', endsAt: { $lte: now } }], ...notReported };
    case 'cancelled':
      return { status: 'cancelled' };
    case 'reported':
      return { status: { $nin: ['draft', 'cancelled'] }, _id: { $in: reported } };
    default:
      return {};
  }
};

const displayStatus = (h, openReports, now) => {
  if (h.status === 'cancelled') return h.cancellation?.byAdmin && h.cancellation?.adminDecision === 'admin' ? 'removed' : 'cancelled';
  if (openReports > 0) return 'reported';
  if (h.status === 'completed' || (h.endsAt && h.endsAt <= now)) return 'completed';
  if (h.startsAt && h.startsAt <= now) return 'live';
  return 'upcoming';
};

const listingOf = (h) => (h.status === 'cancelled' ? 'removed' : h.moderation?.unlistedAt ? 'unlisted' : 'visible');

export const paymentStateOf = (h, money) => {
  const collected = money?.collected ?? 0;
  const refunded = money?.refunded ?? 0;
  if (!collected) return 'none';
  if (h.status === 'cancelled' || refunded >= collected) return 'refunded';
  if (h.revenue?.payoutStatus === 'settled') return 'released';
  // Held because a report on this hotspot is still open (utils/reportHold.js).
  if (money?.reportHeld) return 'on_hold';
  return 'held';
};

const priceOf = (h) => (h.pricing?.mode === 'paid' ? h.pricing?.splitPerPerson ?? 0 : 0);

export const moneyFor = async (ids) => {
  if (!ids.length) return new Map();
  const rows = await Payment.aggregate([
    { $match: { hotspot: { $in: ids }, capturedAt: { $ne: null } } },
    { $group: { _id: '$hotspot', collected: { $sum: '$amountMinor' }, refunded: { $sum: '$refundedMinor' }, payments: { $sum: 1 }, reportHeld: { $sum: { $cond: [{ $eq: ['$reportHold.active', true] }, 1, 0] } }, reportHeldMinor: { $sum: { $cond: [{ $eq: ['$reportHold.active', true] }, '$amountMinor', 0] } } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
};

const openReportCounts = async (ids) => {
  if (!ids.length) return new Map();
  const rows = await HotspotReport.aggregate([
    { $match: { hotspot: { $in: ids }, status: { $in: ACTIVE_REPORT_STATUSES } } },
    { $group: { _id: '$hotspot', open: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.open]));
};

/** q, city, category: the filters shared by the list and its tab counts. */
const baseFilter = (query) => {
  const and = [NOT_DRAFT];
  const q = String(query.q ?? '').trim().slice(0, 80);
  if (q) {
    const pattern = new RegExp(escapeRegex(q), 'i');
    const or = [{ name: pattern }, { 'location.name': pattern }, { 'location.city': pattern }, { 'activity.label': pattern }];
    if (mongoose.isValidObjectId(q)) or.push({ _id: new mongoose.Types.ObjectId(q) });
    and.push({ $or: or });
  }
  const city = String(query.city ?? '').trim();
  if (city && city !== 'all') and.push({ 'location.city': new RegExp(`^${escapeRegex(city)}$`, 'i') });
  const category = String(query.category ?? '').trim();
  if (category && category !== 'all') {
    and.push({ $or: [{ 'category.id': category }, { 'category.slug': category.toLowerCase() }, { 'category.label': new RegExp(`^${escapeRegex(category)}$`, 'i') }] });
  }
  return { $and: and };
};

/** GET /admin/hotspots/stats — the four KPI cards. */
export const hotspotsStats = asyncHandler(async (req, res) => {
  const now = new Date();
  const monthStart = monthStartIst(now);
  const reported = await reportedIds();

  const [live, upcoming, completedThisMonth, reportedRows] = await Promise.all([
    Hotspot.countDocuments({ status: 'published', startsAt: { $lte: now }, endsAt: { $gt: now } }),
    Hotspot.countDocuments({ status: 'published', startsAt: { $gt: now, $lte: new Date(now.getTime() + 30 * DAY) } }),
    Hotspot.find({ status: { $in: ['published', 'completed'] }, endsAt: { $gte: monthStart, $lte: now } }).select('_id').lean(),
    Hotspot.find({ _id: { $in: reported }, status: { $nin: ['draft', 'cancelled'] } }).select('_id revenue status').lean(),
  ]);
  const completedMoney = await moneyFor(completedThisMonth.map((h) => h._id));
  const reportedMoney = await moneyFor(reportedRows.map((h) => h._id));
  const net = (m) => Math.max(0, (m.collected ?? 0) - (m.refunded ?? 0));

  res.status(200).json({
    success: true,
    data: {
      live,
      upcoming,
      upcomingWindowDays: 30,
      completedThisMonth: completedThisMonth.length,
      collectedThisMonthMinor: [...completedMoney.values()].reduce((s, m) => s + net(m), 0),
      reported: reportedRows.length,
      // Money still with chum on reported hotspots (not paid out, not refunded).
      heldOnReportedMinor: reportedRows
        .filter((h) => h.revenue?.payoutStatus !== 'settled')
        .reduce((s, h) => s + net(reportedMoney.get(String(h._id)) ?? {}), 0),
      currency: 'INR',
    },
  });
});

/** GET /admin/hotspots/filters — the City and Category dropdowns. */
export const hotspotsFilters = asyncHandler(async (req, res) => {
  const [cities, categories] = await Promise.all([
    Hotspot.distinct('location.city', { ...NOT_DRAFT, 'location.city': { $nin: [null, ''] } }),
    Hotspot.aggregate([
      { $match: { ...NOT_DRAFT, 'category.id': { $nin: [null, ''] } } },
      { $group: { _id: '$category.id', label: { $first: '$category.label' }, slug: { $first: '$category.slug' }, count: { $sum: 1 } } },
      { $sort: { label: 1 } },
    ]),
  ]);
  res.status(200).json({
    success: true,
    data: {
      cities: [...new Set(cities.map((c) => String(c).trim()))].sort((a, b) => a.localeCompare(b)),
      categories: categories.map((c) => ({ id: c._id, label: c.label, slug: c.slug, count: c.count })),
    },
  });
});

/** GET /admin/hotspots?tab&q&city&category&page&limit */
export const listHotspotsAdmin = asyncHandler(async (req, res) => {
  const now = new Date();
  const tab = TABS.includes(req.query.tab) ? req.query.tab : 'all';
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const reported = await reportedIds();
  const base = baseFilter(req.query);
  const filter = { $and: [...base.$and, tabFilter(tab, now, reported)] };

  const [rows, total, ...counts] = await Promise.all([
    Hotspot.find(filter)
      .select('name coverKey startsAt endsAt location category activity hostUserId joinedCount maxSpots pricing status cancellation moderation revenue createdAt')
      .sort({ startsAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Hotspot.countDocuments(filter),
    ...TABS.map((t) => Hotspot.countDocuments({ $and: [...base.$and, tabFilter(t, now, reported)] })),
  ]);
  const ids = rows.map((h) => h._id);
  const [money, reports, profiles] = await Promise.all([
    moneyFor(ids),
    openReportCounts(ids),
    getProfiles(req.accessToken, rows.map((h) => h.hostUserId)),
  ]);

  res.status(200).json({
    success: true,
    data: rows.map((h) => {
      const m = money.get(String(h._id));
      const host = profiles.get(h.hostUserId);
      const openReports = reports.get(String(h._id)) ?? 0;
      return {
        id: String(h._id),
        name: h.name,
        coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null,
        startsAt: h.startsAt ?? null,
        endsAt: h.endsAt ?? null,
        venue: h.location?.name ?? null,
        city: h.location?.city ?? null,
        category: h.category?.id ? { id: h.category.id, label: h.category.label } : null,
        activity: h.activity?.label ?? null,
        host: { userId: h.hostUserId, name: nameOf(host), username: host?.username ?? null, avatarUrl: host?.avatarUrl ?? null },
        joined: h.joinedCount ?? 0,
        capacity: h.maxSpots ?? null,
        price: priceOf(h),
        collectedMinor: Math.max(0, (m?.collected ?? 0) - (m?.refunded ?? 0)),
        grossCollectedMinor: m?.collected ?? 0,
        status: displayStatus(h, openReports, now),
        listing: listingOf(h),
        payment: paymentStateOf(h, m),
        openReports,
      };
    }),
    meta: {
      page,
      limit,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
      tab,
      counts: Object.fromEntries(TABS.map((t, i) => [t, counts[i]])),
      currency: 'INR',
    },
  });
});

export const loadHotspot = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Hotspot not found', undefined, 'HOTSPOT_NOT_FOUND');
  const hotspot = await Hotspot.findById(id);
  if (!hotspot || hotspot.status === 'draft') throw new ApiError(404, 'Hotspot not found', undefined, 'HOTSPOT_NOT_FOUND');
  return hotspot;
};

/** GET /admin/hotspots/:id — Hotspot Detail. */
export const getHotspotAdmin = asyncHandler(async (req, res) => {
  const now = new Date();
  const h = (await loadHotspot(req.params.id)).toObject({ transform: false });
  const started = Boolean(h.startsAt && h.startsAt <= now);

  const [participants, reports, money, payments, hosted, ratingAgg, payout, restriction] = await Promise.all([
    Participant.find({
      hotspot: h._id,
      userId: { $ne: h.hostUserId },
      $or: [{ status: { $in: ['going', 'reserved'] } }, { 'payment.status': { $in: ['paid', 'refunded'] } }],
    })
      .sort({ createdAt: 1 })
      .limit(1000)
      .lean(),
    HotspotReport.find({ hotspot: h._id }).sort({ createdAt: -1 }).limit(100).lean(),
    moneyFor([h._id]),
    Payment.find({ hotspot: h._id, capturedAt: { $ne: null } }).select('userId amountMinor refundedMinor payoutHoldUntil payoutTransferStatus').lean(),
    Hotspot.countDocuments({ hostUserId: h.hostUserId, ...NOT_DRAFT }),
    Hotspot.aggregate([
      { $match: { hostUserId: h.hostUserId, 'rating.count': { $gt: 0 } } },
      { $group: { _id: null, sum: { $sum: { $multiply: ['$rating.average', '$rating.count'] } }, count: { $sum: '$rating.count' } } },
    ]),
    HostPayoutAccount.findOne({ userId: h.hostUserId, removedAt: null }).sort({ createdAt: -1 }).select('status settlement.method').lean(),
    activeRestriction(h.hostUserId, now),
  ]);
  const profiles = await getProfiles(req.accessToken, [h.hostUserId, ...participants.map((p) => p.userId), ...reports.map((r) => r.reporterUserId)]);
  const m = money.get(String(h._id));
  const openReports = reports.filter((r) => ACTIVE_REPORT_STATUSES.includes(r.status)).length;
  const payment = paymentStateOf(h, m);
  const refundedBy = new Map(payments.map((p) => [p.userId, p]));
  const host = profiles.get(h.hostUserId);
  const net = Math.max(0, (m?.collected ?? 0) - (m?.refunded ?? 0));
  const payoutHoldUntil = payments.reduce((max, p) => (p.payoutHoldUntil && (!max || p.payoutHoldUntil > max) ? p.payoutHoldUntil : max), null);
  const ended = h.status === 'completed' || Boolean(h.endsAt && h.endsAt <= now);
  const rating = ratingAgg[0]?.count ? Math.round((ratingAgg[0].sum / ratingAgg[0].count) * 10) / 10 : null;

  res.status(200).json({
    success: true,
    data: {
      id: String(h._id),
      name: h.name,
      coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null,
      description: h.description ?? '',
      startsAt: h.startsAt ?? null,
      endsAt: h.endsAt ?? null,
      venue: h.location?.name ?? null,
      address: [h.location?.name, h.location?.addressNote, h.location?.city].filter(Boolean).join(', ') || null,
      city: h.location?.city ?? null,
      category: h.category?.id ? { id: h.category.id, label: h.category.label } : null,
      activity: h.activity?.label ?? null,
      visibility: h.visibility ?? 'public',
      price: priceOf(h),
      capacity: h.maxSpots ?? null,
      joined: h.joinedCount ?? 0,
      createdAt: h.createdAt,
      status: displayStatus(h, openReports, now),
      listing: listingOf(h),
      unlisted: h.moderation?.unlistedAt
        ? { at: h.moderation.unlistedAt, by: h.moderation.unlistedBy, reason: h.moderation.unlistReason ?? null }
        : null,
      payment,
      money: {
        currency: h.pricing?.currency ?? 'INR',
        collectedMinor: m?.collected ?? 0,
        refundedMinor: m?.refunded ?? 0,
        heldMinor: payment === 'held' || payment === 'on_hold' ? net : 0,
        // on_hold: a report keeps the payout back until every report is closed.
        heldForReportMinor: m?.reportHeldMinor ?? 0,
        payments: m?.payments ?? 0,
        payoutStatus: h.revenue?.payoutStatus ?? 'not_applicable',
        payoutReleaseAt: payment === 'on_hold' ? null : payment === 'held' ? payoutHoldUntil ?? h.endsAt ?? null : null,
      },
      attendees: participants.map((p) => {
        const prof = profiles.get(p.userId);
        const pay = refundedBy.get(p.userId);
        const paid = p.payment?.status === 'paid' || p.payment?.status === 'refunded';
        const refunded = p.payment?.status === 'refunded' || (pay && pay.refundedMinor > 0 && pay.refundedMinor >= pay.amountMinor);
        return {
          userId: p.userId,
          name: nameOf(prof),
          username: prof?.username ?? null,
          avatarUrl: prof?.avatarUrl ?? null,
          status: p.status,
          joinedAt: p.createdAt,
          paid: paid ? p.payment?.amount ?? 0 : 0,
          paymentStatus: p.payment?.status ?? 'not_required',
          checkedIn: started ? Boolean(p.checkedInAt) : null,
          checkedInAt: p.checkedInAt ?? null,
          refund: !paid ? null : refunded ? 'refunded' : payment === 'released' ? 'released' : 'held',
        };
      }),
      reports: reports.map((r) => ({
        id: String(r._id),
        reason: r.reason,
        note: r.note ?? null,
        status: r.status,
        reporter: { userId: r.reporterUserId, name: nameOf(profiles.get(r.reporterUserId)) },
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt ?? null,
        adminNote: r.adminNote ?? null,
      })),
      cancellation:
        h.status === 'cancelled'
          ? {
              at: h.cancellation?.cancelledAt ?? null,
              by: h.cancellation?.cancelledBy ?? null,
              byAdmin: Boolean(h.cancellation?.byAdmin),
              decision: h.cancellation?.adminDecision ?? null,
              note: h.cancellation?.adminNote ?? null,
              message: h.cancellation?.message ?? null,
              refunded: h.cancellation?.refundedCount ?? 0,
              refundedAmount: h.cancellation?.refundedAmount ?? 0,
              refundsFailed: h.cancellation?.refundsFailed ?? 0,
            }
          : null,
      host: {
        userId: h.hostUserId,
        name: nameOf(host),
        username: host?.username ?? null,
        avatarUrl: host?.avatarUrl ?? null,
        hosted,
        rating,
        payout: payout ? { method: payout.settlement?.method ?? 'bank', status: payout.status, active: payout.status === 'activated' } : null,
        hostingSuspension: restriction ? { since: restriction.since, until: restriction.until ?? null, reason: restriction.reason ?? null } : null,
        // Strikes, ID check and account status: GET /admin/users/{userId}.
        detailPath: `/admin/users/${h.hostUserId}`,
      },
      actions: {
        cancel: h.status === 'published' && !ended,
        unlist: h.status !== 'cancelled' && !h.moderation?.unlistedAt,
        relist: h.status !== 'cancelled' && Boolean(h.moderation?.unlistedAt),
        messageHost: true,
      },
    },
  });
});

const readText = (value, { field, min = 3, max = 500, required = true }) => {
  const text = String(value ?? '').trim();
  if (!text && !required) return null;
  if (text.length < min || text.length > max) {
    throw new ApiError(400, `${field} must be ${min}-${max} characters`, { [field]: `${min}-${max} characters` }, 'VALIDATION_FAILED');
  }
  return text;
};

export const auditHotspot = (req, res, hotspot, entry) => {
  res.locals.audited = true;
  return auditReq(req, {
    target: { type: 'hotspot', id: String(hotspot._id), label: hotspot.name },
    service: 'hotspot-service',
    ...entry,
  });
};

/** POST /admin/hotspots/:id/unlist { reason } — out of discovery, link still works. */
export const unlistHotspot = asyncHandler(async (req, res) => {
  const reason = readText(req.body?.reason, { field: 'reason', required: false });
  const hotspot = await loadHotspot(req.params.id);
  if (hotspot.status === 'cancelled') throw new ApiError(409, 'A cancelled hotspot is already off the app.', undefined, 'HOTSPOT_CANCELLED');
  if (hotspot.moderation?.unlistedAt) throw new ApiError(409, 'Already unlisted.', undefined, 'ALREADY_UNLISTED');
  await Hotspot.updateOne(
    { _id: hotspot._id },
    { $set: { 'moderation.unlistedAt': new Date(), 'moderation.unlistedBy': String(req.user.id), 'moderation.unlistReason': reason } }
  );
  await auditHotspot(req, res, hotspot, {
    action: 'hotspot.unlisted',
    summary: 'Unlisted hotspot',
    tone: 'warning',
    category: 'enforcement',
    reversible: true,
    reason,
  });
  res.status(200).json({ success: true, message: 'Hotspot unlisted. It no longer shows in discovery; its link and attendees are unchanged.', data: { listing: 'unlisted' } });
});

/** POST /admin/hotspots/:id/relist */
export const relistHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadHotspot(req.params.id);
  if (!hotspot.moderation?.unlistedAt) throw new ApiError(409, 'This hotspot is not unlisted.', undefined, 'NOT_UNLISTED');
  await Hotspot.updateOne(
    { _id: hotspot._id },
    { $set: { 'moderation.unlistedAt': null, 'moderation.unlistedBy': null, 'moderation.unlistReason': null } }
  );
  await auditHotspot(req, res, hotspot, { action: 'hotspot.relisted', summary: 'Relisted hotspot', tone: 'neutral', category: 'enforcement', reversible: true });
  res.status(200).json({ success: true, message: 'Hotspot relisted.', data: { listing: 'visible' } });
});

/**
 * The admin cancel, shared by Hotspot Detail (AD-4) and a report's
 * "Refund everyone and remove" (AD-5). Runs the host's cancel flow with an
 * admin actor (full refunds, holds and requests closed, attendees told,
 * group chat read-only; never counts toward the host's cancel limit), then
 * tells the host and writes the audit entry.
 *
 * decision admin | host_asked; strike defaults to decision === 'admin'.
 * Throws ALREADY_CANCELLED / HOTSPOT_ENDED.
 */
export const adminCancelHotspot = async (req, res, hotspot, { decision, strike = decision === 'admin', note = null, message = null, notifyAttendees = true, caseId }) => {
  if (hotspot.status === 'cancelled') throw new ApiError(409, 'This hotspot is already cancelled.', undefined, 'ALREADY_CANCELLED');
  if (hotspot.status !== 'published' || (hotspot.endsAt && hotspot.endsAt <= new Date())) {
    throw new ApiError(409, 'This hotspot has ended. Refunds after the event come with Payments (AD-6).', undefined, 'HOTSPOT_ENDED');
  }

  const { refunds, recipients } = await runCancellation(hotspot, {
    actorId: String(req.user.id),
    hostMessage: message,
    reason: null,
    notifyAttendees,
    admin: { decision, note },
  });

  // The host hears it from chum, not as one of the attendees.
  let strikes = null;
  let autoSuspended = null;
  const preview = `The chum team cancelled your hotspot "${hotspot.name}"${note ? `: ${note}` : '.'}`;
  if (strike) {
    const r = await addStrike(hotspot.hostUserId, {
      title: `Hotspot cancelled · ${hotspot.name}`.slice(0, 160),
      reason: note,
      byId: String(req.user.id),
      byRole: req.user.adminRole ?? null,
      meta: { hotspotId: String(hotspot._id), caseId: caseId ?? null },
      preview,
    });
    strikes = r.ok ? r.data?.strikes ?? null : null;
    autoSuspended = r.ok ? r.data?.autoSuspended ?? null : null;
  } else if (decision === 'admin') {
    notify({ userId: hotspot.hostUserId, type: 'account_warning', subject: { preview: preview.slice(0, 160) }, deepLink: '/settings/account' });
  } else {
    notify({
      userId: hotspot.hostUserId,
      type: 'hotspot_cancelled',
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
      deepLink: `/hotspots/${hotspot._id}`,
      meta: { message: 'Cancelled by the chum team, as you asked. Everyone who paid is being refunded.' },
    });
  }

  await auditHotspot(req, res, hotspot, {
    action: 'hotspot.cancelled',
    summary: refunds.amount ? `Cancelled hotspot, refunded ₹${refunds.amount}` : 'Cancelled hotspot',
    tone: 'danger',
    category: 'refunds',
    reversible: false,
    caseId,
    reason: note ?? (decision === 'admin' ? 'Admin decision' : 'Host asked to cancel'),
    amountMinor: Math.round((refunds.amount ?? 0) * 100),
    meta: { decision, strike, refunded: refunds.refunded, refundsFailed: refunds.failed, recipients, strikes },
  });

  return {
    status: decision === 'admin' ? 'removed' : 'cancelled',
    refunded: refunds.refunded,
    refundedAmount: refunds.amount,
    refundsFailed: refunds.failed,
    recipients,
    decision,
    hostStrikes: strikes,
    strikeSaved: strike ? strikes !== null : null,
    // Strike rule (user-service env.strikes): hosting paused automatically.
    hostAutoSuspended: autoSuspended,
  };
};

/**
 * POST /admin/hotspots/:id/cancel { decision: admin | host_asked, message?, note?, notify? }
 * decision admin = a strike for the host (they are told why); host_asked = none.
 */
export const cancelHotspotAdmin = asyncHandler(async (req, res) => {
  const decision = req.body?.decision;
  if (!['admin', 'host_asked'].includes(decision)) {
    throw new ApiError(400, 'decision must be admin or host_asked', { decision: 'admin | host_asked' }, 'VALIDATION_FAILED');
  }
  const message = readText(req.body?.message, { field: 'message', min: 2, max: 1000, required: false });
  const note = readText(req.body?.note, { field: 'note', required: false });
  const hotspot = await loadHotspot(req.params.id);
  const data = await adminCancelHotspot(req, res, hotspot, { decision, note, message, notifyAttendees: req.body?.notify !== false });
  res.status(200).json({
    success: true,
    message: data.refundsFailed
      ? `Hotspot cancelled. ${data.refundsFailed} refund(s) failed and will be retried automatically.`
      : data.refunded
        ? `Hotspot cancelled. ${data.refunded} refund(s) issued.`
        : 'Hotspot cancelled.',
    data,
  });
});

/** POST /admin/hotspots/:id/message-host { text } — lands in the host's support chat as Chum Support. */
export const messageHost = asyncHandler(async (req, res) => {
  const text = readText(req.body?.text, { field: 'text', min: 1, max: 2000 });
  const hotspot = await loadHotspot(req.params.id);
  const full = `About your hotspot "${hotspot.name}":\n\n${text}`;
  const r = await messageUserAsSupport({ userId: hotspot.hostUserId, adminId: String(req.user.id), text: full });
  if (!r.ok) {
    throw new ApiError(503, 'Could not reach chat right now. Try again.', { service: 'chat-service' }, 'DEPENDENCY_UNAVAILABLE');
  }
  await auditHotspot(req, res, hotspot, {
    action: 'hotspot.host_messaged',
    summary: 'Messaged host',
    tone: 'neutral',
    category: 'support',
    reversible: false,
    meta: { text: text.slice(0, 300), conversationId: r.data?.conversationId ?? null },
  });
  res.status(201).json({ success: true, message: 'Message sent to the host in their support chat.', data: r.data });
});
