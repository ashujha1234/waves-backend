import { Hotspot } from '../models/hotspot.model.js';
import { HotspotInvite } from '../models/hotspotInvite.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { Participant } from '../models/participant.model.js';

import { notify } from '../services/notification.client.js';
import { logger } from './logger.js';
import { fillFromWaitlist } from './seating.js';
import { rescoreOnly } from './trending.js';
import { hotspotChanged } from '../services/chat.client.js';

/**
 * Giving back seats whose hold has run out.
 *
 * Two mechanisms, and both are needed. `releaseExpiredHolds` is called at read
 * time for a single hotspot, so `spotsLeft` is never stale for the person
 * looking at it. `sweepExpiredHolds` runs on a timer across every hotspot, so
 * rows resolve even for hotspots nobody is currently reading.
 *
 * With only the sweeper there is a window where a screen shows 0 spots while
 * four are actually free. With only the read filter, a hotspot nobody opens
 * accumulates permanent maybes on the host's list. This is the same shape
 * feed-service uses for story expiry — TTL, sweeper, read filter — and copying
 * it beats inventing a fourth approach.
 */

/**
 * Expires the lapsed holds on one hotspot and returns how many seats came back.
 *
 * The update is filtered on `status: 'reserved'` as well as the deadline, so two
 * concurrent readers cannot both expire the same row and decrement the count
 * twice. `modifiedCount` is the number that actually changed, not the number
 * that matched.
 */
/**
 * Tells anybody holding an unopened invite that a spot came back.
 *
 * They are the only people who can take it in a single tap — an invite is the
 * host's approval, already given, so accepting needs nobody else. Somebody with a
 * pending *request* is deliberately not told: their way in runs through the host,
 * and "a spot opened" would promise a decision the host has not made.
 *
 * Fire and forget, like every other notification here. A seat coming back must
 * not depend on a notification service being up.
 */
export const notifyOpenInvites = async (hotspotId, hotspot) => {
  const open = await HotspotInvite.find({ hotspot: hotspotId, status: 'sent' }).select('invitedUserId');
  for (const invite of open) {
    notify({
      userId: invite.invitedUserId,
      type: 'hotspot_spot_reopened_invitee',
      subject: { kind: 'hotspot', id: String(hotspotId), preview: hotspot?.name },
      deepLink: `/hotspots/${hotspotId}`,
      groupKey: `hotspot_spot_reopened_invitee:${hotspotId}`,
    });
  }
};

const releaseExpiredHoldsImpl = async (hotspotId, { notifyHolders = true } = {}) => {
  const now = new Date();

  const lapsed = await Participant.find({
    hotspot: hotspotId,
    status: 'reserved',
    'payment.holdExpiresAt': { $lte: now },
  }).select('_id userId');

  if (!lapsed.length) return 0;

  const result = await Participant.updateMany(
    { _id: { $in: lapsed.map((p) => p._id) }, status: 'reserved' },
    { $set: { status: 'expired', waitlistPosition: null, 'payment.holdExpiresAt': null } }
  );

  const freed = result.modifiedCount;
  if (!freed) return 0;

  /**
   * The request that produced the seat expires with it.
   *
   * Only rows still sitting at `approved` are touched — a request the person
   * re-sent (back to `pending`) or withdrew must not be dragged backwards by a
   * sweep of the seat it used to have. `decidedAt` is deliberately left alone:
   * the host's approval happened, and the timeline still prints it.
   */
  await JoinRequest.updateMany(
    { hotspot: hotspotId, userId: { $in: lapsed.map((p) => p.userId) }, status: 'approved' },
    { $set: { status: 'expired' } }
  );

  const hotspot = await Hotspot.findOneAndUpdate(
    { _id: hotspotId },
    [
      // Clamped at zero. A count that has already drifted low should not be
      // driven negative by a correction.
      { $set: { joinedCount: { $max: [0, { $subtract: ['$joinedCount', freed] }] } } },
      ...rescoreOnly(),
    ],
    { new: true }
  );

  /**
   * The waitlist gets first call on what came back, with the same 6-hour hold.
   * Only what is left over is worth telling the host or open invitees about.
   */
  const promoted = await fillFromWaitlist(hotspotId);
  const stillFree = freed - promoted.length;

  if (notifyHolders) {
    for (const p of lapsed) {
      notify({
        userId: p.userId,
        type: 'hotspot_hold_expired',
        subject: { kind: 'hotspot', id: String(hotspotId), preview: hotspot?.name },
        deepLink: `/hotspots/${hotspotId}`,
      });
    }

    /**
     * The host is told too, but only when somebody is waiting.
     *
     * A seat coming back is not news on its own; a seat coming back while five
     * people are queued is something only the host can act on. Auto-approving
     * them would be wrong — the host has had those five in front of them and not
     * said yes.
     */
    if (stillFree > 0 && hotspot?.joinPolicy?.pendingRequestCount > 0) {
      notify({
        userId: hotspot.hostUserId,
        type: 'hotspot_spots_reopened',
        subject: { kind: 'hotspot', id: String(hotspotId), preview: hotspot.name },
        deepLink: `/hotspots/${hotspotId}/requests`,
        groupKey: `hotspot_spots_reopened:${hotspotId}`,
      });
    }

    if (stillFree > 0) await notifyOpenInvites(hotspotId, hotspot);
  }

  return freed;
};

/**
 * Warns people whose hold is about to lapse.
 *
 * Taking a seat back from somebody who was never told there was a clock is the
 * kind of thing people uninstall an app over. `reminderSentAt` is set in the
 * same update that selects the row, so a sweep running twice does not send two.
 */
const sendHoldReminders = async (withinMs) => {
  const cutoff = new Date(Date.now() + withinMs);

  const due = await Participant.find({
    status: 'reserved',
    'payment.holdExpiresAt': { $gt: new Date(), $lte: cutoff },
    'payment.reminderSentAt': null,
  })
    .select('_id userId hotspot payment.holdExpiresAt')
    .limit(500);

  if (!due.length) return 0;

  const claimed = await Participant.updateMany(
    { _id: { $in: due.map((p) => p._id) }, 'payment.reminderSentAt': null },
    { $set: { 'payment.reminderSentAt': new Date() } }
  );

  if (!claimed.modifiedCount) return 0;

  const hotspots = await Hotspot.find({ _id: { $in: due.map((p) => p.hotspot) } }).select('name');
  const names = new Map(hotspots.map((h) => [String(h._id), h.name]));

  for (const p of due) {
    notify({
      userId: p.userId,
      type: 'hotspot_hold_expiring',
      subject: { kind: 'hotspot', id: String(p.hotspot), preview: names.get(String(p.hotspot)) },
      deepLink: `/hotspots/${p.hotspot}`,
    });
  }

  return due.length;
};

/**
 * One pass over every hotspot holding a lapsed seat.
 *
 * Grouped by hotspot rather than expired row by row, because the count on the
 * hotspot has to move by the right amount in one write — decrementing once per
 * participant would be a write per person and a chance to lose one.
 */
export const sweepExpiredHolds = async ({ reminderMs = 0 } = {}) => {
  const hotspotIds = await Participant.distinct('hotspot', {
    status: 'reserved',
    'payment.holdExpiresAt': { $lte: new Date() },
  });

  let freed = 0;
  for (const id of hotspotIds) {
    // Sequential on purpose: this runs on a timer with no one waiting, and a
    // burst of parallel writes against the same collection buys nothing.
    // eslint-disable-next-line no-await-in-loop
    freed += await releaseExpiredHolds(id);
  }

  const reminded = reminderMs ? await sendHoldReminders(reminderMs) : 0;
  return { hotspots: hotspotIds.length, freed, reminded };
};

/**
 * How long is left on a hold, in whole seconds.
 *
 * On the response rather than left to the client, because the client's clock is
 * not the one the deadline was set by. A phone a few minutes fast turns
 * `holdExpiresAt − Date.now()` into a countdown that hits zero while the seat is
 * still live, or — worse — one that is still ticking after the sweeper has given
 * the seat away. Sending the remaining time computed against the server's own
 * clock means the first frame the screen draws is correct, and the client only
 * has to decrement from there.
 *
 * Clamped at zero rather than going negative: a lapsed hold is "0 left", and a
 * screen formatting −412 seconds prints something nobody should see.
 */
export const holdSecondsRemaining = (holdExpiresAt, now = Date.now()) => {
  if (!holdExpiresAt) return null;
  const ms = new Date(holdExpiresAt).getTime() - now;
  return Math.max(0, Math.floor(ms / 1000));
};

/**
 * Starts the timer. Returns a stop function, so tests and a graceful shutdown
 * can turn it off rather than leaving a handle keeping the process alive.
 */
export const startHoldSweeper = ({ intervalSeconds, reminderHours }) => {
  if (!intervalSeconds) {
    logger.info('Hold sweeper disabled (HOLD_SWEEP_INTERVAL_SECONDS=0)');
    return () => {};
  }

  const reminderMs = reminderHours * 3600_000;

  const tick = async () => {
    try {
      const { hotspots, freed, reminded } = await sweepExpiredHolds({ reminderMs });
      if (freed || reminded) {
        logger.info(`Holds swept: ${freed} seat(s) freed across ${hotspots} hotspot(s), ${reminded} reminded`);
      }
    } catch (error) {
      // A failed sweep must not kill the timer — the next one will pick up
      // whatever this one missed.
      logger.warn('Hold sweep failed:', error.message);
    }
  };

  const handle = setInterval(tick, intervalSeconds * 1000);
  // Do not hold the event loop open on account of the sweeper.
  handle.unref?.();

  logger.info(`Hold sweeper running every ${intervalSeconds}s`);
  return () => clearInterval(handle);
};

/**
 * Chat slice 8: after the seat change, the hotspot's group chat is told to
 * look again (services/chat.client.js) — fire and forget.
 */
export const releaseExpiredHolds = async (...args) => {
  const result = await releaseExpiredHoldsImpl(...args);
  // Called on every hotspot read: only worth a call when a seat was freed.
  if (result) hotspotChanged(args[0]?._id ?? args[0], 'hold_expired');
  return result;
};
