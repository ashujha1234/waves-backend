import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { auditReq } from '../middlewares/adminAudit.js';
import { nextSequence } from '../models/counter.model.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HotspotReport } from '../models/hotspotReport.model.js';
import { Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { gatewayFor } from '../services/gateways/index.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { consoleSettings } from '../utils/consoleSettings.js';
import { refundParticipant } from '../utils/refunds.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Admin console Payments & refunds (AD-6).
 *
 * One row ("transaction", T-8801) per paid hotspot: all the attendee payments
 * on it, and where that money is now.
 *
 *   held      - money still with us: a report is open, the event is not over,
 *               or the hold after the event has not passed yet.
 *   ready     - money with the platform (host has no linked account), event
 *               over, hold passed, no open report: ready to pay the host.
 *   refunding - refunds sent, not yet confirmed by Razorpay.
 *   refunded  - everything went back to the attendees.
 *   released  - the host's share has gone to the host.
 *
 * Release: before the normal time, an admin can release (Razorpay hold lifted
 * now; platform-held money marked as paid to the host by hand). Only after the
 * event. With an open report it needs confirmOpenReport: true.
 *
 * Refund: everyone, or picked people. Only after the event (before it, cancel
 * the hotspot, which refunds everyone). Same amount as a cancellation: the
 * host's price; the processing fee is not returned. Not possible once the
 * host's share has been released.
 */

const nameOf = (p) => p?.displayName || p?.fullName || (p?.username ? `@${p.username}` : null);
const STATUSES = ['held', 'ready', 'refunding', 'refunded', 'released'];
const SORT = { held: 0, ready: 1, refunding: 2, released: 3, refunded: 4 };

/** "T-8801": given the first time a hotspot shows on the Payments page. */
export const ensureRef = async (h) => {
  if (h.moderation?.paymentRef) return h.moderation.paymentRef;
  const ref = `T-${await nextSequence('hotspot_payment_txn', 8800)}`;
  const r = await Hotspot.updateOne({ _id: h._id, 'moderation.paymentRef': { $in: [null, undefined] } }, { $set: { 'moderation.paymentRef': ref } });
  if (!r.modifiedCount) return (await Hotspot.findById(h._id).select('moderation.paymentRef').lean())?.moderation?.paymentRef ?? ref;
  return ref;
};

const ended = (h, now) => h.status === 'completed' || h.status === 'cancelled' || Boolean(h.endsAt && h.endsAt <= now);

/** One payment's state, from the ledger. */
const payState = (p, h, now, holdHours) => {
  if (p.status === 'refunded') return p.refund?.status === 'processed' ? 'refunded' : 'refunding';
  if (p.status !== 'captured') return null;
  if (p.payoutAccountId) {
    if (!p.reportHold?.active && p.payoutHoldUntil && p.payoutHoldUntil <= now) return 'released';
  } else if (h.revenue?.payoutStatus === 'settled') {
    return 'released';
  }
  if (p.reportHold?.active || p.refund?.status === 'failed') return 'held';
  if (p.payoutAccountId) return 'held'; // Razorpay releases it at payoutHoldUntil
  const clearAt = h.endsAt ? new Date(h.endsAt.getTime() + holdHours * 3600_000) : null;
  return ended(h, now) && clearAt && clearAt <= now ? 'ready' : 'held';
};

const minor = (p) => p.amountMinor ?? 0;
const refundMinor = (p) => p.refundedMinor || p.refund?.amountMinor || 0;

/** The page's view of one hotspot. */
const summarise = (h, pays, reports, now, holdHours, hostPaused = false) => {
  const states = pays.map((p) => ({ p, s: payState(p, h, now, holdHours) })).filter((x) => x.s);
  const by = (s) => states.filter((x) => x.s === s).map((x) => x.p);
  const held = by('held');
  const ready = by('ready');
  const refunding = by('refunding');
  const refunded = by('refunded');
  const released = by('released');
  const active = reports.filter((r) => ACTIVE_REPORT_STATUSES.includes(r.status));
  const onHold = held.some((p) => p.reportHold?.active);

  let status;
  if (held.length) status = 'held';
  else if (ready.length) status = 'ready';
  else if (refunding.length) status = 'refunding';
  else if (released.length) status = 'released';
  else status = 'refunded';

  const rows = { held: [...held, ...ready], ready, refunding, refunded, released }[status];
  const amountMinor = ['refunding', 'refunded'].includes(status) ? rows.reduce((t, p) => t + refundMinor(p), 0) : rows.reduce((t, p) => t + minor(p), 0);

  const holdUntil = held.reduce((m, p) => (p.payoutHoldUntil && (!m || p.payoutHoldUntil > m) ? p.payoutHoldUntil : m), null);
  let reason;
  if (status === 'held' && onHold && active.length) {
    const first = [...active].sort((a, b) => a.createdAt - b.createdAt)[0];
    reason = { kind: 'report', label: `Report ${first.caseRef ?? ''}${active.length > 1 ? ` +${active.length - 1}` : ''}`.trim(), caseRef: first.caseRef ?? null };
  } else if (status === 'held' && hostPaused) {
    reason = { kind: 'host_paused', label: 'Payouts paused by Chum team', caseRef: null };
  } else if (status === 'held' && held.some((p) => p.refund?.status === 'failed')) {
    reason = { kind: 'refund_failed', label: 'Refund failed, retrying', caseRef: null };
  } else if (status === 'held' && !ended(h, now)) {
    reason = { kind: 'not_ended', label: 'Hotspot not over yet', caseRef: null };
  } else if (status === 'held') {
    reason = { kind: 'hold_window', label: 'Hold after the hotspot', caseRef: null, until: holdUntil };
  } else if (status === 'ready') {
    reason = { kind: 'cleared', label: 'Cleared, pay the host', caseRef: null };
  } else if (status === 'refunding' || status === 'refunded') {
    const why = (refunding[0] ?? refunded[0])?.refund?.reason;
    reason = {
      kind: why ?? 'refund',
      label: why === 'admin_refund' ? 'Refund by Chum team' : h.status === 'cancelled' ? (h.cancellation?.byAdmin ? 'Cancelled by Chum team' : 'Host cancelled') : 'Refund',
      caseRef: null,
    };
  } else {
    reason = { kind: 'released', label: released.some((p) => p.adminRelease?.at) ? 'Released by Chum team' : 'Paid to host', caseRef: null };
  }

  return {
    status,
    amountMinor,
    attendees: rows.length,
    reason,
    activeReports: active.map((r) => r.caseRef).filter(Boolean),
    hostPaused,
    counts: { held: held.length, ready: ready.length, refunding: refunding.length, refunded: refunded.length, released: released.length },
    sums: {
      heldMinor: [...held, ...ready].reduce((t, p) => t + minor(p), 0),
      readyMinor: ready.reduce((t, p) => t + minor(p), 0),
      onReportHoldMinor: held.filter((p) => p.reportHold?.active).reduce((t, p) => t + minor(p), 0),
      refundingMinor: refunding.reduce((t, p) => t + refundMinor(p), 0),
      refundedMinor: refunded.reduce((t, p) => t + refundMinor(p), 0),
      releasedMinor: released.reduce((t, p) => t + minor(p), 0),
    },
    states,
    lastAt: pays.reduce((m, p) => Math.max(m, new Date(p.updatedAt ?? p.capturedAt ?? 0).getTime()), 0),
  };
};

/** Everything the page needs for a set of hotspots (null = every paid one). */
export const loadBook = async (hotspotIds = null) => {
  const match = { capturedAt: { $ne: null }, ...(hotspotIds ? { hotspot: { $in: hotspotIds } } : {}) };
  const pays = await Payment.find(match)
    .select('hotspot participant userId status amountMinor processingFeeMinor refundedMinor capturedAt refundedAt payoutAccountId payoutHoldUntil payoutTransferId providerPaymentId provider method payer refund reportHold adminRelease updatedAt createdAt')
    .lean();
  const ids = [...new Set(pays.map((p) => String(p.hotspot)))].map((id) => new mongoose.Types.ObjectId(id));
  const [hotspots, reports, settings, pausedHosts] = await Promise.all([
    Hotspot.find({ _id: { $in: ids } }).select('name coverKey hostUserId status startsAt endsAt revenue cancellation moderation pricing joinedCount').lean(),
    HotspotReport.find({ hotspot: { $in: ids } }).select('hotspot caseRef status outcome createdAt decision').lean(),
    consoleSettings(),
    HostPayoutAccount.distinct('userId', { 'adminPause.at': { $ne: null } }),
  ]);
  const paused = new Set(pausedHosts);
  const paysBy = new Map();
  for (const p of pays) {
    const k = String(p.hotspot);
    if (!paysBy.has(k)) paysBy.set(k, []);
    paysBy.get(k).push(p);
  }
  const reportsBy = new Map();
  for (const r of reports) {
    const k = String(r.hotspot);
    if (!reportsBy.has(k)) reportsBy.set(k, []);
    reportsBy.get(k).push(r);
  }
  const now = new Date();
  return hotspots.map((h) => {
    const k = String(h._id);
    return { h, pays: paysBy.get(k) ?? [], reports: reportsBy.get(k) ?? [], sum: summarise(h, paysBy.get(k) ?? [], reportsBy.get(k) ?? [], now, settings.holdHours, paused.has(h.hostUserId)) };
  });
};

const loadOne = async (id) => {
  const filter = /^T-\d+$/i.test(id) ? { 'moderation.paymentRef': id.toUpperCase() } : mongoose.isValidObjectId(id) ? { _id: id } : null;
  const h = filter ? await Hotspot.findOne(filter).select('_id').lean() : null;
  if (!h) throw new ApiError(404, 'Transaction not found', undefined, 'PAYMENT_NOT_FOUND');
  const [entry] = await loadBook([h._id]);
  if (!entry) throw new ApiError(404, 'No payments on this hotspot', undefined, 'PAYMENT_NOT_FOUND');
  return entry;
};

const actionsFor = (entry, now = new Date()) => {
  const unreleased = entry.sum.counts.held + entry.sum.counts.ready;
  const isOver = ended(entry.h, now);
  return {
    // AD-7: paused host - resume payouts first (Payout accounts page).
    release: unreleased > 0 && isOver && !entry.sum.hostPaused,
    refund: unreleased > 0 && isOver,
    partialRefund: unreleased > 0 && isOver,
    // Why a button is off, for a tooltip.
    blockedBecause: !unreleased ? 'nothing_held' : !isOver ? 'hotspot_not_over' : entry.sum.hostPaused ? 'host_paused' : null,
    releaseNeedsConfirm: entry.sum.activeReports.length > 0,
  };
};

const rowJson = async (entry, profiles) => {
  const { h, sum } = entry;
  return {
    txn: await ensureRef(h),
    hotspot: { id: String(h._id), name: h.name, coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null, status: h.status, endsAt: h.endsAt ?? null },
    host: { userId: h.hostUserId, name: nameOf(profiles.get(h.hostUserId)) },
    amountMinor: sum.amountMinor,
    attendees: sum.attendees,
    reason: sum.reason,
    status: sum.status,
    activeReports: sum.activeReports,
    actions: actionsFor(entry),
  };
};

/** GET /admin/payments/stats */
export const paymentsStats = asyncHandler(async (req, res) => {
  const book = await loadBook();
  const now = Date.now();
  const WEEK = 7 * 86_400_000;
  const heldRows = book.filter((e) => ['held', 'ready'].includes(e.sum.status));
  const disputed = book.filter((e) => e.sum.reason.kind === 'report');
  const refunding = book.filter((e) => e.sum.counts.refunding > 0);
  const queued = book.filter((e) => e.sum.sums.heldMinor - e.sum.sums.onReportHoldMinor > 0);

  // Released in the last 7 days (and the 7 before, for the change).
  const releasedIn = (from, to) => {
    let total = 0;
    for (const e of book) {
      for (const { p, s } of e.sum.states) {
        if (s !== 'released') continue;
        const at = p.adminRelease?.at ?? (p.payoutAccountId ? p.payoutHoldUntil : e.h.revenue?.payoutSettledAt);
        const t = at ? new Date(at).getTime() : 0;
        if (t > from && t <= to) total += minor(p);
      }
    }
    return total;
  };
  const thisWeek = releasedIn(now - WEEK, now);
  const lastWeek = releasedIn(now - 2 * WEEK, now - WEEK);

  res.status(200).json({
    success: true,
    data: {
      currency: 'INR',
      heldInEscrow: { amountMinor: heldRows.reduce((t, e) => t + e.sum.sums.heldMinor, 0), hotspots: heldRows.length },
      disputed: { amountMinor: disputed.reduce((t, e) => t + e.sum.sums.onReportHoldMinor, 0), hotspots: disputed.length },
      refundsToIssue: { amountMinor: refunding.reduce((t, e) => t + e.sum.sums.refundingMinor, 0), attendees: refunding.reduce((t, e) => t + e.sum.counts.refunding, 0) },
      payoutsQueued: { amountMinor: queued.reduce((t, e) => t + e.sum.sums.heldMinor - e.sum.sums.onReportHoldMinor, 0), hosts: new Set(queued.map((e) => e.h.hostUserId)).size },
      settledThisWeek: { amountMinor: thisWeek, changePercent: lastWeek ? Math.round(((thisWeek - lastWeek) / lastWeek) * 100) : null },
      readyToRelease: { amountMinor: book.reduce((t, e) => t + e.sum.sums.readyMinor, 0), hotspots: book.filter((e) => e.sum.counts.ready > 0).length },
    },
  });
});

/** GET /admin/payments?status=all|held|ready|refunding|refunded|released&q&page&limit */
export const listPayments = asyncHandler(async (req, res) => {
  const status = req.query.status ?? 'all';
  if (status !== 'all' && !STATUSES.includes(status)) {
    throw new ApiError(400, `status must be all, ${STATUSES.join(', ')}`, undefined, 'VALIDATION_FAILED');
  }
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const q = String(req.query.q ?? '').trim().toLowerCase();

  const book = await loadBook();
  const counts = Object.fromEntries(STATUSES.map((s) => [s, book.filter((e) => e.sum.status === s).length]));
  let rows = status === 'all' ? book : book.filter((e) => e.sum.status === status);
  if (q) rows = rows.filter((e) => e.h.name?.toLowerCase().includes(q) || (e.h.moderation?.paymentRef ?? '').toLowerCase() === q || e.sum.activeReports.some((c) => c.toLowerCase() === q));
  rows.sort((a, b) => {
    const ra = a.sum.reason.kind === 'report' ? -1 : SORT[a.sum.status];
    const rb = b.sum.reason.kind === 'report' ? -1 : SORT[b.sum.status];
    return ra - rb || b.sum.lastAt - a.sum.lastAt;
  });
  const total = rows.length;
  const pageRows = rows.slice((page - 1) * limit, page * limit);
  const profiles = await getProfiles(req.accessToken, pageRows.map((e) => e.h.hostUserId));
  const data = [];
  for (const e of pageRows) data.push(await rowJson(e, profiles)); // eslint-disable-line no-await-in-loop

  res.status(200).json({
    success: true,
    data,
    meta: {
      page,
      limit,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
      status,
      counts: { all: book.length, ...counts },
      pageTotalMinor: data.reduce((t, r) => t + r.amountMinor, 0),
      currency: 'INR',
    },
  });
});

const methodLabel = (p) => {
  if (p.method === 'card') return p.payer?.cardLast4 ? `Card ••${p.payer.cardLast4}` : 'Card';
  return { upi: 'UPI', netbanking: 'Netbanking', wallet: p.payer?.wallet ? `Wallet · ${p.payer.wallet}` : 'Wallet', emi: 'EMI' }[p.method] ?? (p.method ? 'Other' : null);
};

const accountLabel = (acc) => {
  if (!acc) return null;
  const s = acc.settlement ?? {};
  if (s.method === 'upi' || s.vpa) return s.vpa ? `UPI · ${s.vpa.replace(/^(.{2}).*(@.*)$/, '$1••$2')}` : 'UPI';
  return [s.bankName, s.accountLast4 ? `••${s.accountLast4}` : null].filter(Boolean).join(' ') || null;
};

/** GET /admin/payments/:txn (T-8801 or hotspot id) */
export const getPayment = asyncHandler(async (req, res) => {
  const entry = await loadOne(req.params.txn);
  const { h, pays, reports, sum } = entry;
  const now = new Date();
  const txn = await ensureRef(h);
  const profiles = await getProfiles(req.accessToken, [h.hostUserId, ...pays.map((p) => p.userId)]);
  const accountIds = [...new Set(pays.map((p) => p.payoutAccountId).filter(Boolean))];
  const account = accountIds.length
    ? await HostPayoutAccount.findOne({ accountId: accountIds[0] }).select('settlement status').lean()
    : await HostPayoutAccount.findOne({ userId: h.hostUserId, removedAt: null, isDefault: true }).select('settlement status').lean();

  // Breakdown (paise). The processing fee was paid by the attendees on top of the
  // price and covers Razorpay; the host's share is the price less the chum fee.
  const collectedMinor = pays.reduce((t, p) => t + minor(p), 0);
  const processingMinor = pays.reduce((t, p) => t + (p.processingFeeMinor ?? 0), 0);
  const refundedMinor = sum.sums.refundingMinor + sum.sums.refundedMinor;
  const keptMinor = pays.filter((p) => p.status === 'captured').reduce((t, p) => t + minor(p), 0);
  const chumFeeMinor = Math.round((keptMinor * env.payments.platformFeePercent) / 100);
  const each = pays.length ? Math.round(collectedMinor / pays.length) : 0;

  // Timeline.
  const timeline = [];
  const firstCapture = pays.reduce((m, p) => (p.capturedAt && (!m || p.capturedAt < m) ? p.capturedAt : m), null);
  timeline.push({ kind: 'collected', tone: 'success', title: 'Payments collected', meta: `${pays.length} attendee${pays.length === 1 ? '' : 's'}`, at: firstCapture });
  for (const r of [...reports].sort((a, b) => a.createdAt - b.createdAt)) {
    timeline.push({ kind: 'held', tone: 'warning', title: 'Held automatically', meta: `report ${r.caseRef ?? ''} filed`.trim(), at: r.createdAt, caseRef: r.caseRef ?? null });
    if (!ACTIVE_REPORT_STATUSES.includes(r.status) && r.decision?.at) {
      timeline.push({ kind: 'report_closed', tone: 'neutral', title: `Report ${r.caseRef ?? ''} closed`.trim(), meta: r.outcome ?? r.status, at: r.decision.at, caseRef: r.caseRef ?? null });
    }
  }
  if (h.status === 'cancelled') {
    timeline.push({ kind: 'cancelled', tone: 'danger', title: h.cancellation?.byAdmin ? 'Cancelled by Chum team' : 'Host cancelled', meta: 'everyone is refunded', at: h.cancellation?.at ?? h.cancellation?.cancelledAt ?? null });
  }
  const refundGroups = new Map();
  for (const p of pays.filter((x) => x.status === 'refunded' && x.refund?.reason !== 'hotspot_cancelled')) {
    const k = `${p.refund?.reason}|${new Date(p.refund?.requestedAt ?? p.refundedAt ?? 0).toISOString().slice(0, 16)}`;
    if (!refundGroups.has(k)) refundGroups.set(k, []);
    refundGroups.get(k).push(p);
  }
  for (const group of refundGroups.values()) {
    const amt = group.reduce((t, p) => t + refundMinor(p), 0);
    const who = group.length === 1 ? '1 person' : `${group.length} people`;
    timeline.push({ kind: 'refund', tone: 'neutral', title: `Refunded ${who}`, meta: group[0].refund?.reason === 'admin_refund' ? 'by Chum team' : group[0].refund?.reason ?? null, amountMinor: amt, at: group[0].refund?.requestedAt ?? group[0].refundedAt ?? null });
  }
  const adminReleased = pays.filter((p) => p.adminRelease?.at);
  if (adminReleased.length) {
    timeline.push({ kind: 'released_by_admin', tone: 'success', title: 'Released by Chum team', meta: adminReleased[0].adminRelease.note ?? null, amountMinor: adminReleased.reduce((t, p) => t + minor(p), 0), at: adminReleased[0].adminRelease.at });
  }
  timeline.sort((a, b) => new Date(a.at ?? 0) - new Date(b.at ?? 0));
  const last = {
    held: sum.reason.kind === 'host_paused' ? { title: 'Payouts paused by Chum team', meta: 'Held until resumed' } : sum.reason.kind === 'report' ? { title: 'Waiting on the report decision', meta: 'Payout paused' } : sum.reason.kind === 'not_ended' ? { title: 'Hotspot not over yet', meta: 'Payout after the hotspot' } : { title: 'Hold after the hotspot', meta: sum.reason.until ? `Releases on its own at ${new Date(sum.reason.until).toISOString()}` : 'Payout paused' },
    ready: { title: 'Ready to release', meta: 'No open reports' },
    refunding: { title: 'Refund in progress', meta: 'With Razorpay · usually 5-7 days to reach banks' },
    refunded: { title: 'Refunded', meta: 'Back to attendees' },
    released: { title: 'Released to host', meta: accountLabel(account) ?? null },
  }[sum.status];
  timeline.push({ kind: 'now', tone: sum.status === 'released' || sum.status === 'refunded' ? 'success' : 'brand', ...last, at: null });

  const stateOf = new Map(sum.states.map(({ p, s }) => [String(p._id), s]));
  res.status(200).json({
    success: true,
    data: {
      txn,
      status: sum.status,
      reason: sum.reason,
      amountMinor: sum.amountMinor,
      currency: h.pricing?.currency ?? 'INR',
      heldSince: sum.status === 'held' ? (pays.map((p) => p.reportHold?.since).filter(Boolean).sort()[0] ?? null) : null,
      hotspot: { id: String(h._id), name: h.name, coverUrl: h.coverKey ? buildPublicUrl(h.coverKey) : null, status: h.status, startsAt: h.startsAt ?? null, endsAt: h.endsAt ?? null, ended: ended(h, now) },
      host: { userId: h.hostUserId, name: nameOf(profiles.get(h.hostUserId)) },
      breakdown: {
        collectedMinor,
        attendees: pays.length,
        eachMinor: each,
        processingFeeMinor: processingMinor, // paid by attendees on top, covers Razorpay
        chumFeeMinor,
        chumFeePercent: env.payments.platformFeePercent,
        refundedMinor,
        dueToHostMinor: Math.max(0, keptMinor - chumFeeMinor),
      },
      timeline,
      payments: pays
        .sort((a, b) => new Date(a.capturedAt) - new Date(b.capturedAt))
        .map((p) => ({
          id: String(p._id),
          providerPaymentId: p.providerPaymentId ?? null,
          person: { userId: p.userId, name: nameOf(profiles.get(p.userId)) },
          amountMinor: minor(p),
          method: methodLabel(p),
          status: stateOf.get(String(p._id)) ?? p.status,
          refundReference: p.refund?.reference ?? null,
          refundFailed: p.refund?.status === 'failed' ? p.refund.failureReason ?? true : null,
        })),
      linked: {
        reports: reports.map((r) => ({ caseRef: r.caseRef ?? null, status: ACTIVE_REPORT_STATUSES.includes(r.status) ? r.status : r.status === 'dismissed' ? 'dismissed' : 'resolved' })),
        hostAccount: accountLabel(account),
        hostAccountStatus: account?.status ?? null,
        paidThrough: accountIds.length ? 'linked_account' : 'platform',
      },
      actions: actionsFor(entry, now),
    },
  });
});

const audit = (req, res, entry, txn, e) => {
  res.locals.audited = true;
  return auditReq(req, {
    category: 'refunds',
    service: 'hotspot-service',
    target: { type: 'payment', id: txn, label: `${txn} · ${entry.h.name}` },
    caseId: entry.sum.activeReports[0] ?? null,
    ...e,
  });
};

/**
 * Lifts the hold for a hotspot's unreleased payments now. Linked-account
 * money: Razorpay hold off. Platform money: the hotspot is marked paid out.
 */
const releaseEntry = async (entry, { actorId, note }) => {
  const now = new Date();
  const out = { releasedMinor: 0, payments: 0, failed: [], manualPayoutMinor: 0 };
  const targets = entry.sum.states.filter(({ s }) => s === 'held' || s === 'ready').map(({ p }) => p);
  for (const p of targets) {
    try {
      if (p.payoutAccountId) {
        const simulated = String(p.providerPaymentId ?? '').startsWith('pay_LOCAL') || String(p.payoutTransferId ?? '').startsWith('trf_LOCAL');
        if (!p.payoutTransferId && !simulated) throw new Error('Transfer id not known yet');
        // eslint-disable-next-line no-await-in-loop
        await gatewayFor(p.provider).setTransferHold({ payment: p, onHold: false });
      } else {
        out.manualPayoutMinor += minor(p);
      }
      // eslint-disable-next-line no-await-in-loop
      await Payment.updateOne(
        { _id: p._id, status: 'captured' },
        {
          $set: {
            ...(p.payoutAccountId ? { payoutHoldUntil: now } : {}),
            'reportHold.active': false,
            'reportHold.state': null,
            'reportHold.error': null,
            'reportHold.releasedAt': now,
            adminRelease: { at: now, by: actorId, note: note ?? null },
          },
        }
      );
      out.releasedMinor += minor(p);
      out.payments++;
    } catch (error) {
      out.failed.push({ paymentId: String(p._id), error: error.message });
    }
  }
  if (out.manualPayoutMinor && !out.failed.length) {
    await Hotspot.updateOne({ _id: entry.h._id }, { $set: { 'revenue.payoutStatus': 'settled', 'revenue.payoutSettledAt': now } });
  }
  return out;
};

/**
 * POST /admin/payments/release { txns: [...], note?, confirmOpenReport? }
 * One or many ("Release all cleared"). Each txn is done or skipped with a why.
 */
export const releasePayments = asyncHandler(async (req, res) => {
  const txns = Array.isArray(req.body?.txns) ? [...new Set(req.body.txns.map(String))] : [];
  if (!txns.length || txns.length > 50) throw new ApiError(400, 'txns: 1-50 transaction numbers', undefined, 'VALIDATION_FAILED');
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  const confirm = req.body?.confirmOpenReport === true;
  const actorId = String(req.user.id);

  const released = [];
  const skipped = [];
  for (const id of txns) {
    let entry;
    try {
      entry = await loadOne(id); // eslint-disable-line no-await-in-loop
    } catch {
      skipped.push({ txn: id, why: 'not_found' });
      continue;
    }
    const txn = await ensureRef(entry.h); // eslint-disable-line no-await-in-loop
    const a = actionsFor(entry);
    if (!a.release) {
      skipped.push({ txn, why: a.blockedBecause ?? 'nothing_held' });
      continue;
    }
    if (a.releaseNeedsConfirm && !confirm) {
      skipped.push({ txn, why: 'report_open', reports: entry.sum.activeReports });
      continue;
    }
    const r = await releaseEntry(entry, { actorId, note }); // eslint-disable-line no-await-in-loop
    if (r.payments) {
      released.push({ txn, amountMinor: r.releasedMinor, payments: r.payments, manualPayoutMinor: r.manualPayoutMinor, failed: r.failed });
      // eslint-disable-next-line no-await-in-loop
      await audit(req, res, entry, txn, {
        action: 'payment.released',
        summary: `Released payout ₹${(r.releasedMinor / 100).toLocaleString('en-IN')}`,
        tone: 'success',
        reversible: false,
        reason: note,
        meta: { hotspotId: String(entry.h._id), payments: r.payments, failed: r.failed.length, manualPayoutMinor: r.manualPayoutMinor, openReports: entry.sum.activeReports },
      });
    } else {
      skipped.push({ txn, why: 'provider_error', failed: r.failed });
    }
  }

  // A single txn that could not be done answers with the reason as an error.
  if (txns.length === 1 && !released.length) {
    const s = skipped[0];
    const map = {
      not_found: [404, 'Transaction not found', 'PAYMENT_NOT_FOUND'],
      nothing_held: [409, 'Nothing left to release on this transaction.', 'NOTHING_HELD'],
      host_paused: [409, 'Payouts to this host are paused. Resume them on the Payout accounts page first.', 'HOST_PAUSED'],
      hotspot_not_over: [409, 'The hotspot is not over yet. Money is released only after it ends.', 'HOTSPOT_NOT_ENDED'],
      report_open: [409, `Report ${s.reports?.join(', ')} is still open. Send confirmOpenReport: true to release anyway (the host keeps the money whatever the report decides).`, 'REPORT_OPEN'],
      provider_error: [502, 'Razorpay did not release it. Try again.', 'PROVIDER_ERROR'],
    }[s.why];
    throw new ApiError(map[0], map[1], s, map[2]);
  }

  res.status(200).json({
    success: true,
    message: released.length ? `Released ${released.length} transaction${released.length === 1 ? '' : 's'}.` : 'Nothing released.',
    data: { released, skipped },
  });
});

/**
 * Refunds a hotspot's attendees (all, or the given Payment ids) after the
 * event. Shared with the Reports "Refund & remove" decision on an ended
 * hotspot. Returns { refunded, refundedMinor, failed, skipped }.
 */
export const refundHotspotPayments = async (hotspot, { actorId, paymentIds = null }) => {
  const filter = { hotspot: hotspot._id, status: 'captured', capturedAt: { $ne: null } };
  if (paymentIds) filter._id = { $in: paymentIds.map((id) => new mongoose.Types.ObjectId(id)) };
  const pays = await Payment.find(filter).select('participant userId amountMinor').lean();
  const participants = await Participant.find({ _id: { $in: pays.map((p) => p.participant) } });
  const byId = new Map(participants.map((p) => [String(p._id), p]));
  const out = { refunded: 0, refundedMinor: 0, failed: [], skipped: [] };
  for (const pay of pays) {
    const part = byId.get(String(pay.participant));
    if (!part) {
      out.skipped.push({ paymentId: String(pay._id), why: 'no_participant' });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const r = await refundParticipant(hotspot, part, { reason: 'hotspot_cancelled', recordAs: 'admin_refund', actorId });
    if (r.refunded) {
      out.refunded++;
      out.refundedMinor += Math.round((r.amount ?? 0) * 100);
    } else if (r.why === 'provider_error') {
      out.failed.push({ paymentId: String(pay._id), error: r.error });
    } else {
      out.skipped.push({ paymentId: String(pay._id), why: r.why });
    }
  }
  return out;
};

/** POST /admin/payments/:txn/refund { paymentIds?: [...], reason } */
export const refundPayments = asyncHandler(async (req, res) => {
  const entry = await loadOne(req.params.txn);
  const txn = await ensureRef(entry.h);
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 500) throw new ApiError(400, 'reason must be 3-500 characters', { reason: '3-500 characters' }, 'VALIDATION_FAILED');
  const a = actionsFor(entry);
  if (!a.refund) {
    if (a.blockedBecause === 'hotspot_not_over') {
      throw new ApiError(409, 'The hotspot is not over yet. To refund everyone before it happens, cancel the hotspot.', undefined, 'HOTSPOT_NOT_ENDED');
    }
    throw new ApiError(409, 'Nothing left to refund on this transaction.', undefined, 'NOTHING_HELD');
  }
  const refundable = new Set(entry.sum.states.filter(({ s }) => s === 'held' || s === 'ready').map(({ p }) => String(p._id)));
  let paymentIds = null;
  if (req.body?.paymentIds !== undefined) {
    if (!Array.isArray(req.body.paymentIds) || !req.body.paymentIds.length) throw new ApiError(400, 'paymentIds must be a non-empty list', undefined, 'VALIDATION_FAILED');
    paymentIds = [...new Set(req.body.paymentIds.map(String))];
    const bad = paymentIds.filter((id) => !refundable.has(id));
    if (bad.length) throw new ApiError(409, 'Some of these payments cannot be refunded (already refunded, released, or not on this transaction).', { paymentIds: bad }, 'NOT_REFUNDABLE');
    if (paymentIds.length === refundable.size) paymentIds = null; // everyone left = full refund
  }

  const hotspot = await Hotspot.findById(entry.h._id);
  const r = await refundHotspotPayments(hotspot, { actorId: String(req.user.id), paymentIds });
  if (!r.refunded && (r.failed.length || r.skipped.length)) {
    const releasedAlready = r.skipped.some((s) => s.why === 'payout_released');
    throw new ApiError(releasedAlready ? 409 : 502, releasedAlready ? "The host's share was already released, so it cannot be pulled back." : 'Razorpay did not accept the refund. It will be retried.', r, releasedAlready ? 'PAYOUT_RELEASED' : 'PROVIDER_ERROR');
  }
  const full = paymentIds === null;
  await audit(req, res, entry, txn, {
    action: full ? 'payment.refunded' : 'payment.partially_refunded',
    summary: `${full ? 'Issued refund' : `Partial refund · ${r.refunded} ${r.refunded === 1 ? 'person' : 'people'}`} ₹${(r.refundedMinor / 100).toLocaleString('en-IN')}`,
    tone: full ? 'danger' : 'warning',
    reversible: false,
    reason,
    meta: { hotspotId: String(entry.h._id), refunded: r.refunded, failed: r.failed.length, skipped: r.skipped.length, paymentIds },
  });
  res.status(200).json({
    success: true,
    message: r.failed.length ? `Refunded ${r.refunded}. ${r.failed.length} failed and will be retried.` : `Refunded ${r.refunded} ${r.refunded === 1 ? 'person' : 'people'}.`,
    data: { txn, full, ...r },
  });
});
