import { env } from '../config/env.js';
import { editLockState } from './editLocks.js';
import { buildPublicUrl } from './storage.js';

const EARTH_RADIUS_KM = 6371;

/** Straight-line distance, which is what "1.2 km from you" on the card means. */
export const distanceKm = (from, to) => {
  if (!from || !to) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(to.lat - from.lat);
  const dLng = toRad(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(EARTH_RADIUS_KM * 2 * Math.asin(Math.sqrt(a)) * 10) / 10;
};

/**
 * Fields that only the host may see.
 *
 * The funnel, the traffic sources and the money are all on the hotspot document
 * so that insights is one read — which means every ordinary detail-screen
 * response would carry them too unless they are removed on the way out.
 *
 * Stripped by name here, and only added back for the host. That is the opposite
 * of the safer additive pattern used for profile cards, and it is the right way
 * round for this one: a hotspot's public shape is large and mostly public, so
 * naming the handful of private fields is shorter and easier to audit than
 * re-listing thirty public ones.
 */
const HOST_ONLY = ['funnel', 'sources', 'revenue', 'payoutAccountId', 'hiddenAt', 'archivedAt'];

/**
 * "Get directions", built server-side rather than left to the client.
 *
 * Three links because three platforms, and the shape of each is a small piece of
 * trivia that was previously being rediscovered on iOS and Android separately —
 * and got the lat/lng order wrong on one of them, which is a silent failure that
 * sends somebody to the middle of the Atlantic. One place to be right.
 *
 * `label` is sent too: a maps URL with only coordinates drops a pin with no name
 * on it, and the attendee is looking for "Aryan stadium", not a pin.
 */
export const directionsFor = (hotspot, lat, lng) => {
  if (lat === undefined || lng === undefined || lat === null || lng === null) return null;

  const label = [hotspot.location?.name, hotspot.location?.city].filter(Boolean).join(', ');
  const query = encodeURIComponent(label || `${lat},${lng}`);

  return {
    lat,
    lng,
    label: label || null,
    // Universal link — resolves in the browser when Google Maps is not installed.
    googleMapsUrl: `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&destination_place_id=&query=${query}`,
    appleMapsUrl: `https://maps.apple.com/?daddr=${lat},${lng}&q=${query}`,
    // Android's generic intent, for a handset with neither of the above.
    geoUri: `geo:${lat},${lng}?q=${lat},${lng}(${query})`,
  };
};

/**
 * There is deliberately no `calendar` payload here any more.
 *
 * "Add it to your calendar" under the date is a **message, not an action** — it
 * asks the reader to save the thing in their own calendar, and nothing on the
 * screen is tappable. An earlier revision returned a full event payload (title,
 * location, `arriveBy`, a deep link) for a native calendar intent that does not
 * exist in the design.
 *
 * Removed rather than left in place: a response field that describes a flow
 * nobody built is a standing invitation for somebody to build half of it, and it
 * was shipping on every detail read for no reader. `startsAt`, `endsAt`,
 * `location` and `arriveMinutesEarly` are all still there for whoever does want to
 * assemble an event later.
 */

/**
 * Turns a Hotspot document into API shape.
 *
 * Lives here rather than in the controller because five controllers now render
 * hotspots — the listing, the host's tab, insights, duplicates and the invite
 * screen — and a second copy of the host-only stripping is exactly the kind of
 * thing that gets updated in one place and not the other.
 */
export const toHotspotJson = (
  hotspot,
  {
    viewer,
    profiles,
    hostMessaging,
    participants,
    saved,
    joined,
    isHost,
    requestState,
    myHold,
    myWaitlist,
    myReview,
    myRequest,
    myPass,
    breakdown,
    hostStats,
    avatars,
    tz,
    editLocks,
  } = {}
) => {
  const json = hotspot.toJSON();
  const coordinates = hotspot.location?.point?.coordinates ?? [];
  const [lng, lat] = coordinates;

  json.coverUrl = buildPublicUrl(hotspot.coverKey);
  /**
   * Surfaced so the Trending badge is a decision the client can make, and so the
   * ranking is inspectable from outside rather than being a number nobody can
   * check. `isTrending` is a threshold on the same score the sort uses.
   */
  json.trendingScore = hotspot.trending?.score ?? 0;
  json.isTrending = (hotspot.trending?.score ?? 0) >= env.hotspot.trendingBadgeScore;
  json.spotsLeft = Math.max((hotspot.maxSpots ?? 0) - hotspot.joinedCount, 0);
  json.isFull = json.spotsLeft === 0;
  json.hasStarted = Boolean(hotspot.startsAt && hotspot.startsAt.getTime() <= Date.now());

  /**
   * Which chip this belongs under, and the badge the card prints — "Live now",
   * "Upcoming · in 6 days", "Completed", "Draft".
   *
   * Sent rather than left to the client so the badge and the chip counts can
   * never disagree: both are this one value.
   */
  json.phase = hotspot.phase();
  json.isLive = json.phase === 'live';

  /**
   * The cancelled card's second line — "Refunds processing · within 24h" and
   * "₹196 refunded per person".
   *
   * Only on a cancelled hotspot, and dropped entirely otherwise rather than sent
   * as a null-filled object: a card that has to test six fields for null to
   * decide whether to draw a strip is a card that will draw an empty one.
   *
   * `refundsProcessing` is a derived boolean rather than a stored flag. The
   * refunds were all requested during the cancellation; what is outstanding is
   * the provider's settlement, so the honest question is whether the window has
   * elapsed — and a stored flag would need a job to turn it off.
   */
  if (hotspot.status === 'cancelled' && hotspot.cancellation?.cancelledAt) {
    const c = hotspot.cancellation;
    const settlesAt = new Date(
      c.cancelledAt.getTime() + env.hotspot.refundProcessingHours * 3600_000
    );

    json.cancellation = {
      cancelledAt: c.cancelledAt,
      message: c.message ?? null,
      refunded: c.refundedCount ?? 0,
      refundedAmount: c.refundedAmount ?? 0,
      refundsFailed: c.refundsFailed ?? 0,
      refundPerPerson: c.refundPerPerson ?? null,
      processingFeePerPerson: c.processingFeePerPerson ?? null,
      refundProcessingHours: env.hotspot.refundProcessingHours,
      refundsSettleBy: settlesAt,
      refundsProcessing: (c.refundedCount ?? 0) > 0 && Date.now() < settlesAt.getTime(),
    };
  } else {
    delete json.cancellation;
  }
  /**
   * The eyebrow above the date — "STARTS SOON", or "STARTS TODAY" on the day.
   *
   * Purely a message; nothing hangs off it. `timing.startsToday` is null unless
   * `?tz=` was sent, because a calendar day belongs to the reader — see
   * `Hotspot.startsWhen`.
   */
  json.timing = hotspot.startsWhen(env.hotspot.startsSoonHours, tz);

  /** "2 teams of 8" beside the counter, null for an activity without teams. */
  json.teamCount = hotspot.teamCount();

  json.location = { ...json.location, lat: lat ?? null, lng: lng ?? null };
  delete json.location.point;

  if (viewer?.lat !== undefined && viewer?.lng !== undefined && lat !== undefined) {
    json.distanceKm = distanceKm(viewer, { lat, lng });
  }

  /**
   * "Get directions" — the one action in the "At a glance" block.
   *
   * On the response because it is derived from fields already here and was being
   * rebuilt per platform on the client, once with the coordinate order swapped —
   * see `directionsFor`. Null on a hotspot with no place yet, which is a draft.
   *
   * The other line in that block, "Add it to your calendar", is a message rather
   * than an action and has no payload. See the note at the top of this file.
   */
  json.directions = directionsFor(hotspot, lat ?? null, lng ?? null);

  const host = profiles?.get(hotspot.hostUserId);
  json.host = host
    ? { userId: hotspot.hostUserId, ...host, note: hotspot.hostNote }
    : { userId: hotspot.hostUserId, note: hotspot.hostNote };

  /**
   * Detail read only: whether the viewer can message the host, and what the
   * chat icon should offer when they cannot. See utils/hostMessaging.js.
   */
  if (hostMessaging !== undefined) json.host.messaging = hostMessaging;

  /**
   * "Verified host · 12 hotspots", the line under the host's name.
   *
   * `identityVerified` already arrives with the profile, so only the count is
   * new. Passed in rather than counted here because this function is called once
   * per card in a twenty-item listing, and a count per card is twenty queries to
   * draw one screen — the caller counts once for the detail read and skips it
   * entirely for lists.
   */
  if (hostStats) {
    json.host.hostedCount = hostStats.hostedCount;
    json.host.identityVerified = Boolean(json.host.identityVerified);
  }

  if (participants) json.participants = participants;
  /**
   * The card's face pile — three people, beside `joinedCount` for the "+16
   * joined" label. Distinct from `participants`, which is the detail screen's
   * 20-strong stack: shipping that for every card on the home screen would be
   * eighty objects to draw twelve faces.
   */
  /**
   * The face pile, resolved **live** with the snapshot as the fallback.
   *
   * `avatarsForCards` reads the name and photo frozen onto each participant row
   * at join time. That snapshot is the right thing to store — it is what keeps a
   * twenty-person stack from becoming twenty profile lookups — but it is the
   * wrong thing to *render*, because it never changes again. Somebody who updates
   * their photo kept the old one on every hotspot they had already joined, for
   * good.
   *
   * So: prefer `profiles`, which the caller has already fetched for this page,
   * and fall back to the snapshot per person. The fallback is not a formality —
   * it is what makes the stack survive user-service being unreachable, which is
   * the property the snapshot was introduced for in the first place.
   *
   * Merged per field rather than per person. A profile that resolves but has no
   * avatar should not drag a stale one back out of the snapshot: `null` there is
   * a real answer, meaning "this person has no photo".
   */
  if (avatars) {
    json.avatars = avatars.map((person) => {
      const live = profiles?.get(person.userId);
      if (!live) return person;

      return {
        userId: person.userId,
        displayName: live.displayName ?? null,
        username: live.username ?? null,
        avatarUrl: live.avatarUrl ?? null,
      };
    });
  }
  if (saved !== undefined) json.isSaved = saved;
  if (joined !== undefined) json.isJoined = joined;
  // "Requested" rather than "Join" on an approval-mode hotspot the viewer has
  // already asked about.
  if (requestState !== undefined) json.requestState = requestState;
  // The viewer's own held seat, so "Pay ₹125 — 4 hours left" needs no second call.
  if (myHold !== undefined) json.myHold = myHold;
  // The Waitlist screen card and the Rate & Review entry point. Detail-only.
  if (myWaitlist !== undefined) json.myWaitlist = myWaitlist;
  if (myReview !== undefined) json.myReview = myReview;
  /**
   * The two timestamps the Request Status timeline prints — "Request sent 12 Aug,
   * 2:10 PM", "Host approved 12 Aug, 4:05 PM".
   *
   * Here as well as on the dedicated status endpoint because the detail screen is
   * what the viewer lands on from a notification, and a screen that shows
   * "Requested" while the timeline behind it is a second fetch away flickers.
   */
  if (myRequest !== undefined) json.myRequest = myRequest;
  /** Whether there is an entry pass to show, without shipping the QR to a listing. */
  if (myPass !== undefined) json.myPass = myPass;

  /**
   * One count cannot answer "how full is this" once seats can be held.
   * `spotsLeft` still drives the join screen; the split is what a host needs to
   * see, because "16 / 16" is a lie when five of those have not paid.
   */
  if (breakdown) {
    json.paidCount = breakdown.paidCount;
    json.reservedCount = breakdown.reservedCount;
  }

  if (isHost) {
    // The draft card prints this list: "Missing: date, cover photo, max spots".
    json.missingForPublish = hotspot.missingForPublish();
    json.canPublish = json.missingForPublish.length === 0;
    /**
     * Which Edit Hotspot fields are greyed out — see utils/editLocks.js. The
     * caller passes a precomputed block when it knows about captured payments
     * (detail read, hosting list); otherwise it is derived from `joinedCount`.
     */
    json.editLocks = editLocks ?? editLockState(hotspot);
    /** The "Hide from profile" row in the card's ⋯ menu — finished hotspots only. */
    json.isHidden = Boolean(hotspot.hiddenAt);
    json.canHide = !hotspot.hiddenAt && ['past', 'cancelled'].includes(json.phase);
  } else {
    for (const field of HOST_ONLY) delete json[field];
    if (json.joinPolicy) delete json.joinPolicy.pendingRequestCount;
  }

  return json;
};
