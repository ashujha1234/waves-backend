import mongoose from 'mongoose';

import { auditReq } from '../middlewares/adminAudit.js';
import { Hotspot } from '../models/hotspot.model.js';
import {
  ACTIVE_REPORT_STATUSES,
  HOTSPOT_REPORT_REASONS,
  HotspotReport,
  REPORT_SEVERITIES,
} from '../models/hotspotReport.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { addStrike, getAdminNames, getStrikes, messageUserAsSupport } from '../services/adminInternal.client.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { ensureCaseFields } from '../utils/reportCase.js';
import { evidenceLinks } from '../utils/reportEvidence.js';
import { buildPublicUrl } from '../utils/storage.js';
import { adminCancelHotspot, auditHotspot, moneyFor, paymentStateOf } from './adminHotspots.controller.js';
import { refundHotspotPayments } from './adminPayments.controller.js';

/**
 * Admin console Reports (AD-5): hotspot reports as cases.
 *
 * Console status: open | in_review | resolved (stored actioned, or the older
 * reviewed) | dismissed. A case is one report; other active reports on the
 * same hotspot are shown as linked, and "Refund everyone and remove"
 * resolves all of them (the hotspot is gone for all of them).
 *
 * Decisions: refund_remove, warn_keep, request_evidence, dismiss, reopen.
 * Payout hold: any open/in-review report holds the host's payout until every
 * report on the hotspot is closed (utils/reportHold.js, decided 5 Dec 2026).
 */

const DAY = 86_400_000;
const TABS = { open: ['open'], in_review: ['in_review'], resolved: ['actioned', 'reviewed'], dismissed: ['dismissed'] };
const consoleStatus = (s) => (s === 'actioned' || s === 'reviewed' ? 'resolved' : s);
const reasonLabel = (key) => HOTSPOT_REPORT_REASONS.find((r) => r.key === key)?.label ?? key;
const nameOf = (p) => p?.displayName || p?.fullName || (p?.username ? `@${p.username}` : null);
const isActive = (r) => ACTIVE_REPORT_STATUSES.includes(r.status);
const REPLY_WITHIN = { '12h': 12, '24h': 24, '48h': 48, '3d': 72 };

const readText = (value, { field, min = 3, max = 500, required = true }) => {
  const text = String(value ?? '').trim();
  if (!text && !required) return null;
  if (text.length < min || text.length > max) {
    throw new ApiError(400, `${field} must be ${min}-${max} characters`, { [field]: `${min}-${max} characters` }, 'VALIDATION_FAILED');
  }
  return text;
};

/** :id is the case ref ("R-4401") or the report id. */
const loadCase = async (id) => {
  const filter = /^R-\d+$/i.test(id) ? { caseRef: id.toUpperCase() } : mongoose.isValidObjectId(id) ? { _id: id } : null;
  const report = filter ? await HotspotReport.findOne(filter) : null;
  if (!report) throw new ApiError(404, 'Report not found', undefined, 'REPORT_NOT_FOUND');
  if (!report.caseRef || !report.severity || !report.activity?.length) {
    await ensureCaseFields(report.toObject());
    return HotspotReport.findById(report._id);
  }
  return report;
};

const audit = (req, res, report, hotspotName, entry) => {
  res.locals.audited = true;
  return auditReq(req, {
    target: { type: 'hotspot_report', id: String(report._id), label: `${report.caseRef} · ${hotspotName ?? 'hotspot'}` },
    caseId: report.caseRef,
    category: 'moderation',
    service: 'hotspot-service',
    ...entry,
  });
};

const step = (kind, title, by, meta = null) => ({ kind, title, meta, by: by ? String(by) : null, at: new Date() });

// --- list ------------------------------------------------------------------------

const listFilter = (q, me) => {
  const filter = {};
  const range = String(q.range ?? '30');
  if (range !== 'all') {
    const days = Number(range);
    if (![7, 30, 90].includes(days)) throw new ApiError(400, 'range must be 7, 30, 90 or all', undefined, 'VALIDATION_FAILED');
    filter.createdAt = { $gte: new Date(Date.now() - days * DAY) };
  }
  if (q.severity && q.severity !== 'all') {
    if (!REPORT_SEVERITIES.includes(q.severity)) throw new ApiError(400, 'severity must be high, medium or low', undefined, 'VALIDATION_FAILED');
    filter.severity = q.severity;
  }
  if (q.hotspotId) {
    if (!mongoose.isValidObjectId(q.hotspotId)) throw new ApiError(400, 'hotspotId is not valid', undefined, 'VALIDATION_FAILED');
    filter.hotspot = new mongoose.Types.ObjectId(String(q.hotspotId));
  }
  if (q.assignee === 'me') filter.assignee = String(me);
  else if (q.assignee === 'unassigned') filter.assignee = null;
  return filter;
};

/** GET /admin/hotspot-reports/cases?status&severity&range&hotspotId&assignee&page&limit */
export const listCases = asyncHandler(async (req, res) => {
  const status = req.query.status ?? 'open';
  if (!TABS[status]) throw new ApiError(400, 'status must be open, in_review, resolved or dismissed', undefined, 'VALIDATION_FAILED');
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const base = listFilter(req.query, req.user.id);
  const filter = { ...base, status: { $in: TABS[status] } };

  const [rows, total, ...counts] = await Promise.all([
    HotspotReport.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    HotspotReport.countDocuments(filter),
    ...Object.values(TABS).map((s) => HotspotReport.countDocuments({ ...base, status: { $in: s } })),
  ]);
  const filled = await Promise.all(rows.map((r) => (r.caseRef && r.severity ? r : ensureCaseFields(r))));
  const hotspotIds = [...new Set(filled.map((r) => String(r.hotspot)))].map((id) => new mongoose.Types.ObjectId(id));
  const [hotspots, money, linked, profiles, admins] = await Promise.all([
    Hotspot.find({ _id: { $in: hotspotIds } }).select('name coverKey status revenue hostUserId').lean(),
    moneyFor(hotspotIds),
    HotspotReport.aggregate([
      { $match: { hotspot: { $in: hotspotIds }, status: { $in: ACTIVE_REPORT_STATUSES } } },
      { $group: { _id: '$hotspot', n: { $sum: 1 } } },
    ]),
    getProfiles(req.accessToken, filled.flatMap((r) => [r.hostUserId, r.reporterUserId])),
    getAdminNames(filled.map((r) => r.assignee)),
  ]);
  const hotspotBy = new Map(hotspots.map((h) => [String(h._id), h]));
  const activeBy = new Map(linked.map((l) => [String(l._id), l.n]));
  const now = Date.now();

  res.status(200).json({
    success: true,
    data: filled.map((r) => {
      const h = hotspotBy.get(String(r.hotspot));
      const host = profiles.get(r.hostUserId);
      const reporter = profiles.get(r.reporterUserId);
      const active = activeBy.get(String(r.hotspot)) ?? 0;
      return {
        id: String(r._id),
        caseRef: r.caseRef,
        hotspot: h ? { id: String(h._id), name: h.name, coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null } : { id: String(r.hotspot), name: null, coverUrl: null },
        host: { userId: r.hostUserId, name: nameOf(host) },
        reason: { key: r.reason, label: reasonLabel(r.reason) },
        reporter: { userId: r.reporterUserId, name: nameOf(reporter) },
        severity: r.severity,
        status: consoleStatus(r.status),
        outcome: r.outcome ?? null,
        createdAt: r.createdAt,
        ageHours: Math.max(0, Math.round((now - new Date(r.createdAt).getTime()) / 3_600_000)),
        payment: h ? paymentStateOf(h, money.get(String(h._id))) : 'none',
        assignee: r.assignee ? { id: r.assignee, name: admins.get(r.assignee)?.name ?? null, isMe: r.assignee === String(req.user.id) } : null,
        linkedActive: Math.max(0, active - (isActive(r) ? 1 : 0)),
      };
    }),
    meta: {
      page,
      limit,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
      status,
      counts: Object.fromEntries(Object.keys(TABS).map((k, i) => [k, counts[i]])),
    },
  });
});

/** GET /admin/hotspot-reports/cases/stats — header numbers. */
export const caseStats = asyncHandler(async (req, res) => {
  const active = await HotspotReport.find({ status: { $in: ACTIVE_REPORT_STATUSES } }).select('hotspot severity assignee').lean();
  const hotspotIds = [...new Set(active.map((r) => String(r.hotspot)))].map((id) => new mongoose.Types.ObjectId(id));
  const [hotspots, money] = await Promise.all([Hotspot.find({ _id: { $in: hotspotIds } }).select('status revenue').lean(), moneyFor(hotspotIds)]);
  const held = new Set(hotspots.filter((h) => ['held', 'on_hold'].includes(paymentStateOf(h, money.get(String(h._id))))).map((h) => String(h._id)));
  res.status(200).json({
    success: true,
    data: {
      activeCases: active.length,
      highSeverity: active.filter((r) => r.severity === 'high').length,
      unassigned: active.filter((r) => !r.assignee).length,
      assignedToMe: active.filter((r) => r.assignee === String(req.user.id)).length,
      // Active cases whose hotspot still has attendee money with chum (escrow).
      // Includes on_hold: the payout held because of the report itself.
      withMoneyHeld: active.filter((r) => held.has(String(r.hotspot))).length,
      reportedHotspots: hotspotIds.length,
    },
  });
});

// --- detail ----------------------------------------------------------------------

const allowedActions = (r, hotspotCancellable) => {
  const active = isActive(r);
  return {
    assign: active,
    refundRemove: active && hotspotCancellable,
    warnKeep: active,
    requestEvidence: active,
    dismiss: active,
    reopen: !active,
    addNote: true,
  };
};

/** GET /admin/hotspot-reports/cases/:id */
export const getCase = asyncHandler(async (req, res) => {
  const report = (await loadCase(req.params.id)).toObject();
  const now = new Date();
  const [hotspot, money, linked, here, joinedCount, strikes] = await Promise.all([
    Hotspot.findById(report.hotspot).lean(),
    moneyFor([report.hotspot]),
    HotspotReport.find({ hotspot: report.hotspot, _id: { $ne: report._id } }).sort({ createdAt: -1 }).limit(50).lean(),
    Participant.findOne({ hotspot: report.hotspot, userId: report.reporterUserId }).lean(),
    Participant.countDocuments({ userId: report.reporterUserId, status: { $in: ['going', 'reserved'] } }),
    getStrikes(report.hostUserId),
  ]);
  const people = [report.hostUserId, report.reporterUserId, ...linked.map((l) => l.reporterUserId)];
  const [profiles, admins] = await Promise.all([
    getProfiles(req.accessToken, people),
    getAdminNames([report.assignee, report.decision?.by, ...(report.activity ?? []).map((a) => a.by)]),
  ]);
  const m = hotspot ? money.get(String(hotspot._id)) : null;
  const ended = hotspot && (hotspot.status === 'completed' || (hotspot.endsAt && hotspot.endsAt <= now));
  const cancellable = Boolean(hotspot && hotspot.status === 'published' && !ended);
  const host = profiles.get(report.hostUserId);
  const reporter = profiles.get(report.reporterUserId);
  const linkedActive = linked.filter(isActive);
  const who = (id) => (id ? admins.get(String(id))?.name ?? nameOf(profiles.get(String(id))) ?? null : null);

  const activity = [...(report.activity ?? [])].map((a) => ({ kind: a.kind, title: a.title, meta: a.meta ?? null, by: a.by ?? null, byName: who(a.by), at: a.at }));
  if (isActive(report) && linkedActive.length) {
    activity.push({
      kind: 'linked',
      title: `${linkedActive.length} more report${linkedActive.length > 1 ? 's' : ''} on the same hotspot`,
      meta: 'auto-linked',
      by: null,
      byName: null,
      at: linkedActive[linkedActive.length - 1].createdAt,
    });
  }
  activity.sort((a, b) => new Date(a.at) - new Date(b.at));

  res.status(200).json({
    success: true,
    data: {
      id: String(report._id),
      caseRef: report.caseRef,
      reason: { key: report.reason, label: reasonLabel(report.reason) },
      description: report.note ?? null,
      severity: report.severity,
      status: consoleStatus(report.status),
      outcome: report.outcome ?? null,
      createdAt: report.createdAt,
      assignee: report.assignee ? { id: report.assignee, name: who(report.assignee), isMe: report.assignee === String(req.user.id) } : null,
      reporter: {
        userId: report.reporterUserId,
        name: nameOf(reporter),
        username: reporter?.username ?? null,
        avatarUrl: reporter?.avatarUrl ?? null,
        // "Attended · paid ₹200 · 3 hotspots joined"
        onThisHotspot: here ? here.status : null,
        attended: here ? (here.checkedInAt ? true : hotspot?.startsAt && hotspot.startsAt <= now ? false : null) : null,
        paid: here && ['paid', 'refunded'].includes(here.payment?.status) ? here.payment.amount ?? 0 : 0,
        hotspotsJoined: joinedCount,
      },
      hotspot: hotspot
        ? {
            id: String(hotspot._id),
            name: hotspot.name,
            coverUrl: hotspot.coverKey ? buildPublicUrl(hotspot.coverKey) : null,
            startsAt: hotspot.startsAt ?? null,
            endsAt: hotspot.endsAt ?? null,
            venue: [hotspot.location?.name, hotspot.location?.city].filter(Boolean).join(', ') || null,
            price: hotspot.pricing?.mode === 'paid' ? hotspot.pricing?.splitPerPerson ?? 0 : 0,
            joined: hotspot.joinedCount ?? 0,
            capacity: hotspot.maxSpots ?? null,
            status: hotspot.status,
            ended: Boolean(ended),
            unlisted: Boolean(hotspot.moderation?.unlistedAt),
          }
        : null,
      host: {
        userId: report.hostUserId,
        name: nameOf(host),
        username: host?.username ?? null,
        avatarUrl: host?.avatarUrl ?? null,
        strikes: strikes.ok ? strikes.data?.strikes ?? 0 : null,
        hostingSuspended: strikes.ok ? Boolean(strikes.data?.hostingSuspended) : null,
      },
      money: {
        collectedMinor: m?.collected ?? 0,
        refundedMinor: m?.refunded ?? 0,
        payment: hotspot ? paymentStateOf(hotspot, m) : 'none',
        // Payout held because of reports: released when every report on the
        // hotspot is closed (at the normal time, or at once if that has passed).
        onHoldMinor: m?.reportHeldMinor ?? 0,
        onHoldPayments: m?.reportHeld ?? 0,
      },
      // Reporter's screenshots; url is a signed link valid for an hour.
      evidence: evidenceLinks(report),
      evidenceRequest: report.evidenceRequest?.requestedAt ? report.evidenceRequest : null,
      decision: report.decision?.kind ? { ...report.decision, byName: who(report.decision.by) } : null,
      linked: linked.map((l) => ({
        id: String(l._id),
        caseRef: l.caseRef ?? null,
        reason: { key: l.reason, label: reasonLabel(l.reason) },
        reporter: { userId: l.reporterUserId, name: nameOf(profiles.get(l.reporterUserId)) },
        status: consoleStatus(l.status),
        createdAt: l.createdAt,
      })),
      activity,
      // AD-6: after the hotspot ends, refund_remove refunds what is still held and unlists it.
      actions: allowedActions(report, cancellable || Boolean(ended && hotspot?.status !== 'cancelled' && (m?.collected ?? 0) > (m?.refunded ?? 0))),
    },
  });
});

// --- changes ---------------------------------------------------------------------

/** POST /admin/hotspot-reports/cases/assign { ids: [caseRef | id] } — to me; open becomes in review. */
export const assignCases = asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
  if (!ids.length || ids.length > 50) throw new ApiError(400, 'ids: 1 to 50 cases', undefined, 'VALIDATION_FAILED');
  const me = String(req.user.id);
  const done = [];
  const skipped = [];
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const report = await loadCase(id).catch(() => null);
    if (!report || !isActive(report)) {
      skipped.push({ id, why: report ? 'closed' : 'not_found' });
      continue;
    }
    if (report.assignee === me && report.status === 'in_review') {
      skipped.push({ id, why: 'already_yours' });
      continue;
    }
    const previous = report.assignee;
    report.assignee = me;
    report.assignedAt = new Date();
    if (report.status === 'open') report.status = 'in_review';
    report.activity.push(step('assigned', 'Assigned', me, previous && previous !== me ? 'taken over from another moderator' : 'moved to review'));
    // eslint-disable-next-line no-await-in-loop
    await report.save();
    done.push(report.caseRef);
    auditReq(req, {
      action: 'report.assigned',
      summary: 'Assigned case to self',
      tone: 'neutral',
      category: 'moderation',
      reversible: true,
      caseId: report.caseRef,
      target: { type: 'hotspot_report', id: String(report._id), label: report.caseRef },
      service: 'hotspot-service',
    });
  }
  res.locals.audited = true;
  res.status(200).json({ success: true, message: `${done.length} case(s) assigned to you.`, data: { assigned: done, skipped } });
});

/** PATCH /admin/hotspot-reports/cases/:id { severity } */
export const updateCase = asyncHandler(async (req, res) => {
  const severity = req.body?.severity;
  if (!REPORT_SEVERITIES.includes(severity)) throw new ApiError(400, 'severity must be high, medium or low', undefined, 'VALIDATION_FAILED');
  const report = await loadCase(req.params.id);
  if (report.severity === severity) return res.status(200).json({ success: true, data: { severity } });
  const from = report.severity;
  report.severity = severity;
  report.activity.push(step('severity', `Severity ${from ?? '-'} → ${severity}`, req.user.id));
  await report.save();
  await audit(req, res, report, null, { action: 'report.severity_changed', summary: `Severity ${from ?? '-'} → ${severity}`, tone: 'neutral', reversible: true, changes: [{ field: 'severity', from, to: severity }] });
  res.status(200).json({ success: true, data: { severity } });
});

/** POST /admin/hotspot-reports/cases/:id/notes { text } — internal, moderators only. */
export const addCaseNote = asyncHandler(async (req, res) => {
  const text = readText(req.body?.text, { field: 'text', min: 1, max: 1000 });
  const report = await loadCase(req.params.id);
  report.activity.push(step('note', `Note: ${text}`, req.user.id, 'internal'));
  await report.save();
  res.locals.audited = true; // notes are case-internal, not an admin change
  res.status(201).json({ success: true, data: { activity: report.activity.at(-1) } });
});

const close = (report, { status, outcome, kind, reason, by, strike = null, title, meta }) => {
  report.status = status;
  report.outcome = outcome;
  report.reviewedBy = String(by);
  report.reviewedAt = new Date();
  report.decision = { kind, reason, by: String(by), at: new Date(), strike };
  report.activity.push(step('decision', title, by, meta));
};

/**
 * POST /admin/hotspot-reports/cases/:id/decision
 *   { decision: refund_remove, reason, strike = true, message? }
 *   { decision: warn_keep, reason, title? }
 *   { decision: request_evidence, message, replyWithin: 12h | 24h | 48h | 3d }
 *   { decision: dismiss, reason, reporterNote? }
 *   { decision: reopen }
 */
/**
 * AD-6: "Refund everyone and remove" on a hotspot that has already ended.
 * Refunds every payment still held (released ones cannot be pulled back),
 * unlists the hotspot, and gives the host the strike, like the cancel path.
 */
const refundRemoveEnded = async (req, res, hotspot, { strike, note, caseId }) => {
  // Nothing left to give back (free hotspot, or all refunded / released): this
  // decision would only be a strike + unlist. Use warn & keep, or unlist.
  const held = await Payment.countDocuments({ hotspot: hotspot._id, status: 'captured', capturedAt: { $ne: null } });
  if (!held) {
    throw new ApiError(409, 'This hotspot has ended and there is no money left to refund. Use "Warn & keep" or unlist it.', undefined, 'NOTHING_TO_REFUND');
  }
  const refunds = await refundHotspotPayments(hotspot, { actorId: String(req.user.id) });
  if (!hotspot.moderation?.unlistedAt) {
    await Hotspot.updateOne({ _id: hotspot._id }, { $set: { 'moderation.unlistedAt': new Date(), 'moderation.unlistedBy': String(req.user.id), 'moderation.unlistReason': note } });
  }
  let strikes = null;
  let autoSuspended = null;
  if (strike) {
    const r = await addStrike(hotspot.hostUserId, {
      title: `Refunded and removed · ${hotspot.name}`.slice(0, 160),
      reason: note,
      byId: String(req.user.id),
      byRole: req.user.adminRole ?? null,
      meta: { hotspotId: String(hotspot._id), caseId: caseId ?? null },
      preview: `The chum team refunded the attendees of "${hotspot.name}"${note ? `: ${note}` : '.'}`,
    });
    strikes = r.ok ? r.data?.strikes ?? null : null;
    autoSuspended = r.ok ? r.data?.autoSuspended ?? null : null;
  }
  const notReturned = refunds.skipped.filter((s) => s.why === 'payout_released').length;
  await auditHotspot(req, res, hotspot, {
    action: 'hotspot.refunded_unlisted',
    summary: `Refunded ₹${(refunds.refundedMinor / 100).toLocaleString('en-IN')} after the hotspot and unlisted it`,
    tone: 'danger',
    category: 'refunds',
    reversible: false,
    caseId,
    reason: note,
    amountMinor: refunds.refundedMinor,
    meta: { strike, refunded: refunds.refunded, refundsFailed: refunds.failed.length, payoutAlreadyReleased: notReturned, strikes },
  });
  return {
    status: 'refunded_unlisted',
    refunded: refunds.refunded,
    refundedAmount: refunds.refundedMinor / 100,
    refundsFailed: refunds.failed.length,
    // Payments whose host share was already released: not refunded.
    payoutAlreadyReleased: notReturned,
    recipients: refunds.refunded,
    decision: 'admin',
    hostStrikes: strikes,
    strikeSaved: strike ? strikes !== null : null,
    hostAutoSuspended: autoSuspended,
  };
};

export const decideCase = asyncHandler(async (req, res) => {
  const decision = req.body?.decision;
  const me = String(req.user.id);
  const report = await loadCase(req.params.id);
  const hotspot = await Hotspot.findById(report.hotspot);
  const hotspotName = hotspot?.name ?? 'hotspot';

  if (decision === 'reopen') {
    if (isActive(report)) throw new ApiError(409, 'This case is still open.', undefined, 'CASE_NOT_CLOSED');
    report.status = 'open';
    report.outcome = null;
    report.decision = { kind: null, reason: null, by: null, at: null, strike: null };
    report.activity.push(step('reopened', 'Case reopened', me));
    await report.save();
    await audit(req, res, report, hotspotName, { action: 'report.reopened', summary: 'Reopened case', tone: 'neutral', reversible: true });
    return res.status(200).json({ success: true, message: 'Case reopened.', data: { status: 'open' } });
  }

  if (!['refund_remove', 'warn_keep', 'request_evidence', 'dismiss'].includes(decision)) {
    throw new ApiError(400, 'decision must be refund_remove, warn_keep, request_evidence, dismiss or reopen', undefined, 'VALIDATION_FAILED');
  }
  if (!isActive(report)) throw new ApiError(409, 'This case is closed. Reopen it first.', undefined, 'CASE_CLOSED');

  if (decision === 'refund_remove') {
    const reason = readText(req.body?.reason, { field: 'reason' });
    const message = readText(req.body?.message, { field: 'message', min: 2, max: 1000, required: false });
    const strike = req.body?.strike !== false;
    if (!hotspot) throw new ApiError(409, 'The hotspot no longer exists.', undefined, 'HOTSPOT_GONE');
    const isOver = hotspot.status !== 'cancelled' && (hotspot.status === 'completed' || Boolean(hotspot.endsAt && hotspot.endsAt <= new Date()));
    // AD-6: after the event, refund what is still held and unlist (nothing to cancel).
    const result = isOver
      ? await refundRemoveEnded(req, res, hotspot, { strike, note: reason, caseId: report.caseRef })
      : await adminCancelHotspot(req, res, hotspot, { decision: 'admin', strike, note: reason, message, caseId: report.caseRef });
    // The hotspot is gone for every report on it.
    const linked = await HotspotReport.find({ hotspot: report.hotspot, _id: { $ne: report._id }, status: { $in: ACTIVE_REPORT_STATUSES } });
    for (const l of linked) {
      close(l, { status: 'actioned', outcome: 'refunded', kind: 'refund_remove', reason, by: me, title: `Resolved with ${report.caseRef}: refunded all attendees and removed hotspot`, meta: null });
      // eslint-disable-next-line no-await-in-loop
      await l.save();
    }
    close(report, {
      status: 'actioned',
      outcome: 'refunded',
      kind: 'refund_remove',
      reason,
      by: me,
      strike,
      title: 'Refunded all attendees and removed hotspot',
      meta: `${result.refunded} refund(s)${result.refundsFailed ? `, ${result.refundsFailed} failed (retrying)` : ''}${strike ? `, strike ${result.hostStrikes ?? '?'}` : ', no strike'}`,
    });
    await report.save();
    // adminCancelHotspot wrote the hotspot.cancelled entry; this one is the case decision.
    auditReq(req, {
      action: 'report.refunded_removed',
      summary: 'Refunded all attendees and removed hotspot',
      tone: 'danger',
      category: 'moderation',
      reversible: false,
      caseId: report.caseRef,
      reason,
      target: { type: 'hotspot_report', id: String(report._id), label: `${report.caseRef} · ${hotspotName}` },
      meta: { linkedResolved: linked.map((l) => l.caseRef), strike },
      service: 'hotspot-service',
    });
    return res.status(200).json({ success: true, message: 'Refunded and removed.', data: { status: 'resolved', outcome: 'refunded', linkedResolved: linked.map((l) => l.caseRef), ...result } });
  }

  if (decision === 'warn_keep') {
    const reason = readText(req.body?.reason, { field: 'reason' });
    const title = readText(req.body?.title, { field: 'title', min: 2, max: 80, required: false }) ?? 'Warning sent';
    const r = await addStrike(report.hostUserId, {
      title: `${title} · ${hotspotName}`.slice(0, 160),
      reason,
      byId: me,
      byRole: req.user.adminRole ?? null,
      meta: { hotspotId: String(report.hotspot), caseId: report.caseRef },
      preview: `A warning from the chum team about "${hotspotName}": ${reason}`,
    });
    if (!r.ok) throw new ApiError(503, 'Could not save the strike right now. Try again.', { service: 'user-service' }, 'DEPENDENCY_UNAVAILABLE');
    close(report, { status: 'actioned', outcome: 'warned', kind: 'warn_keep', reason, by: me, strike: true, title: 'Warned host, listing kept', meta: `${title} · strike ${r.data?.strikes}` });
    await report.save();
    await audit(req, res, report, hotspotName, { action: 'report.warned', summary: `Warned host · strike ${r.data?.strikes}`, tone: 'warning', category: 'enforcement', reversible: false, reason, meta: { hostUserId: report.hostUserId, strikes: r.data?.strikes } });
    return res.status(200).json({ success: true, message: 'Warning sent. The listing stays up.', data: { status: 'resolved', outcome: 'warned', hostStrikes: r.data?.strikes, hostAutoSuspended: r.data?.autoSuspended ?? null } });
  }

  if (decision === 'request_evidence') {
    const message = readText(req.body?.message, { field: 'message', min: 3, max: 1000 });
    const hours = REPLY_WITHIN[req.body?.replyWithin ?? '24h'];
    if (!hours) throw new ApiError(400, 'replyWithin must be 12h, 24h, 48h or 3d', undefined, 'VALIDATION_FAILED');
    const dueAt = new Date(Date.now() + hours * 3_600_000);
    const label = req.body?.replyWithin ?? '24h';
    const sent = await messageUserAsSupport({
      userId: report.hostUserId,
      adminId: me,
      text: `About a report on your hotspot "${hotspotName}" (${report.caseRef}):\n\n${message}\n\nPlease reply here within ${label.replace('h', ' hours').replace('3d', '3 days')}.`,
    });
    if (!sent.ok) throw new ApiError(503, 'Could not reach chat right now. Try again.', { service: 'chat-service' }, 'DEPENDENCY_UNAVAILABLE');
    report.status = 'in_review';
    if (!report.assignee) {
      report.assignee = me;
      report.assignedAt = new Date();
    }
    report.evidenceRequest = { message, requestedAt: new Date(), dueAt };
    report.activity.push(step('notified', 'Asked host for evidence', me, `reply within ${label}`));
    await report.save();
    await audit(req, res, report, hotspotName, { action: 'report.evidence_requested', summary: 'Asked host for evidence', tone: 'neutral', category: 'moderation', reversible: true, meta: { replyWithin: label, conversationId: sent.data?.conversationId ?? null } });
    return res.status(200).json({ success: true, message: 'Message sent to the host in their support chat.', data: { status: 'in_review', evidenceRequest: report.evidenceRequest } });
  }

  // dismiss
  const reason = readText(req.body?.reason, { field: 'reason' });
  const reporterNote = readText(req.body?.reporterNote, { field: 'reporterNote', min: 2, max: 1000, required: false });
  close(report, { status: 'dismissed', outcome: 'dismissed', kind: 'dismiss', reason, by: me, title: 'Report dismissed', meta: reporterNote ? `${reason} · note sent to reporter` : reason });
  await report.save();
  let reporterTold = false;
  if (reporterNote) {
    const sent = await messageUserAsSupport({
      userId: report.reporterUserId,
      adminId: me,
      text: `Update on your report about "${hotspotName}" (${report.caseRef}):\n\n${reporterNote}`,
    });
    reporterTold = sent.ok;
  }
  await audit(req, res, report, hotspotName, { action: 'report.dismissed', summary: 'Dismissed report', tone: 'neutral', category: 'moderation', reversible: true, reason, meta: { reporterTold } });
  return res.status(200).json({ success: true, message: 'Report dismissed.', data: { status: 'dismissed', reporterTold } });
});
