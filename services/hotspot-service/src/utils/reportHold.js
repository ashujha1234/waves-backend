import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HotspotReport, onReportSaved } from '../models/hotspotReport.model.js';
import { Payment } from '../models/payment.model.js';
import { gatewayFor } from '../services/gateways/index.js';
import { logger } from './logger.js';
import { consoleSettings, payoutDelayHours } from './consoleSettings.js';

/**
 * Payout hold for reports (decided 5 Dec 2026).
 *
 *   - Any report on a hotspot (open or in review) holds the host's payout for
 *     every captured payment on it, whatever the reason or severity.
 *   - The hold stays until every report on that hotspot is closed (dismissed,
 *     resolved or actioned).
 *   - Then the payout goes back to its normal release time. If that time has
 *     already passed, it is released at once.
 *
 * How: the host's share already sits in their Razorpay linked account "on hold"
 * until `payoutHoldUntil`. A report changes the hold to "no release date"
 * (PATCH /transfers/:id on_hold=1). Closing the last report puts the original
 * date back, or releases now (on_hold=0).
 *
 * Money already released before the report came (payoutHoldUntil in the past)
 * cannot be held: it is in the host's bank. Platform-held money (host has no
 * linked account) is held by blocking the host's "mark settled" instead.
 *
 * Runs after every report save (see onReportSaved below) and on a timer that
 * retries anything Razorpay did not confirm and picks up payments captured
 * after the report.
 */

const now = () => new Date();

const hasActiveReport = (hotspotId) =>
  HotspotReport.exists({ hotspot: hotspotId, status: { $in: ACTIVE_REPORT_STATUSES } }).then(Boolean);

const gatewayHold = (payment, opts) => {
  const gateway = gatewayFor(payment.provider);
  if (typeof gateway.setTransferHold !== 'function') throw new Error(`${payment.provider} cannot hold a transfer`);
  return gateway.setTransferHold({ payment, ...opts });
};

const fallbackRelease = (hotspot) => {
  const end = hotspot?.endsAt ? new Date(hotspot.endsAt).getTime() : Date.now();
  return new Date(end + payoutDelayHours() * 3600_000);
};

/** AD-7: payouts to this host paused by an admin (any of their payout accounts). */
export const isHostPaused = async (userId) =>
  Boolean(userId) && Boolean(await HostPayoutAccount.exists({ userId, 'adminPause.at': { $ne: null } }));

const isSimulated = (p) => String(p.providerPaymentId ?? '').startsWith('pay_LOCAL') || String(p.payoutTransferId ?? '').startsWith('trf_LOCAL');

const doSync = async (hotspotId) => {
  const at = now();
  const out = { active: false, held: 0, pending: 0, released: 0, restored: 0, failed: 0, missed: 0 };

  // A refund reversed the transfer: nothing left to hold.
  await Payment.updateMany(
    { hotspot: hotspotId, status: { $ne: 'captured' }, 'reportHold.active': true },
    { $set: { 'reportHold.active': false, 'reportHold.state': null, 'reportHold.error': null, 'reportHold.releasedAt': at } }
  );

  // Console setting "Hold payments when reported" (AD-6). Off: no new holds,
  // and holds already in place are lifted as if the reports were closed.
  const hotspot = await Hotspot.findById(hotspotId).select('endsAt revenue hostUserId').lean();
  // AD-7: an admin paused this host's payouts (Payout accounts page) - same hold.
  out.paused = await isHostPaused(hotspot?.hostUserId);
  out.active = out.paused || ((await hasActiveReport(hotspotId)) && (await consoleSettings()).autoHoldOnReport !== false);

  if (out.active) {
    // Platform-held money (no linked account): nothing at Razorpay to change,
    // the host's "mark settled" is blocked instead. Marked so the console and
    // the summaries read the same "on hold".
    if (hotspot?.revenue?.payoutStatus !== 'settled') {
      const r = await Payment.updateMany(
        { hotspot: hotspotId, status: 'captured', payoutAccountId: null, 'reportHold.active': { $ne: true } },
        { $set: { 'reportHold.active': true, 'reportHold.since': at, 'reportHold.state': 'held', 'reportHold.error': null, 'reportHold.releasedAt': null } }
      );
      out.held += r.modifiedCount ?? 0;
    }
    const rows = await Payment.find({
      hotspot: hotspotId,
      status: 'captured',
      payoutAccountId: { $ne: null },
      $or: [
        // Not confirmed yet, or a release that failed: (re)hold.
        { 'reportHold.active': true, 'reportHold.state': { $ne: 'held' } },
        // Not held yet and not released yet.
        { 'reportHold.active': { $ne: true }, $or: [{ payoutHoldUntil: { $gt: at } }, { payoutHoldUntil: null }] },
      ],
    });
    for (const p of rows) {
      const since = p.reportHold?.since ?? at;
      // Never confirmed, and the normal release time has passed: Razorpay has
      // most likely released it already. Stop trying and say so in the log.
      if (p.reportHold?.active && p.reportHold?.state === 'pending' && p.payoutHoldUntil && p.payoutHoldUntil <= at) {
        p.reportHold = { active: false, since: null, state: null, error: `missed: released before the hold was confirmed (${p.reportHold.error ?? ''})`.slice(0, 300), attempts: p.reportHold.attempts, releasedAt: at };
        await p.save();
        out.missed++;
        logger.warn(`Report hold missed for payment ${p._id} (hotspot ${hotspotId})`);
        continue;
      }
      try {
        await gatewayHold(p, { onHold: true });
        p.reportHold = { active: true, since, state: 'held', error: null, attempts: (p.reportHold?.attempts ?? 0) + 1, releasedAt: null };
        out.held++;
      } catch (error) {
        p.reportHold = { active: true, since, state: 'pending', error: String(error.message).slice(0, 300), attempts: (p.reportHold?.attempts ?? 0) + 1, releasedAt: null };
        out.pending++;
        logger.warn(`Report hold not confirmed for payment ${p._id}: ${error.message}`);
      }
      await p.save();
    }
    return out;
  }

  // No active report: put every held payment back.
  const platform = await Payment.updateMany(
    { hotspot: hotspotId, status: 'captured', payoutAccountId: null, 'reportHold.active': true },
    { $set: { 'reportHold.active': false, 'reportHold.state': null, 'reportHold.error': null, 'reportHold.releasedAt': at } }
  );
  out.released += platform.modifiedCount ?? 0;
  const rows = await Payment.find({ hotspot: hotspotId, status: 'captured', payoutAccountId: { $ne: null }, 'reportHold.active': true });
  for (const p of rows) {
    const until = p.payoutHoldUntil ?? fallbackRelease(hotspot);
    const releaseNow = until <= at;
    try {
      // No real transfer to change (id never arrived): the original hold at
      // Razorpay was never touched, so there is nothing to put back.
      if (p.payoutTransferId || isSimulated(p)) {
        await gatewayHold(p, releaseNow ? { onHold: false } : { onHold: true, until });
      }
      if (releaseNow) {
        p.payoutHoldUntil = at;
        out.released++;
      } else {
        if (!p.payoutHoldUntil) p.payoutHoldUntil = until;
        out.restored++;
      }
      p.reportHold = { active: false, since: null, state: null, error: null, attempts: 0, releasedAt: at };
    } catch (error) {
      p.reportHold = { active: true, since: p.reportHold?.since ?? null, state: 'releasing', error: String(error.message).slice(0, 300), attempts: (p.reportHold?.attempts ?? 0) + 1, releasedAt: null };
      out.failed++;
      logger.warn(`Report hold release not confirmed for payment ${p._id}: ${error.message}`);
    }
    await p.save();
  }
  return out;
};

// One sync at a time per hotspot, so two saves in a row cannot race.
const chains = new Map();
export const syncReportHold = (hotspotId) => {
  if (!hotspotId || !mongoose.isValidObjectId(hotspotId)) return Promise.resolve(null);
  const key = String(hotspotId);
  const id = new mongoose.Types.ObjectId(key);
  const chain = (chains.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => doSync(id))
    .catch((error) => {
      logger.warn(`Report hold sync failed for hotspot ${key}: ${error.message}`);
      return null;
    });
  chains.set(key, chain);
  chain.finally(() => {
    if (chains.get(key) === chain) chains.delete(key);
  });
  return chain;
};

// Every report save: hold or release in the background (never slows the reply).
onReportSaved((hotspotId) => {
  syncReportHold(hotspotId);
});

/** Timer pass: retries + payments captured after the report came. */
export const sweepReportHolds = async () => {
  const [a, b] = await Promise.all([
    HotspotReport.distinct('hotspot', { status: { $in: ACTIVE_REPORT_STATUSES } }),
    Payment.distinct('hotspot', { 'reportHold.active': true }),
  ]);
  const pausedHosts = await HostPayoutAccount.distinct('userId', { 'adminPause.at': { $ne: null } });
  const c = pausedHosts.length ? await Hotspot.distinct('_id', { hostUserId: { $in: pausedHosts }, 'revenue.payoutStatus': { $ne: 'settled' }, 'pricing.mode': 'paid' }) : [];
  const ids = [...new Set([...a, ...b, ...c].map(String))];
  let changed = 0;
  for (const id of ids) {
    const r = await syncReportHold(id);
    if (r) changed += r.held + r.released + r.restored + r.missed;
  }
  return { hotspots: ids.length, changed };
};

export const startReportHoldSweeper = ({ intervalSeconds }) => {
  if (!intervalSeconds) {
    logger.info('Report hold sweeper disabled (REPORT_HOLD_SWEEP_SECONDS=0)');
    return () => {};
  }
  const tick = async () => {
    try {
      const { changed } = await sweepReportHolds();
      if (changed) logger.info(`Report holds: ${changed} payment(s) changed`);
    } catch (error) {
      logger.warn('Report hold sweep failed:', error.message);
    }
  };
  const handle = setInterval(tick, intervalSeconds * 1000);
  handle.unref?.();
  logger.info(`Report hold sweeper running every ${intervalSeconds}s`);
  return () => clearInterval(handle);
};

/**
 * Console view per hotspot: money held because of reports.
 * Map hotspotId -> { heldMinor, seats, pending, since }
 */
export const reportHoldFor = async (hotspotIds) => {
  if (!hotspotIds.length) return new Map();
  const rows = await Payment.aggregate([
    { $match: { hotspot: { $in: hotspotIds }, status: 'captured', 'reportHold.active': true } },
    {
      $group: {
        _id: '$hotspot',
        heldMinor: { $sum: '$amountMinor' },
        seats: { $sum: 1 },
        pending: { $sum: { $cond: [{ $eq: ['$reportHold.state', 'held'] }, 0, 1] } },
        since: { $min: '$reportHold.since' },
        releaseAt: { $max: '$payoutHoldUntil' },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
};

/** True while a report keeps this hotspot's payout on hold. */
export const payoutBlockedByReport = (hotspotId) => hasActiveReport(hotspotId);

/** Why this hotspot's payout is held by Chum: 'paused' (admin), 'report', or null. */
export const payoutBlock = async (hotspot) => {
  if (await isHostPaused(hotspot.hostUserId)) return 'paused';
  if (await hasActiveReport(hotspot._id)) return 'report';
  return null;
};
