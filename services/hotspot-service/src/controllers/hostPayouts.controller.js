import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { Payment } from '../models/payment.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { payoutDelayHours } from '../utils/consoleSettings.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Payout history for a host (#100): what each paid hotspot earned them and
 * where that money is.
 *
 *   GET /hotspots/me/payouts?status=all|paid|upcoming|on_hold&page&limit
 *   GET /hotspots/me/payouts/{hotspotId}
 *
 * Read from the Payment ledger, the same way the admin console reads it
 * (adminPayments payState, adminPayouts paidOutBy), per payment:
 *
 *   paid        linked account, hold time passed and no report hold; or an
 *               admin released it early; or (no linked account) the platform
 *               marked the hotspot settled.
 *   on_hold     a report holds it (reportHold.active), or the Chum team
 *               paused this host's payouts. No release date until that ends.
 *   upcoming    linked account, still inside the hold (payoutHoldUntil ahead).
 *   no_account  no linked account: the money is with the platform until the
 *               host adds one (or it is settled by hand).
 *
 * A hotspot's status is its worst payment: on_hold, then no_account, then
 * upcoming, then paid; `refunded` when every seat was refunded. Amounts are rupees, like every other figure in this
 * API; "net" is the host's share after the Chum fee (PLATFORM_FEE_PERCENT),
 * the same split the Razorpay transfer uses. The attendee's processing fee
 * is never the host's and is not in here. Refunded payments are listed as a
 * count and amount but are not part of what the host earns.
 */

const STATUSES = ['all', 'paid', 'upcoming', 'on_hold'];
const RANK = { on_hold: 0, no_account: 1, upcoming: 2, paid: 3 };
const toMajor = (minor) => Math.round(minor ?? 0) / 100;
const feeOf = (minor) => Math.round((minor * env.payments.platformFeePercent) / 100);
const maxDate = (dates) => dates.filter(Boolean).reduce((m, d) => (!m || new Date(d) > new Date(m) ? d : m), null);

const payStatus = (p, h, paused, now) => {
  if (p.adminRelease?.at) return 'paid';
  if (p.payoutAccountId) {
    if (p.reportHold?.active || paused) return 'on_hold';
    return p.payoutHoldUntil && p.payoutHoldUntil <= now ? 'paid' : 'upcoming';
  }
  if (h.revenue?.payoutStatus === 'settled') return 'paid';
  return p.reportHold?.active ? 'on_hold' : 'no_account';
};

/** One hotspot's payout, from its captured and refunded payments. */
const summarise = (h, payments, ctx) => {
  const captured = payments.filter((p) => p.status === 'captured');
  const refunded = payments.filter((p) => p.status === 'refunded');
  const by = { paid: 0, upcoming: 0, on_hold: 0, no_account: 0 };
  const states = captured.map((p) => {
    const s = payStatus(p, h, ctx.paused, ctx.now);
    by[s] += p.amountMinor - feeOf(p.amountMinor);
    return { p, s };
  });
  // Every seat refunded (a cancelled hotspot): nothing to pay out.
  const status = states.length ? states.map((x) => x.s).sort((a, b) => RANK[a] - RANK[b])[0] : 'refunded';
  const collectedMinor = captured.reduce((t, p) => t + p.amountMinor, 0);
  const feeMinor = captured.reduce((t, p) => t + feeOf(p.amountMinor), 0);
  const linked = captured.find((p) => p.payoutAccountId)?.payoutAccountId ?? null;
  const account = linked ? ctx.accounts.get(linked) : null;
  const paidRows = states.filter((x) => x.s === 'paid').map((x) => x.p);

  return {
    hotspotId: String(h._id),
    title: h.name,
    coverUrl: buildPublicUrl(h.coverKey),
    startsAt: h.startsAt ?? null,
    endsAt: h.endsAt ?? null,
    cancelled: h.status === 'cancelled',
    paidCount: captured.length,
    refundedCount: refunded.length,
    // Gross = what paid seats were charged (host price), including the ones later refunded.
    grossAmount: toMajor(collectedMinor + refunded.reduce((t, p) => t + p.amountMinor, 0)),
    refundedAmount: toMajor(refunded.reduce((t, p) => t + p.amountMinor, 0)),
    chumFeeAmount: toMajor(feeMinor),
    chumFeePercent: env.payments.platformFeePercent,
    netAmount: toMajor(collectedMinor - feeMinor),
    amounts: { paid: toMajor(by.paid), upcoming: toMajor(by.upcoming), onHold: toMajor(by.on_hold), noAccount: toMajor(by.no_account) },
    status,
    // When the not-yet-paid part is due. null while on hold or with no account.
    releaseAt: status === 'upcoming' ? maxDate(states.filter((x) => x.s === 'upcoming').map((x) => x.p.payoutHoldUntil)) : null,
    releasedAt: paidRows.length
      ? maxDate(paidRows.map((p) => p.adminRelease?.at ?? (p.payoutAccountId ? p.payoutHoldUntil : h.revenue?.payoutSettledAt)))
      : null,
    onHoldReason: status === 'on_hold' ? (ctx.paused ? 'paused' : 'under_review') : null,
    payoutTo: account
      ? { bankName: account.settlement?.bankName ?? null, accountLast4: account.settlement?.accountLast4 ?? null }
      : null,
    transferRef: captured.map((p) => p.payoutTransferId).filter(Boolean).pop() ?? null,
  };
};

/** Everything both endpoints need for one host. */
const loadHost = async (userId, hotspotFilter = {}) => {
  const now = new Date();
  const hotspots = await Hotspot.find({ hostUserId: userId, 'pricing.mode': 'paid', ...hotspotFilter })
    .select('name coverKey startsAt endsAt status revenue')
    .lean();
  if (!hotspots.length) return { now, rows: [] };
  const [payments, accounts, paused] = await Promise.all([
    Payment.find({ hotspot: { $in: hotspots.map((h) => h._id) }, status: { $in: ['captured', 'refunded'] } })
      .select('hotspot status amountMinor payoutAccountId payoutHoldUntil payoutTransferId reportHold adminRelease capturedAt')
      .sort({ capturedAt: 1 })
      .lean(),
    HostPayoutAccount.find({ userId }).select('accountId settlement').lean(),
    HostPayoutAccount.exists({ userId, 'adminPause.at': { $ne: null } }),
  ]);
  const ctx = { now, paused: Boolean(paused), accounts: new Map(accounts.filter((a) => a.accountId).map((a) => [a.accountId, a])) };
  const byHotspot = new Map();
  for (const p of payments) {
    const k = String(p.hotspot);
    if (!byHotspot.has(k)) byHotspot.set(k, []);
    byHotspot.get(k).push(p);
  }
  const rows = hotspots
    .filter((h) => byHotspot.has(String(h._id)))
    .map((h) => summarise(h, byHotspot.get(String(h._id)), ctx))
    .sort((a, b) => new Date(b.endsAt ?? b.startsAt ?? 0) - new Date(a.endsAt ?? a.startsAt ?? 0));
  return { now, rows };
};

/** GET /hotspots/me/payouts */
export const listMyPayouts = asyncHandler(async (req, res) => {
  const status = String(req.query.status ?? 'all');
  if (!STATUSES.includes(status)) {
    throw new ApiError(400, `status must be ${STATUSES.join(', ')}`, undefined, 'VALIDATION_FAILED');
  }
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const { rows } = await loadHost(req.user.id);

  const sum = (k) => toMajor(rows.reduce((t, r) => t + Math.round(r.amounts[k] * 100), 0));
  const summary = {
    total: toMajor(rows.reduce((t, r) => t + Math.round(r.netAmount * 100), 0)),
    paid: sum('paid'),
    // Money with the platform waiting for a payout account is still coming.
    upcoming: toMajor(Math.round(sum('upcoming') * 100) + Math.round(sum('noAccount') * 100)),
    onHold: sum('onHold'),
    hotspots: rows.length,
    holdHours: payoutDelayHours(),
  };
  const matches = status === 'all' ? rows : rows.filter((r) => (status === 'upcoming' ? ['upcoming', 'no_account'].includes(r.status) : r.status === status));
  res.status(200).json({
    success: true,
    data: { summary, items: matches.slice((page - 1) * limit, page * limit) },
    meta: { page, limit, total: matches.length, pages: Math.ceil(matches.length / limit), status },
  });
});

/** GET /hotspots/me/payouts/{hotspotId} */
export const getMyPayout = asyncHandler(async (req, res) => {
  const { hotspotId } = req.params;
  if (!mongoose.isValidObjectId(hotspotId)) throw new ApiError(404, 'Hotspot not found', undefined, 'HOTSPOT_NOT_FOUND');
  const { rows } = await loadHost(req.user.id, { _id: hotspotId });
  const row = rows[0];
  if (!row) throw new ApiError(404, 'No payout for this hotspot', undefined, 'PAYOUT_NOT_FOUND');

  const ended = { step: 'ended', label: row.cancelled ? 'Hotspot cancelled' : 'Hotspot ended', at: row.endsAt, done: !row.endsAt || new Date(row.endsAt) <= new Date() };
  if (row.status === 'refunded') {
    const timeline = [ended, { step: 'refunded', label: 'Everyone was refunded, nothing to pay out', at: null, done: true }];
    return res.status(200).json({ success: true, data: { ...row, timeline } });
  }
  const timeline = [
    { step: 'ended', label: row.cancelled ? 'Hotspot cancelled' : 'Hotspot ended', at: row.endsAt, done: !row.endsAt || new Date(row.endsAt) <= new Date() },
    { step: 'held', label: `Held for ${payoutDelayHours()} hours`, at: null, done: row.status === 'paid' },
    row.status === 'on_hold'
      ? { step: 'on_hold', label: row.onHoldReason === 'paused' ? 'Payouts paused by Chum' : 'On hold while a report is reviewed', at: null, done: false }
      : row.status === 'no_account'
        ? { step: 'no_account', label: 'Add a payout account to get paid', at: null, done: false }
        : { step: 'paid', label: 'Paid out', at: row.status === 'paid' ? row.releasedAt : row.releaseAt, done: row.status === 'paid' },
  ];
  res.status(200).json({ success: true, data: { ...row, timeline } });
});

export const _test = { summarise, payStatus };
