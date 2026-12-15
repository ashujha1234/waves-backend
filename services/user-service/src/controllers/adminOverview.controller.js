import crypto from 'node:crypto';

import { auditReq } from '../middlewares/adminAudit.js';
import { roleCan } from '../middlewares/adminAccess.js';
import { AdminNotificationState, READ_KEEP } from '../models/adminNotificationState.model.js';
import { Card } from '../models/card.model.js';
import { InterestSuggestion } from '../models/interestSuggestion.model.js';
import { Profile } from '../models/profile.model.js';
import { SupportTicket } from '../models/support.model.js';
import {
  exportHotspotPayments,
  exportHotspotReports,
  getHotspotOverview,
  searchHotspotSide,
} from '../services/adminUsers.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';
import { businessStats } from './adminBusinesses.controller.js';
import { contentStats } from './adminContent.controller.js';
import { ticketStats } from './adminSupport.controller.js';
import { allVerificationRows, verificationStats } from './adminVerifications.controller.js';

/**
 * Admin console AD-15: Overview page, sidebar badges, the bell, global search
 * and "Export a report".
 *
 * Every console role may call these (permission 'any'); each block is only
 * filled for a role that may read that page, otherwise it is null. Same rule
 * as the pages themselves: verification / businesses need `verification`,
 * content and cards need `reports`, tickets need `support`, payout accounts
 * need `payouts`. Reports, hotspots, payments and activities are readable by
 * every console role.
 */

const H = 3_600_000;
const DAY = 24 * H;
const IST = 330 * 60_000;
const WEEKDAY = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const can = (req, permission) => roleCan(req.user?.adminRole, permission);
const nameOf = (p) => p?.fullName || p?.displayName || (p?.username ? `@${p.username}` : null);
const short = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const rupees = (minor) => Math.round(Number(minor ?? 0)) / 100;
const inr = (minor) => `₹${rupees(minor).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const ageText = (hours) => (hours < 1 ? 'just now' : hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`);

/** Runs an existing stats handler in-process and returns its `data` (or null on error). */
const capture = (handler, req) =>
  new Promise((resolve) => {
    const res = {
      locals: {},
      status() {
        return this;
      },
      json(body) {
        resolve(body?.data ?? null);
        return this;
      },
      setHeader() {},
    };
    Promise.resolve(handler({ ...req, query: {}, params: {}, body: {} }, res, () => resolve(null))).catch(() => resolve(null));
  });

const peopleOf = async (ids) => {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const rows = await Profile.find({ userId: { $in: list } }).select('userId fullName displayName username avatarKey').lean();
  return new Map(rows.map((p) => [p.userId, p]));
};

/** Everything the Overview, badges and bell need, read once per request. */
const collect = async (req) => {
  const [hot, ids, biz, content, tickets, pending] = await Promise.all([
    getHotspotOverview(),
    can(req, 'verification') ? capture(verificationStats, req) : null,
    can(req, 'verification') ? capture(businessStats, req) : null,
    can(req, 'reports') ? capture(contentStats, req) : null,
    can(req, 'support') ? capture(ticketStats, req) : null,
    InterestSuggestion.find({ status: 'pending' }).sort({ createdAt: -1 }).select('label requestedBy createdAt').lean(),
  ]);
  return { hot: hot.ok ? hot.data : null, ids, biz, content, tickets, pending };
};

// --- Overview --------------------------------------------------------------------

const reportRowJson = (r, people) => ({
  caseRef: r.caseRef,
  hotspot: r.hotspot,
  host: { userId: r.hostUserId, name: nameOf(people.get(r.hostUserId)) },
  reason: r.reason,
  severity: r.severity,
  status: r.status,
  createdAt: r.createdAt,
  ageHours: r.ageHours,
});

/** GET /admin/overview */
export const getOverview = asyncHandler(async (req, res) => {
  const { hot, ids } = await collect(req);
  const reports = hot?.reports ?? null;
  const people = await peopleOf(reports?.needingAction.map((r) => r.hostUserId) ?? []);
  res.status(200).json({
    success: true,
    data: {
      stats: {
        openReports: reports ? { count: reports.open, inReview: reports.inReview, newToday: reports.openedToday } : null,
        activeHotspots: hot ? { count: hot.hotspots.active, newThisWeek: hot.hotspots.newThisWeek } : null,
        pendingVerifications: ids ? { count: ids.waiting, overdue: ids.overdue, overdueAfterHours: ids.overdueAfterHours } : null,
        refundsToRelease: hot
          ? { amountMinor: hot.payments.refunding.amountMinor, payments: hot.payments.refunding.payments, transactions: hot.payments.refunding.transactions, currency: 'INR' }
          : null,
      },
      reportsNeedingAction: reports ? reports.needingAction.map((r) => reportRowJson(r, people)) : [],
      queueHealth: reports
        ? { open: reports.open, inReview: reports.inReview, resolvedLast7Days: reports.closedLast7Days, medianCloseHours: reports.medianCloseHours }
        : null,
      reportsPerDay: reports
        ? reports.perDay.map((d) => ({ ...d, day: WEEKDAY[new Date(`${d.date}T12:00:00Z`).getUTCDay()] }))
        : [],
      topReasons: reports ? { windowDays: reports.reasonsWindowDays, reasons: reports.topReasons } : null,
      available: { hotspotService: Boolean(hot) },
    },
  });
});

// --- Sidebar badges --------------------------------------------------------------

/** GET /admin/badges — sidebar counts; null = this role cannot open that page. */
export const getBadges = asyncHandler(async (req, res) => {
  const { hot, ids, biz, content, tickets, pending } = await collect(req);
  res.status(200).json({
    success: true,
    data: {
      reports: hot ? hot.reports.open : null,
      content: content ? content.open : null,
      support: tickets ? tickets.open : null,
      businesses: biz ? biz.waiting : null,
      activities: pending.length,
      verification: ids ? ids.waiting : null,
      payouts: hot && can(req, 'payouts') ? hot.payouts.needsFix : null,
    },
  });
});

// --- Bell ------------------------------------------------------------------------

const buildItems = async (req, data) => {
  const { hot, ids, biz, content, tickets, pending } = data;
  const out = [];
  const people = await peopleOf([
    ...(hot && can(req, 'payouts') ? hot.payouts.needsFixAccounts.map((a) => a.userId) : []),
    ...pending.slice(0, 2).map((p) => p.requestedBy?.[0]),
  ]);

  for (const r of hot?.reports.highSeverity.latest ?? []) {
    out.push({
      key: `report-${r.caseRef}-${r.status}`,
      kind: 'high_severity_report',
      tone: 'danger',
      title: `High-severity report · ${r.caseRef}`,
      meta: `${r.hotspot.name ?? 'Hotspot'} · ${ageText(r.ageHours)} ago`,
      to: `/reports/${r.caseRef}`,
      at: r.createdAt,
    });
  }
  // Up to 2 failed accounts one by one (as in the design); more = one summary line.
  if (hot && can(req, 'payouts') && hot.payouts.needsFix > 2) {
    const n = hot.payouts.needsFix;
    out.push({
      key: `kyc-${n}-${short(hot.payouts.needsFixAccounts.map((a) => a.id).join())}`,
      kind: 'payout_kyc_failed',
      tone: 'danger',
      title: `${n} payout accounts need a fix`,
      meta: 'Payout KYC failed',
      to: '/payouts?tab=needs_fix',
      at: hot.payouts.needsFixAccounts[0]?.since ?? null,
    });
  } else if (hot && can(req, 'payouts')) {
    for (const a of hot.payouts.needsFixAccounts) {
      out.push({
        key: `kyc-${a.id}-${new Date(a.since ?? 0).getTime()}`,
        kind: 'payout_kyc_failed',
        tone: 'danger',
        title: 'Payout KYC failed',
        meta: `${nameOf(people.get(a.userId)) ?? 'Host'} · ${String(a.reason ?? 'needs a fix').replace(/_/g, ' ').toLowerCase()}`,
        to: `/payouts/${a.id}`,
        at: a.since ?? null,
      });
    }
  }
  if (ids?.waiting) {
    out.push({
      key: `ids-${ids.waiting}-${ids.overdue}`,
      kind: 'ids_waiting',
      tone: 'warning',
      title: `${ids.waiting} ID${ids.waiting === 1 ? '' : 's'} waiting`,
      meta: ids.overdue ? `${ids.overdue} over ${ids.overdueAfterHours ?? 24} hours` : `All under ${ids.overdueAfterHours ?? 24} hours`,
      to: '/verification',
      at: null,
    });
  }
  if (biz?.waiting) {
    out.push({
      key: `biz-${biz.waiting}`,
      kind: 'businesses_waiting',
      tone: 'warning',
      title: `${biz.waiting} business${biz.waiting === 1 ? '' : 'es'} waiting`,
      meta: 'Business verification',
      to: '/businesses',
      at: null,
    });
  }
  if (pending.length) {
    out.push({
      key: `act-${short(pending.map((p) => String(p._id)).sort().join())}`,
      kind: 'activities_requested',
      tone: 'brand',
      title: pending.length === 1 ? 'New activity requested' : `${pending.length} activities requested`,
      meta: pending
        .slice(0, 2)
        .map((p) => {
          const who = nameOf(people.get(p.requestedBy?.[0]));
          return `${p.label}${who ? ` by ${who.split(' ')[0]}` : ''}`;
        })
        .join(', '),
      to: '/activities',
      at: pending[0].createdAt,
    });
  }
  if (hot?.payments.refunding.transactions) {
    const r = hot.payments.refunding;
    out.push({
      key: `refunds-${short(`${r.refs.sort().join()}|${r.amountMinor}`)}`,
      kind: 'refunds_on_way',
      tone: 'success',
      title: 'Refunds on their way',
      meta: `${r.transactions} transaction${r.transactions === 1 ? '' : 's'} · ${inr(r.amountMinor)}`,
      to: '/payments',
      at: null,
    });
  }
  if (tickets?.overdue) {
    out.push({
      key: `tickets-overdue-${tickets.overdue}`,
      kind: 'tickets_overdue',
      tone: 'warning',
      title: `${tickets.overdue} support ticket${tickets.overdue === 1 ? '' : 's'} without a reply`,
      meta: 'Open over 4 hours',
      to: '/support',
      at: null,
    });
  }
  if (content?.highSeverityOpen) {
    out.push({
      key: `content-high-${content.highSeverityOpen}`,
      kind: 'content_high_severity',
      tone: 'danger',
      title: `${content.highSeverityOpen} high-severity content report${content.highSeverityOpen === 1 ? '' : 's'}`,
      meta: 'Posts, comments, chats and cards',
      to: '/content',
      at: null,
    });
  }
  return out;
};

const readKeys = async (adminId) => {
  const s = await AdminNotificationState.findOne({ adminId: String(adminId) }).select('read').lean();
  return new Set((s?.read ?? []).map((r) => r.key));
};

const markRead = async (adminId, keys) => {
  if (!keys.length) return;
  const at = new Date();
  await AdminNotificationState.updateOne(
    { adminId: String(adminId) },
    { $push: { read: { $each: keys.map((key) => ({ key, at })), $slice: -READ_KEEP } } },
    { upsert: true }
  );
};

const bell = async (req) => {
  const items = await buildItems(req, await collect(req));
  const read = await readKeys(req.user.id);
  const withRead = items.map((i) => ({ ...i, read: read.has(i.key) }));
  return { items: withRead, unread: withRead.filter((i) => !i.read).length };
};

/** GET /admin/notifications */
export const listAdminNotifications = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await bell(req) });
});

/** POST /admin/notifications/read { keys: [...] } */
export const markAdminNotificationsRead = asyncHandler(async (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys : null;
  if (!keys || !keys.length || keys.length > 50 || keys.some((k) => typeof k !== 'string' || !k || k.length > 200)) {
    throw new ApiError(400, 'keys must be 1-50 notification keys', { keys: '1-50 strings' }, 'VALIDATION_FAILED');
  }
  const read = await readKeys(req.user.id);
  await markRead(req.user.id, [...new Set(keys)].filter((k) => !read.has(k)));
  res.locals.audited = true; // a read mark is not a change worth an audit entry
  res.status(200).json({ success: true, data: await bell(req) });
});

/** POST /admin/notifications/read-all — marks what the bell shows now. */
export const markAllAdminNotificationsRead = asyncHandler(async (req, res) => {
  const now = await bell(req);
  await markRead(req.user.id, now.items.filter((i) => !i.read).map((i) => i.key));
  res.locals.audited = true;
  res.status(200).json({ success: true, data: { items: now.items.map((i) => ({ ...i, read: true })), unread: 0 } });
});

// --- Global search ---------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** GET /admin/search?q= — users, hotspots, cards, and exact refs (R-, T-, SP-). */
export const globalSearch = asyncHandler(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 2 || q.length > 100) throw new ApiError(400, 'q must be 2-100 characters', { q: '2-100 characters' }, 'VALIDATION_FAILED');
  const re = { $regex: escapeRe(q.replace(/^@/, '')), $options: 'i' };
  const isUserId = /^[a-f\d]{24}$/i.test(q);

  const [users, hotSide, cards, ticket] = await Promise.all([
    Profile.find({ $or: [{ fullName: re }, { displayName: re }, { username: re }, ...(isUserId ? [{ userId: q.toLowerCase() }] : [])] })
      .limit(5)
      .select('userId fullName displayName username avatarKey')
      .lean(),
    searchHotspotSide(q),
    can(req, 'reports')
      ? Card.find({ status: 'published', $or: [{ name: re }, { title: re }, { slug: q.toLowerCase() }] })
          .sort({ updatedAt: -1 })
          .limit(5)
          .select('slug name title kind userId')
          .lean()
      : null,
    can(req, 'support') && /^SP-\d+$/i.test(q) ? SupportTicket.findOne({ ref: q.toUpperCase() }).select('ref kind status userId').lean() : null,
  ]);
  const hot = hotSide.ok ? hotSide.data : null;
  const people = await peopleOf([...(hot?.hotspots ?? []).map((h) => h.hostUserId), ...(cards ?? []).map((c) => c.userId), ticket?.userId]);

  const matches = [];
  if (hot?.report) matches.push({ kind: 'report', ref: hot.report.caseRef, label: `${hot.report.caseRef} · ${hot.report.hotspotName ?? 'Hotspot'}`, meta: `${hot.report.reason} · ${hot.report.status}`, to: `/reports/${hot.report.caseRef}` });
  if (hot?.transaction) matches.push({ kind: 'transaction', ref: hot.transaction.txn, label: `${hot.transaction.txn} · ${hot.transaction.hotspotName}`, meta: 'Payment', to: `/payments/${hot.transaction.txn}` });
  if (ticket) matches.push({ kind: 'ticket', ref: ticket.ref, label: `${ticket.ref} · ${nameOf(people.get(ticket.userId)) ?? 'User'}`, meta: `${ticket.kind} · ${ticket.status}`, to: `/support/${ticket.ref}` });

  res.status(200).json({
    success: true,
    data: {
      q,
      matches,
      users: users.map((p) => ({ userId: p.userId, name: nameOf(p), username: p.username ?? null, avatarUrl: buildPublicUrl(p.avatarKey), to: `/users/${p.userId}` })),
      hotspots: (hot?.hotspots ?? []).map((h) => ({ ...h, host: { userId: h.hostUserId, name: nameOf(people.get(h.hostUserId)) }, hostUserId: undefined, to: `/hotspots/${h.id}` })),
      // null = this role cannot open the Cards page.
      cards: cards ? cards.map((c) => ({ slug: c.slug, name: c.name ?? null, title: c.title, kind: c.kind, owner: { userId: c.userId, name: nameOf(people.get(c.userId)) }, to: `/cards/${c.slug}` })) : null,
      available: { hotspotService: Boolean(hot) },
    },
  });
});

// --- Export ----------------------------------------------------------------------

const AREAS = {
  reports: { label: 'Reports & decisions', permission: 'reports' },
  payments: { label: 'Payments & refunds', permission: 'payments' },
  users: { label: 'Users & verification', permission: 'verification' },
};
const RANGES = ['7', '30', 'last-month', 'all'];

/** India calendar: the month before this one, as UTC instants. */
const lastMonth = (now = Date.now()) => {
  const ist = new Date(now + IST);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const from = new Date(Date.UTC(y, m - 1, 1) - IST);
  const to = new Date(Date.UTC(y, m, 1) - IST - 1);
  const label = new Date(Date.UTC(y, m - 1, 1));
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mon = MONTHS[label.getUTCMonth()];
  return { from, to, label: `1 ${mon} – ${lastDay} ${mon} ${label.getUTCFullYear()}` };
};

const rangeOf = (range) => {
  if (range === 'all') return { from: null, to: null, label: 'All time' };
  if (range === 'last-month') return lastMonth();
  return { from: new Date(Date.now() - Number(range) * DAY), to: null, label: `Last ${range} days` };
};

const inRange = (at, { from, to }) => {
  if (!from && !to) return true;
  const t = at ? new Date(at).getTime() : NaN;
  return !Number.isNaN(t) && (!from || t >= from.getTime()) && (!to || t <= to.getTime());
};

// A cell that starts with = + - @ is a formula in Excel / Sheets: quote it.
const cell = (v) => {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCsv = (header, rows) => `﻿${[header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;

const buildExport = async (area, range) => {
  if (area === 'reports') {
    const r = await exportHotspotReports({ from: range.from?.toISOString(), to: range.to?.toISOString() });
    if (!r.ok) throw new ApiError(503, 'Reports are not available right now. Try again.', undefined, 'SERVICE_UNAVAILABLE');
    const people = await peopleOf(r.data.rows.map((x) => x.hostUserId));
    return {
      truncated: r.data.truncated,
      header: ['Report', 'Hotspot', 'Host', 'Host user id', 'Reason', 'Severity', 'Status', 'Outcome', 'Filed at', 'Closed at'],
      rows: r.data.rows.map((x) => [x.caseRef, x.hotspot, nameOf(people.get(x.hostUserId)), x.hostUserId, x.reason, x.severity, x.status, x.outcome, x.filedAt, x.closedAt]),
    };
  }
  if (area === 'payments') {
    const r = await exportHotspotPayments({ from: range.from?.toISOString(), to: range.to?.toISOString() });
    if (!r.ok) throw new ApiError(503, 'Payments are not available right now. Try again.', undefined, 'SERVICE_UNAVAILABLE');
    const people = await peopleOf(r.data.rows.map((x) => x.hostUserId));
    return {
      truncated: r.data.truncated,
      header: ['Transaction', 'Hotspot', 'Host', 'Host user id', 'Amount (INR)', 'Attendees', 'Status', 'Reason', 'Refunded (INR)', 'Released (INR)', 'First payment at'],
      rows: r.data.rows.map((x) => [x.txn, x.hotspot, nameOf(people.get(x.hostUserId)), x.hostUserId, rupees(x.amountMinor), x.attendees, x.status, x.reason, rupees(x.refundedMinor), rupees(x.releasedMinor), x.firstPaidAt]),
    };
  }
  const rows = (await allVerificationRows()).filter((v) => inRange(v.submittedAt, range)).sort((a, b) => new Date(b.submittedAt) - new Date(a.submittedAt));
  return {
    truncated: false,
    header: ['Verification', 'Name', 'Handle', 'User id', 'Document', 'Country', 'Selfie match', 'Status', 'Submitted at', 'Reviewed at', 'Flags'],
    rows: rows.map((v) => [
      v.ref,
      v.user.name,
      v.user.username ? `@${v.user.username}` : null,
      v.user.userId,
      v.document.label,
      v.document.country,
      'N/A',
      v.retakeRequested ? 'waiting_for_user' : v.status,
      v.submittedAt,
      v.reviewedAt,
      v.flags.map((f) => f.label).join('; '),
    ]),
  };
};

/**
 * POST /admin/export { area: reports|payments|users, range: 7|30|last-month|all, format: csv|json }
 * Returns the file. Every export is written to the audit log.
 */
export const exportData = asyncHandler(async (req, res) => {
  const area = String(req.body?.area ?? '');
  const rangeKey = String(req.body?.range ?? 'last-month');
  const format = String(req.body?.format ?? 'csv');
  if (!AREAS[area]) throw new ApiError(400, 'area must be reports, payments or users', { area: 'reports | payments | users' }, 'VALIDATION_FAILED');
  if (!RANGES.includes(rangeKey)) throw new ApiError(400, 'range must be 7, 30, last-month or all', { range: RANGES.join(' | ') }, 'VALIDATION_FAILED');
  if (!['csv', 'json'].includes(format)) throw new ApiError(400, 'format must be csv or json', { format: 'csv | json' }, 'VALIDATION_FAILED');
  if (!can(req, AREAS[area].permission)) {
    throw new ApiError(403, `Your role cannot export ${AREAS[area].label}.`, { permission: AREAS[area].permission }, 'ADMIN_PERMISSION_DENIED');
  }

  const range = rangeOf(rangeKey);
  const { header, rows, truncated } = await buildExport(area, range);
  const name = `chum-${area}-${rangeKey}-${new Date(Date.now() + IST).toISOString().slice(0, 10)}`;
  const label = `${AREAS[area].label} · ${range.label} · ${rows.length} row${rows.length === 1 ? '' : 's'}`;

  res.locals.audited = true;
  await auditReq(req, {
    action: 'data.exported',
    summary: `Exported data: ${label}`,
    tone: 'neutral',
    category: 'export',
    reversible: false,
    target: { type: 'export', id: area, label },
    meta: { area, range: rangeKey, format, rows: rows.length, truncated },
    service: 'user-service',
  });

  res.setHeader('X-Export-Rows', String(rows.length));
  res.setHeader('X-Export-Truncated', String(Boolean(truncated)));
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows, X-Export-Truncated');
  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.json"`);
    return res.status(200).send(JSON.stringify(rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] instanceof Date ? r[i].toISOString() : (r[i] ?? null)]))), null, 2));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
  return res.status(200).send(toCsv(header, rows));
});

export const _test = { toCsv, lastMonth, cell };
