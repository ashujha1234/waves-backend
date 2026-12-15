import { Payment } from '../models/payment.model.js';

/**
 * Edit Hotspot's lock — ruled 1 Oct 2026 (option A).
 *
 * Once anybody has joined, the three things people said yes to are frozen:
 * the **price**, the **date & time**, and the **location**. Title, description,
 * cover, spots (never below `joinedCount`), visibility, tags, requirements and
 * the host note stay editable. A host who needs a different day or place cancels
 * (which refunds everybody) and duplicates.
 *
 * This is the one rule. It replaced an older, narrower check that locked only the
 * date and only once a payment had been captured — two rules that disagreed about
 * when the screen should grey a field out. "Joined" here means `joinedCount > 0`,
 * which counts held (`reserved`) seats as well as confirmed ones: somebody
 * approved and on their way to paying agreed to the same price, day and place.
 *
 * One addition keeps the money safe: a hotspot with a **captured, unrefunded
 * payment** is locked too even if `joinedCount` has fallen back to zero — the
 * attendee who left after the refund cutoff. Their host share is held on the
 * linked account until `endsAt + PAYOUT_DELAY_HOURS`, written onto the transfer at
 * payment time, so moving the date would release it before the event.
 *
 * Drafts are never locked: nobody can have joined one.
 */
export const LOCKABLE_GROUPS = ['pricing', 'schedule', 'location'];

const REASON = (n) =>
  `${n} ${n === 1 ? 'person has' : 'people have'} already joined, so the price, date & time and location can no longer be changed. Cancel the hotspot and duplicate it for a bigger change.`;

/**
 * The `editLocks` block on the host's view of a hotspot, so the Edit screen
 * greys the right fields before anybody taps Save.
 *
 * `hasCapturedPayment` is passed in (see `capturedPaymentHotspotIds`) so a list
 * of cards costs one query, not one per card.
 */
export const editLockState = (hotspot, { hasCapturedPayment = false } = {}) => {
  const joinedCount = hotspot.joinedCount ?? 0;
  const locked = hotspot.status !== 'draft' && (joinedCount > 0 || Boolean(hasCapturedPayment));

  return {
    locked,
    lockedFields: locked ? [...LOCKABLE_GROUPS] : [],
    reason: locked
      ? joinedCount > 0
        ? REASON(joinedCount)
        : 'Somebody has already paid for this hotspot, so the price, date & time and location can no longer be changed.'
      : null,
    joinedCount,
  };
};

/** Which of these hotspots hold a captured, unrefunded payment — one query for a page. */
export const capturedPaymentHotspotIds = async (hotspotIds) => {
  if (!hotspotIds.length) return new Set();
  const ids = await Payment.distinct('hotspot', { hotspot: { $in: hotspotIds }, status: 'captured' });
  return new Set(ids.map(String));
};

export const hasCapturedPayment = async (hotspotId) =>
  Boolean(await Payment.exists({ hotspot: hotspotId, status: 'captured' }));

const sameNumber = (a, b) => Number(a ?? 0) === Number(b ?? 0);
const sameText = (a, b) => (a ?? '') === (b ?? '');
const sameInstant = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return new Date(a).getTime() === new Date(b).getTime();
};

/**
 * Which locked groups this PATCH body would actually change.
 *
 * Compared against the stored values, not tested for presence: the Edit screen
 * re-sends the whole form, greyed fields included, and a Save that only touched
 * the title must not fail because the unchanged price rode along with it.
 *
 * `body` is the validated body — schedule already resolved to `startsAt` /
 * `endsAt`, pricing defaults (`mode: 'free'`, `currency: 'INR'`) already applied
 * by zod, so a partial pricing object is compared field by field on what the
 * client actually means.
 */
export const attemptedLockedFields = (hotspot, body) => {
  const attempted = [];

  if (body.pricing) {
    const p = body.pricing;
    const stored = hotspot.pricing ?? {};
    const changed =
      (p.mode !== undefined && p.mode !== (stored.mode ?? 'free')) ||
      (p.currency !== undefined && p.currency !== (stored.currency ?? 'INR')) ||
      // A free hotspot carries totalCost 0 either way; only a paid one's figure matters.
      ((p.mode ?? stored.mode) === 'paid' && p.totalCost !== undefined && !sameNumber(p.totalCost, stored.totalCost));
    if (changed) attempted.push('pricing');
  }
  // Moving a paid hotspot to another payout account is not a price change and stays editable.

  if (
    (body.startsAt !== undefined && !sameInstant(body.startsAt, hotspot.startsAt)) ||
    (body.endsAt !== undefined && !sameInstant(body.endsAt, hotspot.endsAt))
  ) {
    attempted.push('schedule');
  }

  if (body.location) {
    const l = body.location;
    const stored = hotspot.location ?? {};
    const [lng, lat] = stored.point?.coordinates ?? [];
    const changed =
      (l.name !== undefined && !sameText(l.name, stored.name)) ||
      (l.addressNote !== undefined && !sameText(l.addressNote, stored.addressNote)) ||
      (l.city !== undefined && !sameText(l.city, stored.city)) ||
      (l.locationType !== undefined && l.locationType !== (stored.locationType ?? 'public_place')) ||
      (l.lat !== undefined && !sameNumber(l.lat, lat)) ||
      (l.lng !== undefined && !sameNumber(l.lng, lng));
    if (changed) attempted.push('location');
  }

  return attempted;
};
