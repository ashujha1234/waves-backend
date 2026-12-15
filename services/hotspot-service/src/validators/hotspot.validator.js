import { z } from 'zod';

import { env } from '../config/env.js';
import {
  CANCEL_REASON_KEYS,
  DISCOVERY_SOURCES,
  LOCATION_TYPES,
  PRICING_MODES,
  VISIBILITY_MODES,
} from '../models/hotspot.model.js';
import { CHECK_IN_METHODS, PAYMENT_STATUSES } from '../models/participant.model.js';
import { VIEW_STAGES } from '../models/hotspotView.model.js';
import { REVIEW_HIGHLIGHT_KEYS } from '../models/review.model.js';
import { limitField, pageField } from '../utils/pagination.js';
import {
  WHEN_WINDOWS,
  isKnownTimezone,
  parseCalendarDate,
  parseClockTime,
  resolveSchedule,
} from '../utils/schedule.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/**
 * Create Hotspot's payout account choice — an id from GET
 * /hotspots/me/payout-accounts, or null for the default. Multipart forms send
 * text, so "" and "null" also mean the default.
 */
const payoutAccountId = z
  .preprocess((value) => (value === '' || value === 'null' ? null : value), objectId.nullable())
  .optional();
const isoDateTime = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Must be an ISO date-time');

/**
 * The schedule arrives as the three controls the form draws — one date picker
 * and two time pickers — not as two ISO date-times.
 *
 * `startsAt` / `endsAt` are still what the model stores and what every response
 * carries; they are derived from these here, once, on the server. The client no
 * longer stitches a date and a time together, which is where the timezone bugs
 * were: three apps each doing that arithmetic meant three chances to list a
 * hotspot at the wrong hour with nothing able to detect it.
 */
const calendarDate = z
  .string()
  .refine((value) => parseCalendarDate(value) !== null, 'Must be a date like 2026-09-20');

const clockTime = z
  .string()
  .refine((value) => parseClockTime(value) !== null, 'Must be a time like 10:00AM or 22:00');

const ianaTimezone = z
  .string()
  .trim()
  .refine(isKnownTimezone, 'Must be an IANA timezone name like Asia/Kolkata');

const scheduleFields = {
  date: calendarDate,
  startTime: clockTime,
  endTime: clockTime,
  /** Optional. Falls back to `HOTSPOT_DEFAULT_TIMEZONE`; see config/env.js. */
  timezone: ianaTimezone.optional(),
};

const optionalScheduleFields = {
  date: calendarDate.optional(),
  startTime: clockTime.optional(),
  endTime: clockTime.optional(),
  timezone: ianaTimezone.optional(),
};

/**
 * All three, or none.
 *
 * A start time without the date it belongs to cannot be resolved by a schema —
 * only the stored document knows the other half, and by then the value has
 * already been accepted. Demanding the trio together is the same trade already
 * made for `categoryId` / `activityId`: one rule the client can satisfy, instead
 * of a half-applied edit nobody can read back.
 */
const scheduleSentTogether = (value) => {
  const sent = [value.date, value.startTime, value.endTime].filter((f) => f !== undefined).length;
  return sent === 0 || sent === 3;
};

/**
 * Nearby filtering takes all three of `lat`, `lng` and `radiusKm`, or none.
 *
 * The filter used to apply on `lat` + `lng` alone, with `radiusKm` falling back
 * to a default, and **any** incomplete set was dropped in silence. A client that
 * lost one of the three — location permission refused, a query string assembled
 * by hand, a param dropped in a refactor — got a 200 and the *whole* list, which
 * the map then drew under a "Near you" header. Pins in another city with no error
 * anywhere is worse than a 400 nobody can miss.
 *
 * None of the three is still fine: that is the unfiltered listing, asked for on
 * purpose.
 */
const geoSentTogether = (value) => {
  const sent = [value.lat, value.lng, value.radiusKm].filter((f) => f !== undefined).length;
  return sent === 0 || sent === 3;
};

/**
 * `sort=nearest` needs somewhere to be near.
 *
 * Without coordinates it used to fall through to the `soonest` ordering — see the
 * `sortBy` map — so a client that asked for nearest and forgot the geo params got
 * a 200 and a list ordered by start time, presented under a "Nearest" control the
 * user had just tapped. The same silent-wrong-answer as an incomplete geo triple,
 * and the same fix: say so.
 */
const nearestNeedsGeo = (value) => value.sort !== 'nearest' || value.radiusKm !== undefined;

/**
 * The listing's geo rule: the full triple, none of it, or — for a text search
 * only — lat and lng without a radius.
 *
 * A search is a lookup by name ("Football Match"): the person wants that
 * hotspot wherever it is, so a radius would hide the very result they typed.
 * There lat/lng only measure `distanceKm` and order the matches nearest first;
 * nothing is filtered out. Without `search` the old rule stands, so a map or
 * "Near you" list can still not ask for coordinates and silently get the world.
 */
const listGeoValid = (value) =>
  geoSentTogether(value) ||
  (Boolean(value.search) &&
    value.lat !== undefined &&
    value.lng !== undefined &&
    value.radiusKm === undefined);

/** Start and end must name different times — see `resolveSchedule` on midnight. */
const scheduleSpansTime = (value) =>
  value.startTime === undefined ||
  parseClockTime(value.startTime) !== parseClockTime(value.endTime);

/** Replaces the three form fields with the two instants the model stores. */
const applySchedule = (value) => {
  const { date, startTime, endTime, timezone, ...rest } = value;
  if (date === undefined) return rest;
  return {
    ...rest,
    ...resolveSchedule({
      date,
      startTime,
      endTime,
      timezone: timezone ?? env.hotspot.defaultTimezone,
    }),
  };
};

/**
 * Create and edit accept **either** JSON or multipart, so the cover photo can
 * ride along with the fields instead of needing a second call.
 *
 * Multipart carries only flat strings, so everything that is not a string has to
 * be coerced back before validation: `maxSpots` arrives as `"16"`, `location` as
 * a JSON string, `tags` as either repeated fields or one JSON array. A JSON
 * request sends the real types and passes through these helpers untouched, which
 * is what lets one schema serve both content types — two schemas would be two
 * places for a rule to be changed in only one of them.
 */
const fromJsonText = (schema) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
    try {
      return JSON.parse(trimmed);
    } catch {
      // Left as the original string so the inner schema reports "expected
      // object, received string" rather than this helper inventing an error
      // about JSON the caller may not have meant to send.
      return value;
    }
  }, schema);

const numeric = (schema) =>
  z.preprocess((value) => {
    if (typeof value !== 'string' || value.trim() === '') return value;
    const parsed = Number(value);
    return Number.isNaN(parsed) ? value : parsed;
  }, schema);

/** Repeated multipart fields, one JSON array, or a comma-separated list. */
const stringList = (schema) =>
  z.preprocess((value) => {
    if (value === undefined || Array.isArray(value)) return value;
    if (typeof value !== 'string') return value;

    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
    return trimmed.split(',').map((entry) => entry.trim()).filter(Boolean);
  }, schema);

// Kept unwrapped so `.partial()` is still reachable — `fromJsonText` returns a
// ZodEffects, which has no object methods on it.
const locationObject = z.object({
  name: z.string().trim().min(2, 'Give the meeting point a name').max(160),
  addressNote: z.string().trim().max(160).optional(),
  city: z.string().trim().max(120).optional(),
  lat: numeric(z.number().min(-90).max(90)),
  lng: numeric(z.number().min(-180).max(180)),
  locationType: z.enum(LOCATION_TYPES).default('public_place'),
});

const location = fromJsonText(locationObject);
const locationPartial = fromJsonText(locationObject.partial());

/**
 * The "8 per team" hint. Optional everywhere, because most activities have no
 * teams and a required field would make the host invent an answer.
 *
 * `nullable` as well as optional so a host can clear it: undefined means "leave
 * it alone" on a PATCH, and without null there would be no way to say "this is
 * not a team thing after all".
 *
 * Multipart cannot carry a real null, so `""` and `"null"` are read as null
 * there — otherwise a host editing with a cover photo could never clear it.
 */
const teamSize = z.preprocess(
  (value) => (typeof value === 'string' && ['', 'null'].includes(value.trim()) ? null : value),
  numeric(z.number().int().min(1).max(100)).nullable().optional()
);

/**
 * "Please arrive 10 minutes early". `0` turns the line off, which is why the
 * floor is zero and not one.
 */
const arriveMinutesEarly = numeric(z.number().int().min(0).max(240)).optional();

/**
 * A team size that leaves somebody over would print a lie under the counter —
 * "8 per team" on fourteen spots means one team of eight and one of six.
 *
 * Shared by create and publish rather than written twice. Skipped when either
 * value is absent, which is the draft case: a half-filled form is allowed to be
 * inconsistent, and `missingForPublish` is what gates the transition.
 */
export const teamSizeDivides = (maxSpots, size) =>
  !size || !maxSpots || maxSpots % size === 0;

const pricing = fromJsonText(
  z
    .object({
      mode: z.enum(PRICING_MODES).default('free'),
      currency: z.string().trim().length(3).default('INR'),
      // splitPerPerson is deliberately absent: the server derives it from
      // totalCost / maxSpots so the figure can never disagree with the maths.
      totalCost: numeric(z.number().min(0).max(10_000_000)).default(0),
    })
    .refine((value) => value.mode === 'free' || value.totalCost > 0, {
      message: 'A paid hotspot needs a total cost above zero',
      path: ['totalCost'],
    })
);

export const createHotspotSchema = z
  .object({
    name: z.string().trim().min(3, 'Name must be at least 3 characters').max(120),
    heading: z.string().trim().max(120).nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    categoryId: objectId,
    activityId: objectId,
    requirementIds: stringList(z.array(objectId).max(12)).optional(),
    tags: stringList(z.array(z.string().trim().min(1).max(40)).max(10)).optional(),
    ...scheduleFields,
    location,
    maxSpots: numeric(
      z.number().int().min(2, 'A hotspot needs at least 2 spots').max(env.hotspot.maxSpotsCeiling)
    ),
    teamSize,
    arriveMinutesEarly,
    visibility: z.enum(VISIBILITY_MODES).default('public'),
    pricing: pricing.optional(),
    payoutAccountId,
    hostNote: z.string().trim().max(280).optional(),
  })
  .refine(scheduleSpansTime, {
    message: 'End time must be different from the start time',
    path: ['endTime'],
  })
  .refine((value) => teamSizeDivides(value.maxSpots, value.teamSize), {
    message: 'Max spots must divide evenly by the team size',
    path: ['teamSize'],
  })
  .transform(applySchedule)
  .refine((value) => value.startsAt.getTime() > Date.now(), {
    message: 'The date and start time must be in the future',
    path: ['date'],
  });

export const updateHotspotSchema = z
  .object({
    name: z.string().trim().min(3).max(120).optional(),
    heading: z.string().trim().max(120).nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    categoryId: objectId.optional(),
    activityId: objectId.optional(),
    requirementIds: stringList(z.array(objectId).max(12)).optional(),
    tags: stringList(z.array(z.string().trim().min(1).max(40)).max(10)).optional(),
    ...optionalScheduleFields,
    location: locationPartial.optional(),
    maxSpots: numeric(z.number().int().min(2).max(env.hotspot.maxSpotsCeiling)).optional(),
    teamSize,
    arriveMinutesEarly,
    visibility: z.enum(VISIBILITY_MODES).optional(),
    pricing: pricing.optional(),
    payoutAccountId,
    hostNote: z.string().trim().max(280).nullable().optional(),
    isFeatured: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  })
  // Changing one half of the pair alone would let an activity drift out of its
  // category, so both must arrive together.
  .refine((value) => !(value.categoryId || value.activityId) || (value.categoryId && value.activityId), {
    message: 'Send categoryId and activityId together',
    path: ['activityId'],
  })
  .refine(scheduleSentTogether, {
    message: 'Send date, startTime and endTime together',
    path: ['date'],
  })
  .refine(scheduleSpansTime, {
    message: 'End time must be different from the start time',
    path: ['endTime'],
  })
  .transform(applySchedule);

/**
 * The PRICE chips on the Home filter sheet. Bands are per person, on
 * `pricing.splitPerPerson` — the figure the card prints — and in rupees.
 * "Under ₹100" is paid-only; Free is its own chip.
 */
export const PRICE_BANDS = ['free', 'under_100', '100_300', '300_plus'];

const timezoneField = z
  .string()
  .trim()
  .refine(isKnownTimezone, 'Unknown timezone — send an IANA name such as Asia/Kolkata');

export const recommendedQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().min(0.1).max(500).optional(),
    // The Filter sheet on "See all". Same meaning as on GET /hotspots.
    categoryId: objectId.optional(),
    priceBand: z.enum(PRICE_BANDS).optional(),
    when: z.enum(WHEN_WINDOWS).optional(),
    tz: timezoneField.optional(),
    // Accepted so the sheet can send its whole state, but a no-op: full
    // hotspots are never recommended in the first place.
    onlyAvailable: z.enum(['true', 'false']).optional(),
    // The Sort sheet. `recommended` is the interest-first order the Home rail
    // has always had; the others are one plain ordering of the same set.
    sort: z.enum(['recommended', 'soonest', 'popular', 'price_asc']).default('recommended'),
    // Cursor-paged so "See all" can scroll: send `meta.nextCursor` back as
    // `cursor`. With neither sent this is the first 10, which is exactly what
    // the Home rail has always received. Opaque — only ever echo it back.
    cursor: z.string().trim().min(1).max(1000).optional(),
    limit: limitField(env.hotspot.recommendedLimit),
  })
  .refine(geoSentTogether, {
    message: 'Send lat, lng and radiusKm together, or none of the three',
    path: ['lat'],
  });

/**
 * "Continue editing" — a hotspot parked before it was finished.
 *
 * Everything but the name is optional, which is the entire point: the draft card
 * exists to show what is still missing, so a schema that demanded those fields
 * would make the state it describes unreachable. `name` stays required because a
 * draft with no name cannot be listed, and a list of "Untitled" rows is not a
 * list a host can use.
 *
 * The future-date and end-after-start rules are dropped here and re-applied at
 * publish. A date typed wrong should be saveable and fixable, not rejected on the
 * way into a draft.
 */
export const createDraftSchema = z
  .object({
    name: z.string().trim().min(3, 'Name must be at least 3 characters').max(120),
    heading: z.string().trim().max(120).nullable().optional(),
    description: z.string().trim().max(2000).optional(),
    categoryId: objectId.optional(),
    activityId: objectId.optional(),
    requirementIds: stringList(z.array(objectId).max(12)).optional(),
    tags: stringList(z.array(z.string().trim().min(1).max(40)).max(10)).optional(),
    ...optionalScheduleFields,
    location: locationPartial.optional(),
    maxSpots: numeric(z.number().int().min(2).max(env.hotspot.maxSpotsCeiling)).optional(),
    teamSize,
    arriveMinutesEarly,
    visibility: z.enum(VISIBILITY_MODES).optional(),
    pricing: pricing.optional(),
    payoutAccountId,
    hostNote: z.string().trim().max(280).optional(),
  })
  .refine(scheduleSentTogether, {
    message: 'Send date, startTime and endTime together',
    path: ['date'],
  })
  .refine(scheduleSpansTime, {
    message: 'End time must be different from the start time',
    path: ['endTime'],
  })
  .transform(applySchedule);

/** The two rows in the manage sheet that control who can still get in. */
/**
 * Only `closed` is settable.
 *
 * `mode` used to be here. Every hotspot is approval-only now — a request goes to
 * the host, and the single way past that is an invitation the host sent. Leaving
 * the switch exposed meant one PATCH could put a hotspot back into a mode nothing
 * else in the product expects, so it is gone rather than merely undocumented.
 *
 * Sending `mode` is rejected rather than ignored. Silently dropping a field a
 * client believed it had set is how a bug survives to production.
 */
export const joinPolicySchema = z
  .object({
    closed: z.boolean(),
  })
  .strict('Only "closed" can be changed — every hotspot is approval-only');

/**
 * Calling a hotspot off, with the apology that goes to everybody enrolled.
 *
 * The message is optional because the cancellation must not be blocked by it:
 * `GET /hotspots/{id}/cancel/preview` hands the host a drafted apology, the
 * screen lets them edit it, and an empty body means "send the default". A host
 * who cannot think what to write should still be able to cancel.
 *
 * 1000 rather than the 280 of `POST /attendees/message`, because that one is a
 * broadcast note and this one is an explanation with a refund in it — the drafted
 * default is already four paragraphs.
 */
export const cancelHotspotSchema = z
  .object({
    // null is the same as leaving it out: send the drafted apology, written
    // after the refunds run so it never promises a refund that just failed.
    message: z.string().trim().min(2, 'Write something, or leave it out entirely').max(1000).nullish(),
    // The reason chip — "Bad weather", "Not enough people", "Venue issue", "Other".
    // Optional so an old client still cancels; the design always sends one.
    reason: z.enum(CANCEL_REASON_KEYS).optional(),
    /**
     * Suppresses the fan-out, for a host cancelling something nobody joined and
     * for admin cleanup. Refunds still run: silence is about notification, never
     * about money.
     */
    notify: z.boolean().optional().default(true),
  })
  .strict();

/**
 * Asking to join a hotspot whose mode is `approval`.
 *
 * The message is optional — a host should not be able to make a note mandatory,
 * and the design shows requests with and without one.
 */
export const joinRequestSchema = z.object({
  message: z.string().trim().max(280).optional(),
  source: z.enum(DISCOVERY_SOURCES).optional(),
});

export const decideRequestsSchema = z.object({
  // Absent means "everything pending on every hotspot I host", which is what the
  // "Approve all" button does from the unfiltered tab.
  hotspotId: objectId.optional(),
  requestIds: z.array(objectId).min(1).max(100).optional(),
});

/**
 * The body on a plain join. Only `source` — everything else about a join is
 * already known from the path and the token.
 *
 * Validated rather than read straight off `req.body`, because the value is
 * written to the participant row and then aggregated into the insights
 * breakdown. An unconstrained string there would let a client invent source
 * names that quietly never appear in the chart.
 */
export const joinBodySchema = z.object({
  source: z.enum(DISCOVERY_SOURCES).default('direct'),
});

export const checkInSchema = z.object({
  method: z.enum(CHECK_IN_METHODS).default('manual'),
});

/**
 * "Scan to check in" — the camera hands over whatever the QR encoded.
 *
 * Accepted as an opaque string rather than a parsed userId because the card can
 * legitimately encode several shapes (a deep link, a card slug, a bare id), and
 * deciding which is which belongs in user-service, where cards live.
 */
export const scanCheckInSchema = z.object({
  code: z.string().trim().min(1, 'Nothing was scanned').max(400),
});

export const paymentSchema = z
  .object({
    status: z.enum(PAYMENT_STATUSES),
    // Lets a host record a part payment or a discount rather than forcing the
    // split figure. Absent means "the amount already on the row".
    amount: z.number().min(0).max(10_000_000).optional(),
    reference: z.string().trim().max(120).nullable().optional(),
  });

export const inviteSchema = z.object({
  userIds: z.array(z.string().trim().min(1).max(64)).min(1, 'Pick someone to invite').max(50),
});

export const reviewSchema = z.object({
  rating: z.number().int().min(1, 'Rate between 1 and 5').max(5),
  comment: z.string().trim().max(500).optional(),
  // The "What went well" chips. Keys, not labels — see REVIEW_HIGHLIGHTS.
  highlights: z
    .array(z.enum(REVIEW_HIGHLIGHT_KEYS))
    .refine((list) => new Set(list).size === list.length, 'Each highlight once')
    .optional(),
  // "Rate the host". Null clears it on an edit.
  hostRating: z.number().int().min(1).max(5).nullable().optional(),
  anonymous: z.boolean().optional(),
});

/**
 * The funnel ping. `stage` rather than two endpoints because both stages are the
 * same operation against a different counter, and the dedupe logic is identical.
 */
export const viewSchema = z.object({
  stage: z.enum(VIEW_STAGES).default('saw'),
  source: z.enum(DISCOVERY_SOURCES).default('direct'),
});

/**
 * The Hotspots tab on the profile: chips, Sort, Filter, and the search field.
 *
 * `phase` is not `status`. The chips read All / Live / Upcoming / Past, and two
 * of those three are questions about the clock rather than about a stored field —
 * see `Hotspot.phase()`.
 */
export const hostingQuerySchema = z.object({
  phase: z.enum(['all', 'live', 'upcoming', 'past', 'draft', 'cancelled']).default('all'),
  sort: z.enum(['soonest', 'recent', 'popular', 'filling']).default('soonest'),
  search: z.string().trim().max(120).optional(),
  pricing: z.enum(PRICING_MODES).optional(),
  categoryId: objectId.optional(),
  page: pageField,
  limit: limitField(20),
});

/**
 * The Joined Hotspots screen — the attendee's mirror of `hostingQuerySchema`.
 *
 * The chips are All / Upcoming / Requests / Past, and `bucket` is deliberately
 * not `status`: two of the four are questions about the clock rather than about a
 * stored field, exactly as on the host's tab. See `bucketFor` for where the three
 * states the design has no chip for end up.
 */
export const joinedQuerySchema = z.object({
  // `cancelled` is not a chip of its own: those rows already sit under Past. It
  // feeds the attendee half of the Cancelled Hotspots screen.
  bucket: z.enum(['all', 'upcoming', 'requests', 'past', 'cancelled']).default('all'),
  sort: z.enum(['soonest', 'recent']).default('soonest'),
  search: z.string().trim().max(120).optional(),
  page: pageField,
  limit: limitField(20),
});

/** The host's Payments screen — chips All / Paid / Pending / Refunded. */
export const paymentsQuerySchema = z.object({
  status: z.enum(['all', 'paid', 'pending', 'refunded']).default('all'),
  search: z.string().trim().max(120).optional(),
});

/**
 * "Remind" on one row, or "Remind all 4 pending" at the foot of the screen.
 *
 * `userId` optional, and that absence is the whole API: present means one person,
 * absent means everybody still outstanding. `.strict()` so a client that meant to
 * chase one person and mistyped the field does not silently message the lot.
 */
export const remindPaymentSchema = z
  .object({
    userId: z.string().trim().min(1).max(64).optional(),
  })
  .strict('Only "userId" is accepted — omit it to remind everybody outstanding');

export const attendeesQuerySchema = z.object({
  /**
   * `not_checked_in` is the third chip on the attendees screen — the people who
   * are coming and have not arrived yet.
   *
   * Named for what it filters, not for the label above it. The design draws that
   * chip as "Waitlist", which is a different thing everywhere else in this
   * service: a queue on a full hotspot. One word meaning two things is how
   * somebody eventually ships the wrong list, so the label stays on the screen
   * and the parameter says what it does.
   */
  tab: z
    .enum(['going', 'reserved', 'checked_in', 'not_checked_in', 'waitlist', 'all'])
    .default('going'),
  search: z.string().trim().max(120).optional(),
  page: pageField,
  limit: limitField(50),
});

export const inviteCandidatesQuerySchema = z.object({
  source: z.enum(['nearby', 'connections', 'groups']).default('nearby'),
  search: z.string().trim().max(120).optional(),
  limit: limitField(20),
});

export const requestsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'declined', 'expired', 'all']).default('pending'),
  hotspotId: objectId.optional(),
  page: pageField,
  limit: limitField(20),
});

/**
 * My own asks, across every hotspot — the attendee half of the request inbox.
 *
 * `status` includes `declined` and `expired`, which the host's equivalent has no
 * use for. Those two are the whole reason this endpoint exists: a declined
 * request and a lapsed hold were both states somebody could be in with no screen
 * that would tell them so.
 */
export const myRequestsQuerySchema = z.object({
  status: z
    .enum(['active', 'pending', 'approved', 'declined', 'withdrawn', 'expired', 'all'])
    .default('active'),
  page: pageField,
  limit: limitField(20),
});

export const listHotspotsQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().min(0.1).max(500).optional(),
    categoryId: objectId.optional(),
    activityId: objectId.optional(),
    pricing: z.enum(PRICING_MODES).optional(),
    priceBand: z.enum(PRICE_BANDS).optional(),
    tag: z.string().trim().max(40).optional(),
    from: isoDateTime.optional(),
    to: isoDateTime.optional(),
    // The WHEN chips. Resolved against `tz` on the server — see `whenWindow`.
    when: z.enum(WHEN_WINDOWS).optional(),
    tz: timezoneField.optional(),
    // "Only show spots available" — hides hotspots with no seat left.
    onlyAvailable: z.enum(['true', 'false']).optional(),
    // Exact city, case-insensitive — what an "OR CHECK" area row opens.
    city: z.string().trim().min(1).max(120).optional(),
    featured: z.enum(['true', 'false']).optional(),
    // The Sort control on the listing screen. 'soonest' is the default because a
    // hotspot is an appointment — what is happening next is usually the question.
    sort: z.enum(['soonest', 'trending', 'newest', 'nearest']).optional(),
    search: z.string().trim().max(120).optional(),
    page: pageField,
    limit: limitField(20),
  })
  .refine(listGeoValid, {
    message: 'Send lat, lng and radiusKm together, or none of the three (a search may send lat and lng alone)',
    path: ['lat'],
  })
  .refine(nearestNeedsGeo, {
    message: 'sort=nearest needs lat, lng and radiusKm',
    path: ['sort'],
  })
  .refine((value) => !value.when || (value.from === undefined && value.to === undefined), {
    message: 'Send when, or from/to — not both',
    path: ['when'],
  })
  .refine((value) => !value.priceBand || !value.pricing, {
    message: 'Send priceBand or pricing, not both',
    path: ['priceBand'],
  });

/**
 * "OR CHECK" on the Nothing Nearby empty state: other places with something on.
 *
 * `beyondKm` is the radius the empty search used, so the rows are the places
 * *outside* it — listing an area inside the circle that just came back empty
 * would contradict the heading above it.
 */
export const areasQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90),
    lng: z.coerce.number().min(-180).max(180),
    beyondKm: z.coerce.number().min(0).max(500).default(0),
    maxKm: z.coerce.number().min(1).max(500).default(100),
    categoryId: objectId.optional(),
    limit: z.coerce.number().int().min(1).max(10).default(5),
  })
  .refine((value) => value.maxKm > value.beyondKm, {
    message: 'maxKm must be larger than beyondKm',
    path: ['maxKm'],
  });

/** "TRENDING NEAR YOU" on the Search screen. */
export const trendingSearchQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().min(0.1).max(500).default(25),
    limit: z.coerce.number().int().min(1).max(20).default(8),
  })
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: 'Send lat and lng together, or neither',
    path: ['lat'],
  });
