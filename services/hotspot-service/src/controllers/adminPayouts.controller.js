import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { auditReq } from '../middlewares/adminAudit.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { Payment } from '../models/payment.model.js';
import { getAdminNames, messageUserAsSupport } from '../services/adminInternal.client.js';
import { notify } from '../services/notification.client.js';
import { getProfiles } from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { findState } from '../utils/indianStates.js';
import { issueFor, syncPayoutAccount, timelineFor } from '../utils/payoutAccount.js';
import { syncReportHold } from '../utils/reportHold.js';
import { loadBook } from './adminPayments.controller.js';

/**
 * Admin console Payout accounts (AD-7): hosts' Razorpay linked accounts.
 *
 * One row per account (a host can have several; their default first).
 *   status: active | pending | needs_fix | paused
 *   kyc:    verified | pending | failed
 *   nameCheck: matches | checking | mismatch | unknown (Razorpay gives no
 *              separate name result; read from what it asks to be fixed)
 *
 * Actions: ask the host to fix details (their existing "needs attention"
 * notification + a Chum Support message), check again with Razorpay (re-read;
 * KYC itself cannot be re-run from here), pause / resume payouts to the host
 * (every unreleased payment on their hotspots is held at Razorpay until resumed).
 */

const nameOf = (p) => p?.displayName || p?.fullName || (p?.username ? `@${p.username}` : null);
const TABS = ['all', 'active', 'pending', 'needs_fix', 'paused'];
const PAUSE_REASONS = [
  'Open report on one of their hotspots',
  'Suspected fraud — under review',
  'Host asked us to pause',
  'Chargebacks on recent payments',
];

const openReqs = (row) => (row.requirements ?? []).filter((r) => r.status !== 'resolved');
const failed = (row) =>
  ['needs_clarification', 'rejected', 'suspended'].includes(row.status) || (row.status === 'incomplete' && Boolean(row.lastError || row.supportReason));

const kycOf = (row) => (row.status === 'activated' ? 'verified' : failed(row) ? 'failed' : 'pending');
export const statusOf = (row) => (row.adminPause?.at ? 'paused' : row.status === 'activated' ? 'active' : failed(row) ? 'needs_fix' : 'pending');
const nameCheckOf = (row) => {
  if (openReqs(row).some((r) => /name|beneficiary/i.test(`${r.fieldReference ?? ''} ${r.description ?? ''}`))) return 'mismatch';
  if (row.status === 'activated') return 'matches';
  if (['under_review', 'incomplete'].includes(row.status)) return 'checking';
  return 'unknown';
};
const payoutTo = (row) => {
  const s = row.settlement ?? {};
  if (s.method === 'upi') return { method: 'upi', label: s.vpa ? `UPI · ${s.vpa}` : 'UPI', vpa: s.vpa ?? null };
  return { method: 'bank', label: [s.bankName, s.accountLast4 ? `••${s.accountLast4}` : null].filter(Boolean).join(' ') || 'Bank', bankName: s.bankName ?? null, accountLast4: s.accountLast4 ?? null };
};
/** When KYC last moved, for "KYC failed 2 days ago". */
const kycChangedAt = (row) => row.statusChangedAt ?? row.activatedAt ?? row.submittedAt ?? row.updatedAt ?? row.createdAt;

/** Paise paid out (released) through each linked account, after the chum fee. */
const paidOutBy = async (accountIds) => {
  if (!accountIds.length) return new Map();
  const now = new Date();
  const rows = await Payment.aggregate([
    { $match: { payoutAccountId: { $in: accountIds }, status: 'captured', payoutHoldUntil: { $lte: now }, 'reportHold.active': { $ne: true } } },
    { $group: { _id: '$payoutAccountId', minor: { $sum: '$amountMinor' } } },
  ]);
  const fee = (m) => m - Math.round((m * env.payments.platformFeePercent) / 100);
  return new Map(rows.map((r) => [r._id, fee(r.minor)]));
};

const rowJson = (row, profiles, paid) => {
  const host = profiles.get(row.userId);
  return {
    id: String(row._id),
    host: { userId: row.userId, name: nameOf(host) ?? row.legalName ?? null, username: host?.username ?? null, avatarUrl: host?.avatarUrl ?? null },
    legalName: row.legalName ?? null,
    payoutTo: payoutTo(row),
    kyc: kycOf(row),
    nameCheck: nameCheckOf(row),
    paidOutMinor: row.accountId ? paid.get(row.accountId) ?? 0 : 0,
    status: statusOf(row),
    accountStatus: row.status,
    isDefault: Boolean(row.isDefault),
    kycChangedAt: kycChangedAt(row),
    pausedReason: row.adminPause?.reason ?? null,
    fixRequestedAt: row.fixRequest?.at ?? null,
  };
};

const loadRow = async (id) => {
  const row = mongoose.isValidObjectId(id) ? await HostPayoutAccount.findOne({ _id: id, removedAt: null }) : null;
  if (!row) throw new ApiError(404, 'Payout account not found', undefined, 'PAYOUT_ACCOUNT_NOT_FOUND');
  return row;
};

/** GET /admin/payout-accounts/stats */
export const payoutStats = asyncHandler(async (req, res) => {
  const rows = await HostPayoutAccount.find({ removedAt: null }).select('status lastError supportReason adminPause').lean();
  const count = (s) => rows.filter((r) => statusOf(r) === s).length;
  res.status(200).json({
    success: true,
    data: { total: rows.length, active: count('active'), pending: count('pending'), needsFix: count('needs_fix'), paused: count('paused') },
  });
});

/** GET /admin/payout-accounts?tab=all|active|pending|needs_fix|paused&q&page&limit */
export const listPayoutAccountsAdmin = asyncHandler(async (req, res) => {
  const tab = req.query.tab ?? 'all';
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const q = String(req.query.q ?? '').trim().toLowerCase();

  let rows = await HostPayoutAccount.find({ removedAt: null }).sort({ updatedAt: -1 }).lean();
  const counts = Object.fromEntries(TABS.map((t) => [t, t === 'all' ? rows.length : rows.filter((r) => statusOf(r) === t).length]));
  if (tab !== 'all') rows = rows.filter((r) => statusOf(r) === tab);

  let profiles = new Map();
  if (q) {
    profiles = await getProfiles(req.accessToken, [...new Set(rows.map((r) => r.userId))].slice(0, 500));
    rows = rows.filter((r) => {
      const p = profiles.get(r.userId);
      return [r.legalName, r.email, r.settlement?.vpa, r.settlement?.bankName, r.settlement?.accountLast4, p?.displayName, p?.fullName, p?.username]
        .some((f) => String(f ?? '').toLowerCase().includes(q.replace(/^@/, '')));
    });
  }
  // Needs fix first (someone has to act), then paused, pending, active.
  const order = { needs_fix: 0, paused: 1, pending: 2, active: 3 };
  rows.sort((a, b) => order[statusOf(a)] - order[statusOf(b)] || new Date(b.updatedAt) - new Date(a.updatedAt));
  const total = rows.length;
  const pageRows = rows.slice((page - 1) * limit, page * limit);
  if (!q) profiles = await getProfiles(req.accessToken, pageRows.map((r) => r.userId));
  const paid = await paidOutBy(pageRows.map((r) => r.accountId).filter(Boolean));

  res.status(200).json({
    success: true,
    data: pageRows.map((r) => rowJson(r, profiles, paid)),
    meta: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), tab, counts, currency: 'INR' },
  });
});

/** Held for this host: the Payments page rows of their hotspots still with us. */
const heldForHost = async (userId) => {
  const ids = await Hotspot.distinct('_id', { hostUserId: userId, 'pricing.mode': 'paid' });
  if (!ids.length) return { totalMinor: 0, items: [] };
  const book = await loadBook(ids);
  const items = [];
  for (const e of book.filter((x) => ['held', 'ready'].includes(x.sum.status))) {
    items.push({ txn: e.h.moderation?.paymentRef ?? null, hotspotId: String(e.h._id), hotspot: e.h.name, amountMinor: e.sum.sums.heldMinor, status: e.sum.status, reason: e.sum.reason });
  }
  return { totalMinor: items.reduce((t, i) => t + i.amountMinor, 0), items };
};

/** GET /admin/payout-accounts/:id */
export const getPayoutAccountAdmin = asyncHandler(async (req, res) => {
  const row = (await loadRow(req.params.id)).toObject();
  const [profiles, paid, others, held, admins] = await Promise.all([
    getProfiles(req.accessToken, [row.userId]),
    paidOutBy(row.accountId ? [row.accountId] : []),
    HostPayoutAccount.find({ userId: row.userId, removedAt: null, _id: { $ne: row._id } }).select('status isDefault settlement adminPause lastError supportReason').lean(),
    heldForHost(row.userId),
    getAdminNames([row.adminPause?.by, row.fixRequest?.by]),
  ]);
  const state = findState(row.address?.state);
  const timeline = timelineFor(row);
  const bankStep = timeline.find((s) => s.key === 'bank_check');
  const issue = issueFor(row);
  const status = statusOf(row);

  res.status(200).json({
    success: true,
    data: {
      ...rowJson(row, profiles, paid),
      personal: {
        nameOnPan: row.legalName ?? null,
        pan: row.panLast4 ? `••••••${row.panLast4}` : null,
        phone: row.phone ?? null,
        email: row.email ?? null,
        state: state ? `${state.name} (${state.code})` : row.address?.state ?? null,
        city: row.address?.city ?? null,
      },
      account: {
        method: payoutTo(row).method,
        holder: row.settlement?.beneficiaryName ?? row.legalName ?? null,
        accountLast4: row.settlement?.accountLast4 ?? null,
        ifsc: row.settlement?.ifsc ?? null,
        bankName: row.settlement?.bankName ?? null,
        vpa: row.settlement?.vpa ?? null,
        // "₹1 test: Returned / Sent · waiting / Failed"
        pennyTest: bankStep?.state === 'done' ? 'returned' : bankStep?.state === 'failed' ? 'failed' : 'waiting',
        pendingChange: row.pendingSettlement?.accountLast4 || row.pendingSettlement?.vpa ? { accountLast4: row.pendingSettlement.accountLast4 ?? null, vpa: row.pendingSettlement.vpa ?? null, requestedAt: row.pendingSettlementAt ?? null } : null,
      },
      // Why KYC failed ("Name mismatch · Bank account name reads A. SHARMA…").
      failure: issue && status === 'needs_fix' ? { kind: issue.kind, title: issue.title, detail: issue.message, fields: issue.fields } : null,
      timeline,
      requirements: openReqs(row),
      razorpay: { accountId: row.accountId ?? null, accountStatus: row.accountStatus ?? null, activationStatus: row.activationStatus ?? null, lastError: row.lastError ?? null, supportReason: row.supportReason ?? null, syncedAt: row.syncedAt ?? null },
      pause: row.adminPause?.at ? { at: row.adminPause.at, by: row.adminPause.by, byName: admins.get(String(row.adminPause.by))?.name ?? null, reason: row.adminPause.reason } : null,
      fixRequest: row.fixRequest?.at ? { at: row.fixRequest.at, byName: admins.get(String(row.fixRequest.by))?.name ?? null, message: row.fixRequest.message } : null,
      otherAccounts: others.map((o) => ({ id: String(o._id), status: statusOf(o), isDefault: Boolean(o.isDefault), payoutTo: payoutTo(o) })),
      held,
      pauseReasons: PAUSE_REASONS,
      actions: {
        askFix: status === 'needs_fix' || status === 'pending',
        recheck: Boolean(row.accountId) && row.status !== 'activated',
        pause: status !== 'paused',
        resume: status === 'paused',
      },
    },
  });
});

const audit = (req, res, row, e) => {
  res.locals.audited = true;
  return auditReq(req, { service: 'hotspot-service', target: { type: 'payout_account', id: String(row._id), label: `${row.legalName ?? row.userId} · payout account` }, ...e });
};

/** POST /admin/payout-accounts/:id/ask-fix { message? } */
export const askHostToFix = asyncHandler(async (req, res) => {
  const row = await loadRow(req.params.id);
  const status = statusOf(row);
  if (status === 'active') throw new ApiError(409, 'This account is active. Nothing to fix.', undefined, 'NOTHING_TO_FIX');
  const issue = issueFor(row);
  const custom = req.body?.message ? String(req.body.message).trim() : null;
  if (custom && (custom.length < 3 || custom.length > 1000)) throw new ApiError(400, 'message must be 3-1000 characters', undefined, 'VALIDATION_FAILED');
  const text = custom ?? `Hi, your payout account needs a fix${issue?.title ? `: ${issue.title}` : ''}. Open Profile → Payout accounts to update your details. Until then, money from your paid hotspots can't be paid out.`;

  // The app already knows this notification (opens the account).
  notify({ userId: row.userId, type: 'payout_account_needs_clarification', subject: { kind: 'payout_account', id: String(row._id) }, deepLink: `/host/payout-accounts/${row._id}` });
  const sent = await messageUserAsSupport({ userId: row.userId, adminId: String(req.user.id), text, clientMessageId: `payout-fix-${row._id}-${Date.now()}` });
  row.fixRequest = { at: new Date(), by: String(req.user.id), message: text };
  await row.save();
  await audit(req, res, row, { action: 'payout_account.fix_requested', summary: 'Asked host to fix payout details', tone: 'warning', category: 'verification', reversible: false, reason: issue?.title ?? null });
  res.status(200).json({ success: true, message: 'Host notified and messaged in Help & support.', data: { fixRequestedAt: row.fixRequest.at, supportMessage: sent.ok } });
});

/** POST /admin/payout-accounts/:id/recheck - read the account again from Razorpay. */
export const recheckPayoutAccount = asyncHandler(async (req, res) => {
  const row = await loadRow(req.params.id);
  if (!row.accountId) throw new ApiError(409, "The host hasn't finished submitting this account, so there is nothing at Razorpay to check.", undefined, 'NOT_SUBMITTED');
  const before = { status: row.status, kyc: kycOf(row) };
  try {
    await syncPayoutAccount(row);
  } catch (error) {
    throw new ApiError(502, `Razorpay could not be reached: ${error.message}`, undefined, 'PROVIDER_ERROR');
  }
  await audit(req, res, row, { action: 'payout_account.rechecked', summary: `Checked KYC again · ${before.kyc} → ${kycOf(row)}`, tone: 'neutral', category: 'verification', reversible: false });
  res.status(200).json({ success: true, message: row.status === before.status ? 'Checked. Nothing changed at Razorpay.' : 'Checked. The status changed.', data: { before, after: { status: row.status, kyc: kycOf(row), consoleStatus: statusOf(row) }, changed: row.status !== before.status } });
});

/** Hold / release every unreleased payment on this host's paid hotspots. */
const resyncHost = async (userId) => {
  const ids = await Payment.distinct('hotspot', { status: 'captured', capturedAt: { $ne: null }, hotspot: { $in: await Hotspot.distinct('_id', { hostUserId: userId, 'pricing.mode': 'paid' }) } });
  const out = { hotspots: ids.length, held: 0, released: 0, restored: 0, pending: 0 };
  for (const id of ids) {
    const r = await syncReportHold(id); // eslint-disable-line no-await-in-loop
    if (r) {
      out.held += r.held;
      out.released += r.released;
      out.restored += r.restored;
      out.pending += r.pending;
    }
  }
  return out;
};

/** POST /admin/payout-accounts/:id/pause { reason } - pauses the host (all their accounts). */
export const pausePayouts = asyncHandler(async (req, res) => {
  const row = await loadRow(req.params.id);
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 300) throw new ApiError(400, 'reason must be 3-300 characters', { reason: '3-300 characters' }, 'VALIDATION_FAILED');
  if (row.adminPause?.at) throw new ApiError(409, 'Payouts to this host are already paused.', undefined, 'ALREADY_PAUSED');
  const at = new Date();
  const r = await HostPayoutAccount.updateMany({ userId: row.userId, removedAt: null }, { $set: { adminPause: { at, by: String(req.user.id), reason } } });
  const holds = await resyncHost(row.userId);
  await audit(req, res, row, { action: 'payout_account.paused', summary: 'Paused payouts', tone: 'warning', category: 'refunds', reversible: true, reason, meta: { hostUserId: row.userId, accounts: r.modifiedCount, ...holds } });
  res.status(200).json({ success: true, message: 'Payouts paused. Money for this host stays with chum until you resume.', data: { status: 'paused', accounts: r.modifiedCount, holds } });
});

/** POST /admin/payout-accounts/:id/resume */
export const resumePayouts = asyncHandler(async (req, res) => {
  const row = await loadRow(req.params.id);
  if (!row.adminPause?.at) throw new ApiError(409, 'Payouts to this host are not paused.', undefined, 'NOT_PAUSED');
  const r = await HostPayoutAccount.updateMany({ userId: row.userId }, { $set: { adminPause: { at: null, by: null, reason: null } } });
  const holds = await resyncHost(row.userId);
  await audit(req, res, row, { action: 'payout_account.resumed', summary: 'Resumed payouts', tone: 'success', category: 'refunds', reversible: true, meta: { hostUserId: row.userId, accounts: r.modifiedCount, ...holds } });
  const fresh = await HostPayoutAccount.findById(row._id).lean();
  res.status(200).json({ success: true, message: 'Payouts resumed. Held money goes out at its normal time (open reports still hold theirs).', data: { status: statusOf(fresh), accounts: r.modifiedCount, holds } });
});
