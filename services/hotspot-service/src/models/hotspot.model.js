import mongoose from 'mongoose';

export const LOCATION_TYPES = ['public_place', 'paid_venue'];
export const PRICING_MODES = ['free', 'paid'];
export const HOTSPOT_STATUSES = ['draft', 'published', 'cancelled', 'completed'];

/**
 * The Visibility control on the create form — "Public" or "Connections only".
 *
 * Not the same question as `joinPolicy`. Visibility decides who can *see* the
 * hotspot; the join policy decides what happens when somebody who can see it
 * taps the button. A connections-only hotspot is still approval-gated, because a
 * host connected to two hundred people may want eleven of them.
 *
 * Enforced in two places, and it has to be both: the discovery queries drop it
 * from feeds and recommendations, and the detail read refuses a stranger who was
 * forwarded the link. Filtering the feed alone would make the setting cosmetic —
 * the share link is the leak.
 */
export const VISIBILITY_MODES = ['public', 'connections_only', 'private'];

/**
 * How someone gets in.
 *
 * `open` is the current behaviour — tap Join, you are in. `approval` routes the
 * tap into a JoinRequest the host acts on, which is what the "Public · anyone can
 * request to join" row in the manage sheet is choosing between.
 */
export const JOIN_MODES = ['open', 'approval'];

/** "Where people found it" on the insights screen. */
export const DISCOVERY_SOURCES = ['map', 'feed', 'link', 'invite', 'direct'];

export const PAYOUT_STATUSES = ['not_applicable', 'pending', 'settled'];

/** The reason chips on the Cancel Hotspot screen, in the order shown. */
export const CANCEL_REASONS = [
  { key: 'bad_weather', label: 'Bad weather' },
  { key: 'not_enough_people', label: 'Not enough people' },
  { key: 'venue_issue', label: 'Venue issue' },
  { key: 'other', label: 'Other' },
];
export const CANCEL_REASON_KEYS = CANCEL_REASONS.map((r) => r.key);
export const cancelReasonLabel = (key) => CANCEL_REASONS.find((r) => r.key === key)?.label ?? null;

/**
 * Fields a draft must have before it can be published, in the order the create
 * form asks for them.
 *
 * Kept as data rather than a chain of ifs because the draft card prints the list
 * back to the host — "Missing: date, cover photo, max spots" is this array
 * filtered, so the copy on the card and the rule that blocks publishing can
 * never disagree.
 */
export const PUBLISH_REQUIREMENTS = [
  { field: 'name', label: 'name', has: (h) => Boolean(h.name && h.name.trim().length >= 3) },
  { field: 'category', label: 'category', has: (h) => Boolean(h.category?.id) },
  { field: 'activity', label: 'activity', has: (h) => Boolean(h.activity?.id) },
  { field: 'startsAt', label: 'date', has: (h) => Boolean(h.startsAt && h.endsAt) },
  { field: 'location', label: 'location', has: (h) => Boolean(h.location?.point?.coordinates?.length === 2) },
  { field: 'maxSpots', label: 'max spots', has: (h) => Boolean(h.maxSpots && h.maxSpots >= 2) },
  { field: 'coverKey', label: 'cover photo', has: (h) => Boolean(h.coverKey) },
];

/**
 * Whether this document is being saved as something other than a draft, which is
 * what decides whether the "when / where / how many" fields are required.
 *
 * Written as a named function rather than inline so all four call sites read the
 * same rule; a copy-pasted `this.status !== 'draft'` is one edit away from three
 * of them agreeing and the fourth not.
 */
function isPublishable() {
  return this.status !== 'draft';
}

const jsonTransform = {
  transform: (doc, ret) => {
    ret.id = ret._id;
    delete ret._id;
    delete ret.__v;
    delete ret.coverKey;
    // AD-4: console-only fields stay out of the app JSON.
    delete ret.moderation;
    if (ret.cancellation) {
      delete ret.cancellation.byAdmin;
      delete ret.cancellation.adminDecision;
      delete ret.cancellation.adminNote;
    }
    return ret;
  },
};

const hotspotSchema = new mongoose.Schema(
  {
    hostUserId: { type: String, required: true, index: true },

    /**
     * Where the host is, and their account with the payment provider.
     *
     * The host is who gets paid, so the host's country — not the payer's —
     * would decide the provider if there were more than one. Today every host is
     * paid in INR through Razorpay (Stripe was removed on 30 Oct 2026),
     * because the payout rails are what constrain the choice.
     *
     * `hostPayoutAccountId` is null until the host has finished onboarding with
     * that provider. Payments still work — the money sits with the platform and
     * is settled by hand — which is the honest behaviour rather than blocking a
     * host mid-signup.
     */
    hostCountry: { type: String, uppercase: true, trim: true, maxlength: 2, default: null },
    hostPayoutAccountId: { type: String, default: null },
    /**
     * Which of the host's payout accounts this hotspot pays into — our
     * HostPayoutAccount id, picked on Create Hotspot's "Where should the money
     * go?". Null = the host's default account. Read per order (see
     * `payoutAccountIdFor`), so a host who moves the hotspot to another account
     * has every later seat paid there; seats already sold stay where they went.
     */
    payoutAccountId: { type: String, default: null, index: true },

    name: { type: String, required: [true, 'Hotspot name is required'], trim: true, maxlength: 120 },

    /**
     * The bold line above the description — "A good game, better company."
     *
     * Its own field rather than the first sentence of `description`, because the
     * detail screen sets the two differently: this is the pitch, in a heavier
     * weight, and the paragraph under it is the detail. Deriving it by splitting
     * the description on the first full stop would break the moment somebody wrote
     * "Meet at 10 a.m. sharp" as their opening line.
     *
     * Short on purpose. It is a headline, and a field that allows two hundred
     * characters invites a second paragraph into a slot that fits one line.
     */
    heading: { type: String, trim: true, maxlength: 120, default: null },

    description: { type: String, trim: true, maxlength: 2000, default: '' },
    coverKey: { type: String, default: null },

    /**
     * The readable half of the share link — `chum.app/h/football-24aug` rather
     * than a 24-character ObjectId.
     *
     * Derived from the name and the start date, and kept unique by appending a
     * short suffix on collision. Sparse because a draft has neither a settled
     * name nor a date yet, and burning a slug on something that may never be
     * published would take the good one out of circulation.
     */
    /**
     * Uniqueness is enforced by a **partial** index further down, not here.
     *
     * `sparse` skips only documents where the field is absent — a field set to
     * `null` is indexed like any other value, so with `default: null` every
     * hotspot without a slug indexes the same key and the second one collides.
     * That made the second draft ever created fail with a duplicate-key error on
     * a field the host never touched.
     */
    slug: { type: String, trim: true, lowercase: true, default: null },

    /**
     * Category and activity are owned by user-service (they are the same
     * InterestCategory and Interest rows the profile wizard uses). Only the id
     * is authoritative; label and slug are denormalised copies so rendering a
     * hotspot needs no cross-service call. They are refreshed whenever the
     * hotspot is written.
     *
     * Required for anything published, optional for a draft — the same rule as
     * the date and location below, and for the same reason. `PUBLISH_REQUIREMENTS`
     * lists both as things a draft may still be missing, and `POST /hotspots/drafts`
     * accepts a body with neither; making them unconditional meant a draft with no
     * category chosen yet could not be saved at all, which is precisely the draft
     * the feature exists for.
     */
    category: {
      id: { type: String, required: isPublishable, index: true },
      slug: { type: String, required: isPublishable },
      label: { type: String, required: isPublishable },
    },
    activity: {
      id: { type: String, required: isPublishable, index: true },
      slug: { type: String, required: isPublishable },
      label: { type: String, required: isPublishable },
      imageUrl: { type: String, default: null },
    },

    requirements: [
      {
        _id: false,
        id: { type: String, required: true },
        slug: { type: String, required: true },
        label: { type: String, required: true },
        iconUrl: { type: String, default: null },
        // Resolved against this hotspot's activity at write time and frozen here,
        // like the label beside it. "Bring: bat, pads · Optional: gloves" on the
        // detail screen has to keep reading the same way after an admin changes
        // the catalog, or a hotspot's stated kit list would rewrite itself under
        // people who already read it.
        isOptional: { type: Boolean, default: false },
      },
    ],

    tags: [{ type: String, trim: true, maxlength: 40 }],

    /**
     * Required for anything published, optional for a draft.
     *
     * A draft exists precisely because the host does not know these yet — the
     * design shows one reading "Missing: date, cover photo, max spots". Making
     * them unconditionally required would mean a half-filled create form could
     * only be thrown away, never parked.
     *
     * The function form reads `this`, so it only holds for `.save()`. Publishing
     * goes through `missingForPublish()` rather than relying on the validator,
     * which is the check that actually gates the transition.
     */
    startsAt: { type: Date, required: isPublishable, index: true },
    // When the "starts in 2 hours" reminder went out (utils/startingSoon.js); null = not yet.
    startingSoonNotifiedAt: { type: Date, default: null },
    endsAt: { type: Date, required: isPublishable },

    location: {
      name: { type: String, trim: true, maxlength: 160 },
      addressNote: { type: String, trim: true, maxlength: 160 },
      city: { type: String, trim: true, maxlength: 120 },
      // GeoJSON, because a 2dsphere index is what makes "1.2 km from you" a
      // query rather than a calculation over every document.
      point: {
        type: { type: String, enum: ['Point'], default: 'Point' },
        coordinates: { type: [Number], required: isPublishable }, // [lng, lat]
      },
      locationType: { type: String, enum: LOCATION_TYPES, default: 'public_place' },
    },

    maxSpots: { type: Number, required: isPublishable, min: 2 },

    /**
     * "8 per team", the hint under Max Spots on the create form.
     *
     * Optional, and only meaningful for the activities where it is — a 5-a-side
     * match has teams, a book club does not. Stored rather than derived because
     * sixteen spots could be two eights or four fours, and only the host knows
     * which. `maxSpots` must divide by it exactly, which is checked in the
     * validator: a team size that leaves somebody over is a hint that would print
     * a lie under the counter.
     */
    teamSize: { type: Number, default: null, min: 1 },

    /**
     * "Please arrive 10 minutes early", under the time on the detail screen.
     *
     * A field rather than fixed copy because the number is a fact about the
     * venue, not about the product: a turf booked to the minute needs ten, a
     * ticketed hall needs thirty, a park bench needs none. `0` means the line is
     * not shown at all, which is why the default is a number and not null.
     */
    arriveMinutesEarly: { type: Number, default: 10, min: 0, max: 240 },

    /** See `VISIBILITY_MODES`. Indexed because every discovery query filters on it. */
    visibility: { type: String, enum: VISIBILITY_MODES, default: 'public', index: true },

    joinedCount: { type: Number, default: 0, min: 0 },
    // Saves were already stored as their own rows; counting them here is what
    // lets the trending score read one document instead of aggregating.
    savedCount: { type: Number, default: 0, min: 0 },

    /**
     * Ranking for the Trending badge and ?sort=trending.
     *
     * Engagement measured against how soon the hotspot starts — see
     * utils/trending.js for why this is deliberately not the post formula.
     */
    trending: {
      score: { type: Number, default: 0, index: true },
    },

    pricing: {
      mode: { type: String, enum: PRICING_MODES, default: 'free' },
      currency: { type: String, default: 'INR' },
      totalCost: { type: Number, default: 0, min: 0 },
      // Always derived from totalCost / maxSpots, never accepted from a client.
      splitPerPerson: { type: Number, default: 0, min: 0 },
    },

    /**
     * Who may walk in, and whether the door is still open.
     *
     * Two fields rather than one status, because they answer different
     * questions and the manage sheet shows them as separate rows. `mode` is a
     * standing policy — every join either lands or becomes a request. `closed`
     * is a switch the host flips near the start time, and flipping it back must
     * not lose the policy underneath it.
     */
    joinPolicy: {
      /**
       * Always `approval`. There is no setting.
       *
       * Every hotspot works one way: a request goes to the host, and the only way
       * past that is an invitation the host sent. Nothing accepts this field —
       * not create, not the join-policy PATCH — so it is effectively a constant.
       *
       * Kept as a field rather than deleted because sixteen existing hotspots
       * predate it and rely on this default being applied on read, and because a
       * stored value is what lets a future mode be added without a migration.
       */
      mode: { type: String, enum: JOIN_MODES, default: 'approval' },
      // "Close entries — stop new people joining". Existing participants stay.
      closed: { type: Boolean, default: false },
      pendingRequestCount: { type: Number, default: 0, min: 0 },
    },

    /**
     * The insights funnel, stored as counters on the hotspot.
     *
     * `saw` and `openedDetails` are unique-per-person, deduplicated by the
     * HotspotView collection rather than by trusting the client to fire once.
     * `requested` and `joined` are already facts elsewhere and are mirrored here
     * so one document read renders the whole funnel — an aggregation across
     * three collections on every insights open would be the wrong trade for a
     * screen the host refreshes repeatedly.
     *
     * `joined` deliberately duplicates `joinedCount`: the funnel is a historical
     * record and must not fall when someone leaves.
     */
    funnel: {
      saw: { type: Number, default: 0, min: 0 },
      openedDetails: { type: Number, default: 0, min: 0 },
      requested: { type: Number, default: 0, min: 0 },
      joined: { type: Number, default: 0, min: 0 },
      attended: { type: Number, default: 0, min: 0 },
    },

    /** "Where people found it" — one counter per entry point. */
    sources: {
      map: { type: Number, default: 0, min: 0 },
      feed: { type: Number, default: 0, min: 0 },
      link: { type: Number, default: 0, min: 0 },
      invite: { type: Number, default: 0, min: 0 },
      direct: { type: Number, default: 0, min: 0 },
    },

    /**
     * Money actually taken, as opposed to `pricing`, which is money asked for.
     *
     * Kept apart on purpose: `splitPerPerson` is derived arithmetic that changes
     * whenever the host edits the cost or the spot count, and `collected` is a
     * historical sum that must not move when they do.
     */
    revenue: {
      collected: { type: Number, default: 0, min: 0 },
      pendingAmount: { type: Number, default: 0, min: 0 },
      payoutStatus: { type: String, enum: PAYOUT_STATUSES, default: 'not_applicable' },
      payoutSettledAt: { type: Date, default: null },
    },

    /** Denormalised from the Review collection so a card can print "4.8 ★ (12)". */
    rating: {
      average: { type: Number, default: 0, min: 0, max: 5 },
      count: { type: Number, default: 0, min: 0 },
    },

    /**
     * Set when this hotspot came from "Duplicate" or "Run this again".
     *
     * Worth keeping rather than discarding: it is what lets a recurring
     * gathering be recognised as the same thing happening again, and it costs
     * one id.
     */
    duplicatedFrom: { type: mongoose.Schema.Types.ObjectId, ref: 'Hotspot', default: null },

    isFeatured: { type: Boolean, default: false },
    status: { type: String, enum: HOTSPOT_STATUSES, default: 'published', index: true },

    /**
     * What happened when the host called it off.
     *
     * `status: 'cancelled'` says *that* it was cancelled; this says when, by
     * whom, what was said and where the money got to. All four are on screen —
     * the cancelled card prints "Refunds processing · within 24h" and "₹196
     * refunded per person", and neither is derivable from the status alone.
     *
     * The refund tallies are stored rather than counted from Participant on
     * every read because they are a record of one event, not a live figure: a
     * participant refunded later by hand through the payments screen is not part
     * of *this* cancellation, and a count would fold the two together.
     *
     * `refundsFailed` is the one that matters operationally. A provider that
     * rejected a refund has left money with somebody who is owed it, and this is
     * the only place that remembers, so the host can be told to chase it and a
     * retry knows there is something to retry.
     */
    cancellation: {
      cancelledAt: { type: Date, default: null },
      cancelledBy: { type: String, default: null },
      /**
       * The host's apology, as sent. Capped at the same 1000 characters the
       * validator enforces — this is a message to attendees, not a blog post,
       * and an unbounded string on a document read by every list query is a
       * document-growth problem waiting to happen.
       */
      message: { type: String, trim: true, maxlength: 1000, default: null },
      /**
       * The chip the host picked — "Reason (shared with attendees)". A key, so
       * the attendee screens can word it themselves; the label rides alongside.
       */
      reason: { type: String, enum: [...CANCEL_REASON_KEYS, null], default: null },
      refundedCount: { type: Number, default: 0, min: 0 },
      refundedAmount: { type: Number, default: 0, min: 0 },
      refundsFailed: { type: Number, default: 0, min: 0 },
      /**
       * What each paying attendee gets back, frozen at cancellation time.
       *
       * Stored rather than recomputed because the fee percentage can change and
       * the figure was printed on a screen somebody read. Null on a free
       * hotspot, where there is nothing to print.
       */
      refundPerPerson: { type: Number, default: null },
      processingFeePerPerson: { type: Number, default: null },
      /**
       * AD-4: cancelled from the admin console. adminDecision 'admin' (a strike
       * for the host) or 'host_asked' (no strike); adminNote is the console's
       * internal note. Not part of the app JSON.
       */
      byAdmin: { type: Boolean, default: false },
      adminDecision: { type: String, enum: ['admin', 'host_asked', null], default: null },
      adminNote: { type: String, trim: true, maxlength: 500, default: null },
    },

    /**
     * AD-4: admin console listing control. An unlisted hotspot drops out of
     * discovery (feed, recommended, areas, trending searches; see
     * utils/visibility.js visibilityClause). Its link, its attendees and the
     * host's own lists are unchanged. Not the host's hiddenAt.
     */
    moderation: {
      unlistedAt: { type: Date, default: null },
      unlistedBy: { type: String, default: null },
      unlistReason: { type: String, trim: true, maxlength: 500, default: null },
      // AD-6: "T-8801", the Payments page transaction number (console only).
      paymentRef: { type: String, default: undefined },
    },
    hostNote: { type: String, trim: true, maxlength: 280, default: null },

    /**
     * The Delete action on a finished hotspot, which hides it from the host's own
     * list rather than erasing it.
     *
     * A completed hotspot is not only the host's record. Eighteen people attended
     * it, twelve wrote reviews, and money changed hands. "Delete" on that card
     * means "I am done looking at this", and honouring it literally would destroy
     * other people's history to tidy up one screen. A draft or a cancelled
     * hotspot has no such history, and those really are deleted.
     *
     * **This is the host's soft delete** (Settings → Hidden hotspots → Delete,
     * and Delete on a finished card). Ruled 1 Oct 2026: a deleted hotspot leaves
     * every one of the host's screens — the Hotspots tab, the hidden list, the
     * profile count — and every public surface (discovery, search, the detail
     * screen for anybody who was not on it), while its payments, refunds,
     * payouts and reviews stay exactly where they are and the people who
     * attended still find it in their own joined history. A cancelled hotspot
     * that anybody joined, paid for or asked about is soft-deleted the same way
     * now — the ledger rows point at it. Only a draft, or a cancelled hotspot
     * that nobody ever touched, is still removed outright.
     *
     * Kept under its original name rather than renamed to `deletedByHostAt`:
     * existing rows already carry it, and two fields meaning the same thing is
     * one more place for a filter to check only one of them.
     */
    archivedAt: { type: Date, default: null },

    /**
     * Settings → Hidden hotspots. The host took a finished (past or cancelled)
     * hotspot off their public profile; nothing else about it changes.
     *
     * Not a delete: it stays in the host's records — insights, payouts, reviews,
     * the hidden list — and comes back the moment it is unhidden. Hidden from:
     * the host's own Hotspots tab (it lives in the hidden list instead) and the
     * hosted count other people see on the profile. Attendees are unaffected.
     *
     * Only finished hotspots can be hidden (409 `HOTSPOT_NOT_FINISHED`): hiding
     * an upcoming one would take it out of view of the people still deciding to
     * come, which is what Visibility is for.
     */
    hiddenAt: { type: Date, default: null },
  },
  { timestamps: true, toJSON: jsonTransform }
);

/**
 * Partial, so a draft without a location can still be saved.
 *
 * `point.type` defaults to `'Point'`, which means an unplaced draft carries
 * `{ type: 'Point' }` with no coordinates — valid as far as the schema is
 * concerned, and malformed GeoJSON as far as a 2dsphere index is concerned. A
 * plain index rejected the write outright with "Can't extract geo keys", so a
 * host could not park a form before choosing where to meet.
 *
 * Filtering on the coordinates array rather than on `point` indexes exactly the
 * hotspots that can actually be searched by distance.
 */
hotspotSchema.index(
  { 'location.point': '2dsphere' },
  { partialFilterExpression: { 'location.point.coordinates': { $exists: true } } }
);
/**
 * Slugs are unique among hotspots that actually have one.
 *
 * Partial rather than sparse, because drafts carry `slug: null` and a sparse
 * index would treat every one of those nulls as the same key. Keeping
 * `default: null` means the field is still present in responses, so a client can
 * tell "no slug yet" from "field missing".
 */
hotspotSchema.index(
  { slug: 1 },
  { unique: true, partialFilterExpression: { slug: { $type: 'string' } } }
);

hotspotSchema.index({ status: 1, startsAt: 1 });
// The trending list: upcoming, published, best score first.
hotspotSchema.index({ status: 1, startsAt: 1, 'trending.score': -1 });
/**
 * The discovery feed, which now filters on visibility as well as status.
 *
 * Compounded in that order because `status` and `visibility` are both equality
 * matches and `startsAt` is the range — an index that puts the range first
 * cannot use the equality terms to narrow.
 */
hotspotSchema.index({ status: 1, visibility: 1, startsAt: 1 });
// "Recommended": my interest categories, upcoming, near me.
hotspotSchema.index({ status: 1, 'category.id': 1, startsAt: 1 });

/**
 * A free hotspot pays nobody, so it never keeps a payout account — whichever
 * path set one (a stale draft, a paid hotspot edited to free, a duplicate).
 */
hotspotSchema.pre('validate', function clearFreePayoutAccount(next) {
  if (this.pricing?.mode === 'free') this.payoutAccountId = null;
  next();
});

/** ₹2,000 over 16 spots is ₹125 each — the figure printed on the create form. */
hotspotSchema.methods.recalculatePricing = function recalculatePricing() {
  if (this.pricing.mode === 'free') {
    this.pricing.totalCost = 0;
    this.pricing.splitPerPerson = 0;
    return;
  }
  this.pricing.splitPerPerson = this.maxSpots > 0
    ? Math.ceil(this.pricing.totalCost / this.maxSpots)
    : 0;
};

hotspotSchema.virtual('spotsLeft').get(function spotsLeft() {
  return Math.max(this.maxSpots - this.joinedCount, 0);
});

/**
 * "2 teams of 8" beside the spot counter, or null when the activity has no teams.
 *
 * Derived rather than stored alongside `teamSize`, because two numbers that must
 * agree are one edit away from disagreeing. The validator guarantees the division
 * is exact, so this never prints a fraction.
 */
hotspotSchema.methods.teamCount = function teamCount() {
  if (!this.teamSize || !this.maxSpots) return null;
  return Math.floor(this.maxSpots / this.teamSize);
};

/**
 * The eyebrow above the date on the detail screen — "STARTS SOON", and
 * "STARTS TODAY" on the day itself.
 *
 * Purely a message. It exists so somebody remembers to put the thing in their own
 * calendar; nothing is tappable and no flow hangs off it.
 *
 * Two states, and they are answered by different kinds of question, which is why
 * this returns an object rather than a boolean:
 *
 *   - **soon** is a *duration* — "within the next N hours". The server can answer
 *     that correctly for anybody, anywhere.
 *   - **today** is a *calendar boundary*, and calendar days belong to whoever is
 *     reading. A hotspot at 00:30 in Mumbai is today for a Mumbai reader and still
 *     yesterday in UTC, so the server can only answer it when told the timezone.
 *
 * Pass `tz` (an IANA name) and `today` is resolved here. Without it, `startsToday`
 * comes back `null` — not `false` — so a client can tell "not computed" from
 * "not today" and upgrade the label itself from `startsAt`, which it already has.
 * Guessing UTC would be wrong for most of the user base rather than merely
 * unhelpful.
 */
hotspotSchema.methods.startsWhen = function startsWhen(withinHours, tz = null) {
  if (this.status !== 'published' || !this.startsAt) {
    return { startsSoon: false, startsToday: null, label: null };
  }

  const now = Date.now();
  const ms = this.startsAt.getTime() - now;
  const startsSoon = ms > 0 && ms <= withinHours * 3600_000;

  let startsToday = null;
  if (tz) {
    try {
      // `en-CA` gives YYYY-MM-DD, which compares as a string without parsing.
      const asDay = (date) =>
        new Intl.DateTimeFormat('en-CA', { timeZone: tz, dateStyle: 'short' }).format(date);
      startsToday = asDay(this.startsAt) === asDay(new Date(now));
    } catch {
      // An unknown timezone is the client's mistake, not a reason to fail the
      // whole detail read. Left null, exactly as if it had not been sent.
      startsToday = null;
    }
  }

  return {
    startsSoon,
    startsToday,
    /**
     * Resolved only when it can be. "Starts today" outranks "starts soon" — on
     * the day itself, the more specific line is the one worth printing.
     */
    label: startsToday ? 'STARTS TODAY' : startsSoon ? 'STARTS SOON' : null,
  };
};

/**
 * What the draft card prints, and what blocks Publish.
 *
 * Returns labels rather than field names because the host reads them: the card
 * says "Missing: date, cover photo, max spots", not "startsAt, coverKey,
 * maxSpots". Callers that need the field names have `PUBLISH_REQUIREMENTS`.
 */
hotspotSchema.methods.missingForPublish = function missingForPublish() {
  return PUBLISH_REQUIREMENTS.filter((rule) => !rule.has(this)).map((rule) => rule.label);
};

/**
 * Which chip on the Hotspots tab this belongs under.
 *
 * Derived rather than stored. A stored "live" flag would need a scheduler to
 * flip it and would be wrong for the minutes between the job runs; the clock is
 * already the authority, so this asks it directly. `status` still wins where it
 * is set, because a cancelled hotspot is not "upcoming" no matter what the
 * calendar says.
 */
hotspotSchema.methods.phase = function phase() {
  if (this.status === 'draft') return 'draft';
  if (this.status === 'cancelled') return 'cancelled';
  if (this.status === 'completed') return 'past';

  const now = Date.now();
  if (this.endsAt && this.endsAt.getTime() < now) return 'past';
  if (this.startsAt && this.startsAt.getTime() <= now) return 'live';
  return 'upcoming';
};

/**
 * Recomputes `revenue` from the participant rows that carry the payments.
 *
 * A running total incremented on each payment would drift the moment a refund or
 * a manual correction landed, and there is no second source to reconcile against.
 * Summing the rows is the slower, correct answer, and it only runs when a payment
 * or the insights screen asks.
 */
hotspotSchema.methods.applyRevenue = function applyRevenue({ collected, pending }) {
  this.revenue.collected = collected;
  this.revenue.pendingAmount = pending;
  if (this.pricing.mode === 'free') {
    this.revenue.payoutStatus = 'not_applicable';
  } else if (this.revenue.payoutStatus === 'not_applicable') {
    this.revenue.payoutStatus = 'pending';
  }
};

// The Hotspots tab: my hotspots, newest first within a phase.
hotspotSchema.index({ hostUserId: 1, status: 1, startsAt: -1 });
// Settings → Hidden hotspots, newest hidden first.
hotspotSchema.index({ hostUserId: 1, hiddenAt: -1 });

export const Hotspot = mongoose.model('Hotspot', hotspotSchema);
