import { env } from '../config/env.js';
import { holdWindow } from './seating.js';
import { feeBreakdown, refundBreakdown } from './fees.js';
import { holdSecondsRemaining } from './holds.js';

/**
 * Where one person stands on one hotspot, as the attendee's own screens render it.
 *
 * Two screens ask this question and they must not answer it differently: the
 * Joined Hotspots list (screen 79, one row per hotspot) and the Request Status
 * screen (screen 75, one hotspot in full). The list previously had no answer at
 * all — it filtered on `status: 'going'` and so could only ever show "Confirmed",
 * which is why a payment due, a pending request and a finished hotspot were all
 * invisible on it.
 *
 * Deliberately returns the **chip and the button** as data rather than just a
 * status string. The design gives five chips and four buttons, and the mapping
 * between them is not derivable from the status alone — `payment_due` and
 * `awaiting_host` are both "waiting", but one has a Pay button and the other has
 * nothing to tap. Encoding it once here beats three clients each getting a
 * different subset right.
 */

/**
 * The chip tones, kept separate from the state name.
 *
 * A client should not have to switch on eight state strings to pick a colour, and
 * the tones genuinely group: `good` for a place that is settled, `warn` for
 * anything with an outstanding action or clock, `bad` for a door that closed,
 * `neutral` for history.
 */
const CHIPS = {
  confirmed: { label: 'Confirmed', tone: 'good' },
  payment_due: { label: 'Payment due', tone: 'warn' },
  awaiting_host: { label: 'Awaiting', tone: 'warn' },
  waitlisted: { label: 'Waitlisted', tone: 'warn' },
  attended: { label: 'Attended', tone: 'neutral' },
  missed: { label: 'Missed', tone: 'neutral' },
  expired: { label: 'Hold expired', tone: 'bad' },
  declined: { label: 'Declined', tone: 'bad' },
  cancelled: { label: 'Cancelled by host', tone: 'bad' },
};

/**
 * Which chip row on screen 79 a hotspot belongs under.
 *
 * The design offers four — All, Upcoming, Requests, Past — and three states have
 * no obvious home among them: a declined request, a lapsed hold, and a waitlist
 * place on something that has not happened yet.
 *
 * `expired` and `declined` go under **Requests**, because that is what they are:
 * the outcome of having asked. Filing them under Past would hide a decision the
 * person may want to act on while the hotspot is still ahead of them, and
 * inventing a fifth chip the design does not have is worse than either.
 * `waitlisted` sits under Upcoming — it is a live position on a future thing.
 *
 * Once the hotspot is over there is nothing left to act on, so those requests
 * move to Past. Kept under Requests, last month's lapsed holds sat at the top of
 * the joined list, above tomorrow's confirmed seats.
 *
 * `attended` goes to Past only once the hotspot has ended. Being checked in means
 * you are there right now, and a hotspot you are standing at is not history. It
 * used to jump to Past the moment the host scanned you, so the event you were at
 * vanished from Upcoming halfway through. `missed` needs no such check because
 * it only exists after the end.
 */
export const bucketFor = (state, { hasEnded }) => {
  if (state === 'awaiting_host') return 'requests';
  if ((state === 'declined' || state === 'expired') && !hasEnded) return 'requests';
  if (hasEnded || state === 'missed' || state === 'cancelled') return 'past';
  return 'upcoming';
};

/**
 * Resolves the seat and the request into one answer, seat first.
 *
 * The ordering is the same rule the Request Status screen uses and it matters for
 * the same reason: an `approved` request whose hold has lapsed is not an approval
 * any more, and reading the request first would put a Pay button on a row for a
 * seat that had already gone back to the pool.
 */
export const attendeeState = (
  hotspot,
  { participant, request, refundPayment, peopleAhead, review, now = Date.now() } = {}
) => {
  const hasEnded = Boolean(hotspot.endsAt && hotspot.endsAt.getTime() < now);
  const isCancelled = hotspot.status === 'cancelled';

  const state = (() => {
    // A cancelled hotspot overrides everything below it. Whatever the viewer's
    // seat says, they are not going, and no other row state is useful to them.
    if (isCancelled) return 'cancelled';

    if (participant?.status === 'going') {
      if (participant.checkedInAt) return 'attended';
      // Ended, held a seat, never scanned in. Not the same as attending, and a
      // host correcting attendance afterwards is exactly why this is derived
      // from `checkedInAt` rather than stored.
      return hasEnded ? 'missed' : 'confirmed';
    }
    if (participant?.status === 'reserved') return 'payment_due';
    if (participant?.status === 'waitlist') return 'waitlisted';
    if (participant?.status === 'expired') return 'expired';

    if (request?.status === 'pending') return 'awaiting_host';
    if (request?.status === 'declined') return 'declined';
    // Normally the participant row above has already answered this; the request
    // carries it too for the case where that row was removed.
    if (request?.status === 'expired') return 'expired';
    // `withdrawn`, or a `left` participant row: they took themselves off, and the
    // row has nothing left to say. Callers drop these rather than render them.
    return null;
  })();

  if (!state) return null;

  const id = String(hotspot._id ?? hotspot.id);

  /**
   * Whether money is coming back, read from the Payment ledger.
   *
   * The participant's `payment.status` only turns `refunded` once the provider
   * accepted the call; a refund that failed on the way out puts the ledger back
   * to `captured`, and reading the participant alone reported "no refund" on
   * exactly the row whose owner most needs the Refund Status screen.
   */
  const hasRefund = Boolean(refundPayment?.refund?.requestedAt) || participant?.payment?.status === 'refunded';

  /**
   * What the Pay button has to say, which is the **total** and not the price.
   *
   * The design's button reads "Pay ₹204 Now" on a ₹200 hotspot — the processing
   * fee is charged on top, and a button offering ₹200 that opens a sheet asking
   * for ₹204 is the single most alarming thing this screen could do. `amountDue`
   * stays the price so nothing that reports what the host is owed shifts.
   */
  const due = feeBreakdown(
    participant?.payment?.amount ?? 0,
    participant?.payment?.currency ?? hotspot.pricing?.currency ?? 'INR'
  );

  /**
   * The button, as an intent plus the endpoint it targets.
   *
   * `endpoint` is here for the same reason it is on the Request Status response:
   * paying, showing a pass and re-asking are three different routes, and a client
   * hard-coding that mapping breaks when one of them moves.
   *
   * `recap` has no endpoint on purpose — the design's Recap button opens the
   * hotspot's own detail screen, where the review and the takings already live.
   * Inventing a `/recap` route to satisfy a label would be an endpoint with no
   * content of its own.
   */
  const nextAction = {
    confirmed: {
      kind: 'show_pass',
      label: 'Show pass',
      endpoint: `GET /hotspots/${id}/pass`,
      primary: true,
    },
    payment_due: {
      kind: 'pay',
      label: `Pay ${due.currency === 'INR' ? '₹' : ''}${due.total}`,
      endpoint: `POST /hotspots/${id}/payment/intent`,
      primary: true,
    },
    awaiting_host: { kind: 'view', label: 'View', endpoint: `GET /hotspots/${id}/requests/me`, primary: false },
    waitlisted: { kind: 'view', label: 'View', endpoint: `GET /hotspots/${id}`, primary: false },
    // Checked in but still running: the row is under Upcoming (see `bucketFor`),
    // and a recap of something still going on is not one yet.
    attended: hasEnded
      ? { kind: 'recap', label: 'Recap', endpoint: null, primary: false }
      : { kind: 'view', label: 'View', endpoint: `GET /hotspots/${id}`, primary: false },
    missed: { kind: 'recap', label: 'Recap', endpoint: null, primary: false },
    // Both dead ends offer the only move that exists. Re-asking after an expiry
    // is allowed; after a decline it answers 409, which is why only one of them
    // gets a request endpoint.
    // Once the hotspot is over there is nothing to ask again for — the row is
    // under Past (see `bucketFor`) and only opens the hotspot.
    expired: hasEnded
      ? { kind: 'view', label: 'View', endpoint: `GET /hotspots/${id}`, primary: false }
      : { kind: 'request', label: 'Ask again', endpoint: `POST /hotspots/${id}/requests`, primary: false },
    declined: { kind: 'none', label: 'Declined', endpoint: null, primary: false },
    // Paid and called off: the one thing left to look at is the refund. Same
    // intent and label as the Request Status screen's button.
    cancelled: hasRefund
      ? { kind: 'view_refund', label: 'Track refund', endpoint: `GET /hotspots/${id}/refund`, primary: false }
      : { kind: 'view', label: 'View', endpoint: `GET /hotspots/${id}`, primary: false },
  }[state];

  /**
   * The second line of the row, which is a different sentence in each state.
   *
   * Sent as parts rather than a finished string: the client formats dates in the
   * viewer's locale and timezone, and a server-rendered "Tomorrow, 10:00 AM"
   * would be wrong for anybody travelling. `kind` says which sentence to build.
   */
  const subtitle = {
    kind: {
      confirmed: 'when_where',
      payment_due: 'when_where',
      waitlisted: 'when_where',
      awaiting_host: 'requested_at',
      declined: 'requested_at',
      expired: 'hold_expired',
      attended: 'attended_at',
      missed: 'when_where',
      cancelled: 'when_where',
    }[state],
    startsAt: hotspot.startsAt ?? null,
    locationName: hotspot.location?.name ?? null,
    requestedAt: request?.createdAt ?? null,
    decidedAt: request?.decidedAt ?? null,
    holdExpiredAt: state === 'expired' ? (participant?.updatedAt ?? null) : null,
    attendedAt: participant?.checkedInAt ?? null,
    amountPaid: participant?.payment?.status === 'paid' ? participant.payment.amount : null,
    currency: participant?.payment?.currency ?? hotspot.pricing?.currency ?? 'INR',
  };

  return {
    state,
    chip: CHIPS[state],
    bucket: bucketFor(state, { hasEnded }),
    nextAction,
    subtitle,
    // Only present when there is a clock running, which is the one case a row
    // needs to re-render itself without a refetch.
    holdExpiresAt: state === 'payment_due' ? (participant?.payment?.holdExpiresAt ?? null) : null,
    /**
     * Seconds left, computed here rather than by the row.
     *
     * Same reason as on the Request Status screen: the deadline is meaningless
     * against a client clock that drifts, and this list is exactly where a row
     * sits on screen ticking down without a refetch.
     */
    holdSecondsRemaining:
      state === 'payment_due' ? holdSecondsRemaining(participant?.payment?.holdExpiresAt, now) : null,
    holdHours: state === 'payment_due' ? holdWindow(participant?.payment).holdHours : null,
    holdMinutes: state === 'payment_due' ? holdWindow(participant?.payment).holdMinutes : null,
    amountDue: state === 'payment_due' ? (participant?.payment?.amount ?? 0) : 0,
    /**
     * The fee split behind the button — "₹200 + ₹4 fee = ₹204".
     *
     * Sent alongside `amountDue` rather than replacing it, because the two are
     * read by different things: the host's figures are the price, the attendee's
     * button is the total, and collapsing them into one field is how one of the
     * two silently starts reporting the other.
     */
    processingFee: state === 'payment_due' ? due.processingFee : 0,
    totalDue: state === 'payment_due' ? due.total : 0,

    /**
     * What is coming back, and how far it has got.
     *
     * The amounts are derived from what they paid rather than the hotspot's
     * current price: somebody who joined before a price rise is owed what they
     * actually handed over. `status` is the Refund Status screen's own —
     * `processing` / `processed` / `failed`, null while it has not been sent.
     */
    refund: hasRefund
      ? {
          ...refundBreakdown(
            participant?.payment?.amount ?? 0,
            participant?.payment?.currency ?? hotspot.pricing?.currency ?? 'INR'
          ),
          status: refundPayment?.refund?.status ?? null,
          reference: refundPayment?.refund?.reference ?? null,
          expectedBy: refundPayment?.refund?.expectedBy ?? null,
          endpoint: `GET /hotspots/${id}/refund`,
        }
      : null,

    /** "#3 · 2 people ahead" on a waitlisted row. `position` has no gaps; the stored number may. */
    waitlist:
      state === 'waitlisted' && peopleAhead != null ? { position: peopleAhead + 1, peopleAhead } : null,

    /**
     * Rate & Review from the row. Same rule as the detail's `myReview`: checked
     * in and the hotspot over — an `attended` row can exist while it is still live.
     */
    review:
      state === 'attended'
        ? { canReview: hasEnded, submitted: Boolean(review), rating: review?.rating ?? null }
        : null,
  };
};
