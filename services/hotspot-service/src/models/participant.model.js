import mongoose from 'mongoose';

export const PARTICIPANT_ROLES = ['host', 'member'];

/**
 * Whether this person holds a spot.
 *
 * `waitlist` exists because a full hotspot still attracts people, and the design
 * shows a Waitlist tab next to Going and Checked-in. A waitlisted row is a real
 * participant record with no spot: it does not count towards `joinedCount`, which
 * is what keeps capacity honest while the queue is kept.
 *
 * `reserved` is a seat held for somebody who has been approved but not yet paid.
 * It holds a spot exactly like `going` does — see `OCCUPYING_STATUSES` — but the
 * attendee is not confirmed, and the hold expires. Kept distinct from `going`
 * rather than folded into it with a payment flag, because every attendee list,
 * capacity sum and insight in this service reads `going` to mean "definitely
 * coming"; widening that would make all of them lie at once.
 *
 * `expired` is a hold that ran out, and is deliberately not `left`: one is the
 * clock, the other is a decision. A host looking at a dropout wants to know
 * which.
 */
export const PARTICIPANT_STATUSES = ['going', 'reserved', 'waitlist', 'left', 'expired'];

/**
 * The two statuses that occupy a spot.
 *
 * `joinedCount` counts both: a held seat is a taken seat, or a host who approves
 * sixteen people ends up with twenty in the park. Everything that asks "how full
 * is this" must use this list rather than testing for `going` alone.
 */
export const OCCUPYING_STATUSES = ['going', 'reserved'];

/**
 * Per-attendee money state, which is not the same thing as the hotspot's price.
 *
 * `not_required` is the free-hotspot case and is distinct from `paid`: nobody
 * paid, and the attendee list must not print "Paid ₹0" for them. `pending` is
 * what the design labels "Payment pending" in orange next to a name.
 */
export const PAYMENT_STATUSES = ['not_required', 'pending', 'paid', 'refunded'];

export const CHECK_IN_METHODS = ['qr', 'manual'];

/**
 * How the money arrived, as the provider reported it.
 *
 * Kept as an open-ish enum rather than a free string because it is printed on the
 * attendee's pass — "₹200 paid · 12 Aug, 4:12 PM · UPI" — and a provider adding a
 * rail should not be able to put an unrendered token on that line. `other` is the
 * honest bucket for anything new; `manual` is what a host recording cash gets,
 * which is not a rail at all and must not be shown as one.
 */
export const PAYMENT_METHODS = [
  'upi',
  'card',
  'netbanking',
  'wallet',
  'emi',
  'bank_transfer',
  'manual',
  'other',
];

/**
 * Join records are their own collection rather than an array on the hotspot.
 * Each join carries its own timestamp and role, and an unbounded array would
 * become a document-growth problem on a popular hotspot.
 *
 * `displayName` and `avatarUrl` are snapshots taken from user-service at join
 * time so the avatar stack renders without a cross-service fan-out on every
 * read. They are refreshed on re-join; slight staleness is the trade.
 */
const participantSchema = new mongoose.Schema(
  {
    hotspot: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hotspot',
      required: true,
      index: true,
    },
    userId: { type: String, required: true, index: true },
    role: { type: String, enum: PARTICIPANT_ROLES, default: 'member' },
    status: { type: String, enum: PARTICIPANT_STATUSES, default: 'going', index: true },
    displayName: { type: String, trim: true, default: null },
    username: { type: String, trim: true, default: null },
    avatarUrl: { type: String, default: null },
    joinedAt: { type: Date, default: Date.now },

    /**
     * Position in the queue, assigned when the row is created and never
     * renumbered.
     *
     * Compacting the numbers when somebody leaves the waitlist would be extra
     * writes for no gain: the queue is read in ascending order, and gaps sort
     * exactly the same as a dense sequence. Not renumbering also means a
     * position a viewer was shown does not silently change under them.
     */
    waitlistPosition: { type: Number, default: null },

    /**
     * Check-in, recorded as a timestamp rather than a boolean.
     *
     * A boolean answers "did they turn up"; the timestamp also answers "when",
     * which is what makes a late arrival visible and what an undo has to clear.
     */
    checkedInAt: { type: Date, default: null },
    checkedInBy: { type: String, default: null },
    checkInMethod: { type: String, enum: [...CHECK_IN_METHODS, null], default: null },

    payment: {
      status: { type: String, enum: PAYMENT_STATUSES, default: 'not_required' },
      // The amount asked of *this* person, captured at join time. Copying it
      // rather than reading pricing.splitPerPerson later is deliberate: the host
      // can edit the cost or the spot count afterwards, and what someone owes
      // must not move because of an edit made after they joined.
      amount: { type: Number, default: 0, min: 0 },
      currency: { type: String, default: 'INR' },
      paidAt: { type: Date, default: null },
      // Free-text so a host can note "paid in cash" or a UPI reference. When a
      // gateway settled it this carries the provider's payment id.
      reference: { type: String, trim: true, maxlength: 120, default: null },

      /**
       * The rail, copied off the captured payment.
       *
       * Duplicated from the ledger deliberately. The pass screen prints it beside
       * the amount, and that screen already reads the participant row — joining
       * the Payment collection to render one word would be a second query on a
       * screen that has to open instantly at a venue with poor signal. The ledger
       * remains the record for disputes; this is the label.
       */
      method: { type: String, enum: [...PAYMENT_METHODS, null], default: null },

      /**
       * When the held seat is given back if nothing is paid.
       *
       * Set on approval for a paid hotspot, cleared the moment payment lands.
       * Null on a free hotspot and on anyone already confirmed — a hold with no
       * money attached has nothing to expire.
       */
      holdExpiresAt: { type: Date, default: null },

      /**
       * The length of that hold, when it is not the approval default.
       *
       * Set on a waitlist offer (WAITLIST_OFFER_MINUTES), null on an approval.
       * Kept so the screens can say "30 min" or "6 hour" for this row without
       * guessing which door the person came through.
       */
      holdMinutes: { type: Number, default: null, min: 1 },

      /**
       * When the "your seat is about to go" nudge went out.
       *
       * Stamped in the same update that selects the row, so a sweep running
       * twice cannot send it twice.
       */
      reminderSentAt: { type: Date, default: null },

      /**
       * The refund policy in force when this person paid, frozen here.
       *
       * The same reasoning as `amount` above: a host who changes the policy on
       * Friday must not rewrite the terms somebody accepted on Monday.
       */
      refundCutoffHours: { type: Number, default: null, min: 0 },

      refundedAt: { type: Date, default: null },
      /** The host or admin who triggered it. Null when a cancellation did. */
      refundedBy: { type: String, default: null },
    },

    /**
     * The entry pass — "YOUR ENTRY PASS · CHM · 4821 · RM" and its QR.
     *
     * Its own thing rather than a reuse of the member's Chum card, and the
     * difference is what makes it a pass at all. A card identifies a person
     * forever; this authorises *one* person at *one* hotspot and stops working
     * the moment it is used. Scanning a card to admit somebody meant a screenshot
     * of that card admitted them to everything, for good.
     *
     * Minted when the seat is actually confirmed — on payment capture for a paid
     * hotspot, on approval for a free one — and never for a `reserved` row: a
     * pass for a seat that has not been paid for is a pass that gets somebody
     * turned away at the gate.
     */
    entryPass: {
      /**
       * `CHM4821RM` — stored without separators and uppercase, printed with them.
       *
       * Normalising on the way in is what lets the host's scanner accept the
       * formatted string off the design, a hand-typed `chm-4821-rm`, and the raw
       * QR payload as the same code. Unique per hotspot, not globally: the scan
       * endpoint is already scoped to one hotspot, and a global namespace would
       * mean longer codes for no gain.
       */
      code: { type: String, default: null },
      issuedAt: { type: Date, default: null },
      /**
       * When it was scanned, which is also when it stopped working.
       *
       * "It stops working once the host checks you in" is this field, not a
       * separate flag. One timestamp cannot disagree with itself about whether
       * the pass is spent, and it is the same fact `checkedInAt` records from the
       * host's side — kept separately because a manual check-in leaves the pass
       * unused and a re-issue must be able to tell the two apart.
       */
      usedAt: { type: Date, default: null },
    },

    /** Which entry point brought them in — feeds the insights breakdown. */
    source: { type: String, default: 'direct' },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One join per person per hotspot. The unique index is what actually prevents a
// double-join under concurrent requests — a findOne check alone would race.
participantSchema.index({ hotspot: 1, userId: 1 }, { unique: true });
// The attendee list, and its Going / Checked-in / Waitlist tabs.
participantSchema.index({ hotspot: 1, status: 1, waitlistPosition: 1 });
// "9 of 16 checked in" without loading the rows.
participantSchema.index({ hotspot: 1, checkedInAt: 1 });

/**
 * The sweeper's only query: every hold that has run out, across every hotspot.
 *
 * Partial, so it indexes the handful of rows actually holding a seat rather than
 * every participant who ever joined anything.
 */
participantSchema.index(
  { 'payment.holdExpiresAt': 1 },
  { partialFilterExpression: { status: 'reserved' } }
);

/**
 * Pass lookup at the gate, and the guarantee that two attendees never share a code.
 *
 * Partial on the type rather than sparse, for the same reason as the hotspot slug:
 * every row starts life with `entryPass.code: null`, and a sparse unique index
 * treats all those nulls as one key — the second person to join anything would
 * collide on a field neither of them has.
 */
participantSchema.index(
  { hotspot: 1, 'entryPass.code': 1 },
  { unique: true, partialFilterExpression: { 'entryPass.code': { $type: 'string' } } }
);

export const Participant = mongoose.model('Participant', participantSchema);
