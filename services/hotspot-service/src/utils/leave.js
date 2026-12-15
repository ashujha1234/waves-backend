import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { notify } from '../services/notification.client.js';

import { notifyOpenInvites } from './holds.js';
import { refundParticipant } from './refunds.js';
import { fillFromWaitlist } from './seating.js';
import { bumpAndRescore } from './trending.js';
import { hotspotChanged } from '../services/chat.client.js';

/**
 * Somebody giving up their place — `DELETE /hotspots/{id}/join`, and the same
 * thing done on their behalf when they delete their account
 * (`POST /internal/users/{userId}/account-deleted`).
 *
 * Moved out of the controller so both paths run one sequence: refund per the
 * leave policy (full price before the cutoff frozen on the seat, nothing after),
 * remove the row, give the seat back, offer it to the waitlist, tell the host.
 *
 * Returns `{ ok: false, why: 'provider_error' }` without changing anything when
 * the provider refuses the refund — the participant row is the only record of
 * who is owed what, so it must survive a failed refund. The caller decides how
 * to report that (account deletion reports it and refuses to finish).
 *
 * `keepOnRefundFailure` is the leave route's choice instead: the person still
 * leaves, and the row is kept as `left` rather than deleted, with
 * `payment.status` still `paid`. That row is what keeps the record of who is
 * owed what — `retryFailedRefunds` (by the host, or on its timer) finds it
 * through the failed ledger entry and finishes the refund. Refusing the leave
 * outright left people unable either to go or to get their money back.
 */
const releaseSeatImpl = async (hotspot, participant, { actorId, keepOnRefundFailure = false } = {}) => {
  const refund = await refundParticipant(hotspot, participant, {
    reason: 'left',
    actorId: actorId ?? participant.userId,
  });

  const refundFailed = refund.why === 'provider_error';
  if (refundFailed && !keepOnRefundFailure) return { ok: false, why: 'provider_error', refund };

  // `new: false` on the update, so `removed` reads as the row was — the status
  // checks below are about the seat this person held, not the `left` it became.
  const removed = refundFailed
    ? await Participant.findOneAndUpdate(
        { _id: participant._id },
        { $set: { status: 'left', waitlistPosition: null, 'payment.holdExpiresAt': null } },
        { new: false }
      )
    : await Participant.findOneAndDelete({ _id: participant._id });
  if (!removed) return { ok: false, why: 'not_found', refund };

  /**
   * Leaving the waitlist frees nothing, so nothing is given back.
   *
   * Without this check, someone abandoning a queue they were never in a spot for
   * would decrement `joinedCount` and hand the hotspot a phantom free place.
   */
  if (removed.status === 'waitlist') return { ok: true, removed, refund, promoted: [], waitlistOnly: true };

  // `left` / `expired` rows hold no seat either.
  if (!['going', 'reserved'].includes(removed.status)) {
    return { ok: true, removed, refund, promoted: [], waitlistOnly: false };
  }

  await Hotspot.updateOne({ _id: hotspot._id }, bumpAndRescore('joinedCount', -1));

  /**
   * The freed spot goes to whoever has waited longest — on a paid hotspot as a
   * 6-hour hold, exactly like an approval. See `fillFromWaitlist`.
   */
  const promoted = await fillFromWaitlist(hotspot._id);

  /**
   * A seat freed by somebody leaving is the same seat a lapsed hold frees, so the
   * same people hear about it — unless the waitlist already took it.
   */
  if (!promoted.length) {
    notify({
      userId: hotspot.hostUserId,
      type: 'hotspot_spots_reopened',
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
      deepLink: `/hotspots/${hotspot._id}/requests`,
      groupKey: `hotspot_spots_reopened:${hotspot._id}`,
    });
    await notifyOpenInvites(hotspot._id, hotspot);
  }

  return { ok: true, removed, refund, promoted, waitlistOnly: false };
};

/**
 * Chat slice 8: after the seat change, the hotspot's group chat is told to
 * look again (services/chat.client.js) — fire and forget.
 */
export const releaseSeat = async (...args) => {
  const result = await releaseSeatImpl(...args);
  hotspotChanged(args[0]?._id, 'left');
  return result;
};
