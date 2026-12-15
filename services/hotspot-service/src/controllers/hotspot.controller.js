import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { HotspotTag, Requirement } from '../models/catalog.model.js';
import { CANCEL_REASONS, Hotspot, cancelReasonLabel } from '../models/hotspot.model.js';
import { OCCUPYING_STATUSES, Participant } from '../models/participant.model.js';
import { Payment } from '../models/payment.model.js';
import { SavedHotspot } from '../models/savedHotspot.model.js';
import { HostSubscription } from '../models/hostSubscription.model.js';
import { Review } from '../models/review.model.js';
import {
  getMyInterestCategoryIds,
  getProfiles,
  resolveCategoryAndActivity,
} from '../services/userService.client.js';
import { HotspotView } from '../models/hotspotView.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { ApiError } from '../utils/ApiError.js';
import { notify } from '../services/notification.client.js';
import { bumpAndRescore, rescoreOnly } from '../utils/trending.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { notifyOpenInvites, releaseExpiredHolds } from '../utils/holds.js';
import { loadOwnHotspot, parseQuery } from '../utils/hostGuard.js';
import { claimSlug } from '../utils/hotspotSlug.js';
import { distanceKm, toHotspotJson } from '../utils/hotspotJson.js';
import { hostMessagingFor } from '../utils/hostMessaging.js';
import { refundBreakdown } from '../utils/fees.js';
import { resolveSchedule, whenWindow } from '../utils/schedule.js';
import { refundAllForHotspot, refundParticipant } from '../utils/refunds.js';
import {
  avatarsForCards,
  fillFromWaitlist,
  holdWindow,
  peopleAhead,
  seatBreakdown,
  seatParticipant,
} from '../utils/seating.js';
import { checkTag } from '../utils/tagModeration.js';
import { notifyHostSubscribers } from '../utils/hostSubscribers.js';
import { assertCanPost, postingStatus, recordCancellation } from '../utils/cancelLimit.js';
import {
  buildFileName,
  buildPublicUrl,
  buildRequirementIconUrl,
  deleteObject,
  putObject,
  slugify,
} from '../utils/storage.js';
import {
  areasQuerySchema,
  hostingQuerySchema,
  joinedQuerySchema,
  listHotspotsQuerySchema,
  recommendedQuerySchema,
  trendingSearchQuerySchema,
  teamSizeDivides,
  viewSchema,
} from '../validators/hotspot.validator.js';
import { attendeeState } from '../utils/attendeeState.js';
import {
  attemptedLockedFields,
  capturedPaymentHotspotIds,
  editLockState,
  hasCapturedPayment,
} from '../utils/editLocks.js';
import { assertNotBlocked } from '../utils/blocking.js';
import { releaseSeat } from '../utils/leave.js';
import { hostedCountFilter } from '../utils/hostedVisibility.js';
import { hostCardActions } from '../utils/hostActions.js';
import { passStatus } from '../utils/entryPass.js';
import { assertCanView, visibilityClause } from '../utils/visibility.js';
import { assertCanPublishPaid, assertUsablePayoutAccount, payoutAccountListJson } from '../utils/payoutAccount.js';
import { pageMeta, readPagination } from '../utils/pagination.js';
import { keysetPage } from '../utils/keysetCursor.js';
import { hotspotChanged, hotspotPublished } from '../services/chat.client.js';

const EARTH_RADIUS_KM = 6371;
/** Most matches a distance-ordered text search ranks — see `listHotspots`. */
const SEARCH_DISTANCE_CAP = 500;

/**
 * Turns the ids the create form submitted into the denormalised copies stored on
 * the hotspot, refusing anything that does not belong to the chosen activity.
 *
 * The pairing check is the same reason `resolveCategoryAndActivity` refuses
 * "Football under Music": the form is a cascade, so a requirement left selected
 * after the host changed the activity is a stale value, not a choice. Accepting
 * it would print "Bring: Yoga Mat" on a football match.
 *
 * `activitySlug` is optional only because a draft may not have an activity yet.
 * Once one is set the check always runs — publishing goes through the same
 * function.
 */
const resolveRequirements = async (requirementIds = [], activitySlug = null) => {
  const unique = [...new Set(requirementIds.map(String))];
  if (!unique.length) return [];

  const found = await Requirement.find({ _id: { $in: unique }, isActive: true });
  if (found.length !== unique.length) {
    throw new ApiError(400, 'One or more requirements do not exist');
  }

  if (activitySlug) {
    const stale = found.filter(
      (item) =>
        item.activities.length && !item.activities.some((entry) => entry.slug === activitySlug)
    );
    if (stale.length) {
      throw new ApiError(
        400,
        `Not valid for this activity: ${stale.map((item) => item.label).join(', ')}`
      );
    }
  }

  return found.map((item) => ({
    id: String(item._id),
    slug: item.slug,
    label: item.label,
    iconUrl: buildRequirementIconUrl(item.iconKeyFor(activitySlug)),
    isOptional: item.isOptionalFor(activitySlug),
  }));
};

/**
 * Keeps only the requirements already on a hotspot that survive a change of
 * activity, for the edit that moves the activity without resending them.
 *
 * Drops rather than throws, and drops rather than keeping: the stored copies are
 * denormalised, so a row deactivated since the hotspot was created simply falls
 * out here too.
 */
const resolveStaleRequirements = async (current = [], activitySlug) => {
  if (!current.length) return [];

  const ids = current.map((item) => String(item.id));
  const valid = await Requirement.find({
    _id: { $in: ids },
    isActive: true,
    ...Requirement.filterForActivity(activitySlug),
  }).select('_id iconKey activities');

  // Icons are per activity, so a kept requirement takes the new activity's
  // artwork. Label and optional flag stay as frozen.
  const byId = new Map(valid.map((item) => [String(item._id), item]));
  return current
    .filter((item) => byId.has(String(item.id)))
    .map((item) => {
      const plain = typeof item.toObject === 'function' ? item.toObject() : item;
      const row = byId.get(String(plain.id));
      return { ...plain, iconUrl: buildRequirementIconUrl(row.iconKeyFor(activitySlug)) };
    });
};

/**
 * Refuses the tags that must not be written at all.
 *
 * Runs **before** the hotspot is saved, not alongside the catalog write that
 * happens afterwards. Rejecting a tag after the hotspot exists would leave the
 * host with a created event and an error message, which reads as a failure that
 * somehow also succeeded.
 *
 * Two reasons to refuse. The wordlist in `checkTag` catches the obvious, and a
 * tag an admin has already **rejected** is refused by slug — otherwise the next
 * host to type it would recreate the row and moderation would be a treadmill.
 *
 * Says which tag and why, because "invalid tags" in a form with six chips is not
 * something a host can act on.
 */
const assertTagsAllowed = async (tags = []) => {
  if (!tags.length) return;

  for (const label of tags) {
    const reason = checkTag(label);
    if (reason) throw new ApiError(400, `"${String(label).trim()}": ${reason}`);
  }

  const slugs = [...new Set(tags.map(slugify).filter(Boolean))];
  const rejected = await HotspotTag.find({ slug: { $in: slugs }, status: 'rejected' }).select(
    'label'
  );

  if (rejected.length) {
    throw new ApiError(400, `Not allowed as a tag: ${rejected.map((t) => t.label).join(', ')}`);
  }
};

/**
 * Writes the tags a hotspot used back to the catalog, so an unknown one becomes a
 * candidate suggestion rather than vanishing.
 *
 * A new tag is born `pending` and is **not** shown to other hosts. It is promoted
 * to `approved` once `usageCount` reaches the threshold, on the theory that a
 * phrase several unconnected hosts reach for independently is a real one; an
 * admin can approve sooner or reject outright. So this function grows the queue —
 * it never publishes anything by itself.
 *
 * `usageCount` decides both that promotion and the ordering of the chips, which
 * makes it a number worth getting right. It counts **hotspots**, not writes:
 *
 *   - Tags are deduplicated by slug first, so sending "Casual play" twice in one
 *     array counts once.
 *   - `previous` carries the tags the hotspot already had, so an edit only
 *     records what is genuinely new. Without it a host who saves five times
 *     drives their own tag past the approval threshold on their own.
 */
const recordTags = async (tags = [], previous = []) => {
  const before = new Set(previous.map(slugify).filter(Boolean));

  const fresh = new Map();
  for (const label of tags) {
    const slug = slugify(label);
    if (!slug || before.has(slug) || fresh.has(slug)) continue;
    fresh.set(slug, label.trim());
  }
  if (!fresh.size) return;

  await Promise.all(
    [...fresh].map(([slug, label]) =>
      HotspotTag.findOneAndUpdate(
        // `status` is in the filter as well as the update, so a rejected row can
        // never be resurrected by a counter bump — `assertTagsAllowed` already
        // refused it, and this is the second lock on the same door.
        { slug, status: { $ne: 'rejected' } },
        {
          $setOnInsert: { slug, label, isCustom: true, status: 'pending' },
          $inc: { usageCount: 1 },
        },
        { upsert: true }
      )
    )
  );

  await promoteTags([...fresh.keys()]);
};

/**
 * Promotes pending tags that have reached the usage threshold.
 *
 * A separate pass rather than logic inside the upsert because the decision needs
 * the *resulting* count, which the same update cannot read. Runs only over the
 * slugs just touched, so it is a single bounded query rather than a sweep.
 *
 * A threshold of 0 disables automatic promotion: every tag then waits for an
 * admin, which is the setting to use if the queue is being actively worked.
 */
const promoteTags = async (slugs) => {
  const threshold = env.hotspot.tagApprovalThreshold;
  if (!threshold || !slugs.length) return;

  await HotspotTag.updateMany(
    { slug: { $in: slugs }, status: 'pending', usageCount: { $gte: threshold } },
    { $set: { status: 'approved' } }
  );
};

// --- create and manage -----------------------------------------------------

export const createHotspot = asyncHandler(async (req, res) => {
  const { categoryId, activityId, requirementIds, tags, pricing, location, ...rest } = req.body;

  // Before any work: a host inside a cancel-limit block cannot publish. Drafts
  // stay open to them — POST /hotspots/drafts is not guarded.
  await assertCanPost(req.user.id);

  await assertTagsAllowed(tags ?? []);
  // A free hotspot pays nobody, so it keeps no payout account and none is checked.
  rest.payoutAccountId =
    pricing?.mode === 'paid' ? await assertUsablePayoutAccount(req.user.id, rest.payoutAccountId ?? null) : null;
  if (pricing?.mode === 'paid') await assertCanPublishPaid(req.user.id, rest.payoutAccountId);

  const resolved = await resolveCategoryAndActivity(req.accessToken, categoryId, activityId);
  const requirements = await resolveRequirements(requirementIds, resolved.activity.slug);

  const hotspot = new Hotspot({
    ...rest,
    hostUserId: req.user.id,
    category: resolved.category,
    activity: resolved.activity,
    requirements,
    tags: tags ?? [],
    location: {
      name: location.name,
      addressNote: location.addressNote,
      city: location.city,
      locationType: location.locationType,
      point: { type: 'Point', coordinates: [location.lng, location.lat] },
    },
    pricing: pricing ?? { mode: 'free' },
    // The host does not take one of their own spots — see utils/seating.js. Every
    // spot is for somebody else, which is what makes maxSpots × splitPerPerson
    // add up to totalCost.
    joinedCount: 0,
  });

  hotspot.recalculatePricing();
  hotspot.slug = await claimSlug(hotspot.name, hotspot.startsAt);
  if (hotspot.pricing.mode === 'paid') hotspot.revenue.payoutStatus = 'pending';

  // The cover is written **before** the save, not after, so a hotspot is never
  // published without one. Uploading afterwards left a window — and, if that
  // second call failed, a permanent state — where a live hotspot sat in the feed
  // with no image, even though `PUBLISH_REQUIREMENTS` lists the cover as
  // mandatory. Sending it with the fields is what closes that.
  if (req.file) {
    hotspot.coverKey = await storeCover(req.file, { name: hotspot.name, id: hotspot._id });
  }

  try {
    await hotspot.save();
  } catch (error) {
    // Nothing references the object yet, so a failed save must not leave it on
    // disk to be swept up by hand later.
    if (hotspot.coverKey) await deleteObject({ key: hotspot.coverKey });
    throw error;
  }

  // The host's own profile, for the response's host block. No participant row is
  // written for them.
  const profiles = await getProfiles(req.accessToken, [req.user.id]);

  if (tags?.length) await recordTags(tags);

  // Not awaited: subscribers hearing about it must not slow the host's Create button.
  notifyHostSubscribers(hotspot, { accessToken: req.accessToken, hostProfile: profiles.get(req.user.id) });
  // The group chat exists from the first minute, with the host in it.
  hotspotPublished(hotspot._id);

  res
    .status(201)
    .json({ success: true, data: toHotspotJson(hotspot, { profiles, joined: false, isHost: true }) });
});

/**
 * "Continue editing" — parking a half-filled create form.
 *
 * Its own endpoint rather than `POST /hotspots` with a flag, because the two
 * take different bodies. A draft accepts almost nothing as mandatory and skips
 * the date rules; publishing applies all of them. Expressing that as one schema
 * would mean a conditional validator whose lenient branch is one typo away from
 * letting a real hotspot through unchecked.
 */
export const createDraft = asyncHandler(async (req, res) => {
  const { categoryId, activityId, requirementIds, tags, pricing, location, ...rest } = req.body;

  await assertTagsAllowed(tags ?? []);
  // A free hotspot pays nobody, so it keeps no payout account and none is checked.
  rest.payoutAccountId =
    pricing?.mode === 'paid' ? await assertUsablePayoutAccount(req.user.id, rest.payoutAccountId ?? null) : null;

  const resolved =
    categoryId && activityId
      ? await resolveCategoryAndActivity(req.accessToken, categoryId, activityId)
      : null;

  const hotspot = new Hotspot({
    ...rest,
    hostUserId: req.user.id,
    status: 'draft',
    category: resolved?.category,
    activity: resolved?.activity,
    requirements: requirementIds
      ? await resolveRequirements(requirementIds, resolved?.activity.slug ?? null)
      : [],
    tags: tags ?? [],
    pricing: pricing ?? { mode: 'free' },
    joinedCount: 0,
  });

  if (location) {
    hotspot.location = {
      name: location.name,
      addressNote: location.addressNote,
      city: location.city,
      locationType: location.locationType,
      ...(location.lat !== undefined && location.lng !== undefined
        ? { point: { type: 'Point', coordinates: [location.lng, location.lat] } }
        : {}),
    };
  }

  hotspot.recalculatePricing();

  if (req.file) {
    hotspot.coverKey = await storeCover(req.file, { name: hotspot.name, id: hotspot._id });
  }

  // No slug yet. A draft has no settled name or date, and claiming the good slug
  // for something that may never be published takes it out of circulation.
  try {
    await hotspot.save();
  } catch (error) {
    if (hotspot.coverKey) await deleteObject({ key: hotspot.coverKey });
    throw error;
  }

  const profiles = await getProfiles(req.accessToken, [req.user.id]);

  if (tags?.length) await recordTags(tags);

  res.status(201).json({
    success: true,
    data: toHotspotJson(hotspot, { profiles, joined: false, isHost: true }),
  });
});

/**
 * Draft to published — the "Continue editing" flow's last step.
 *
 * The completeness check lives on the model rather than in a zod schema because
 * the same list is printed on the draft card. A validator would answer "is this
 * valid" with a 400; the host needs to know *which three things* are missing,
 * and they need to read the same answer in both places.
 */
export const publishHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.status !== 'draft') {
    throw new ApiError(409, `This hotspot is already ${hotspot.status}`);
  }

  const missing = hotspot.missingForPublish();
  if (missing.length) {
    throw new ApiError(422, `Still missing: ${missing.join(', ')}`, { missingForPublish: missing });
  }

  await assertCanPost(req.user.id);
  // A draft's payout account may have been removed or rejected since it was picked.
  if (hotspot.pricing.mode === 'paid' && hotspot.payoutAccountId) {
    await assertUsablePayoutAccount(req.user.id, hotspot.payoutAccountId);
  }
  if (hotspot.pricing.mode === 'paid') await assertCanPublishPaid(req.user.id, hotspot.payoutAccountId ?? null);

  // Re-applied here rather than at draft-save time: a date typed wrong should be
  // saveable and fixable, and only stop you on the way out.
  if (hotspot.endsAt <= hotspot.startsAt) throw new ApiError(422, 'endsAt must be after startsAt');
  if (hotspot.startsAt.getTime() <= Date.now()) {
    throw new ApiError(422, 'startsAt must be in the future — pick a new date before publishing');
  }

  hotspot.status = 'published';
  hotspot.slug = await claimSlug(hotspot.name, hotspot.startsAt, { excludeId: hotspot._id });
  if (hotspot.pricing.mode === 'paid') hotspot.revenue.payoutStatus = 'pending';
  await hotspot.save();
  await Hotspot.updateOne({ _id: hotspot._id }, rescoreOnly());

  const profiles = await getProfiles(req.accessToken, [req.user.id]);
  notifyHostSubscribers(hotspot, { accessToken: req.accessToken, hostProfile: profiles.get(req.user.id) });
  hotspotPublished(hotspot._id);
  res.status(200).json({
    success: true,
    message: 'Published',
    data: toHotspotJson(hotspot, { profiles, isHost: true }),
  });
});

/**
 * Stores a cover image and returns its key.
 *
 * Shared by the create call and the standalone upload so the naming convention
 * lives in one place — a cover uploaded during create and one uploaded a day
 * later should be indistinguishable on disk.
 */
const storeCover = async (file, { name, id }) => {
  const fileName = buildFileName({
    kind: 'cover',
    parts: [name, String(id).slice(-8)],
    mimeType: file.mimetype,
    originalName: file.originalname,
  });

  return putObject({ folder: 'covers', fileName, buffer: file.buffer });
};

export const uploadCoverPhoto = asyncHandler(async (req, res) => {
  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId !== req.user.id) {
    throw new ApiError(403, 'Only the host can change the cover photo');
  }

  const key = await storeCover(req.file, { name: hotspot.name, id: hotspot._id });

  const previous = hotspot.coverKey;
  hotspot.coverKey = key;
  await hotspot.save();
  if (previous && previous !== key) await deleteObject({ key: previous });

  res.status(201).json({ success: true, data: toHotspotJson(hotspot, { isHost: true }) });
});

export const updateHotspot = asyncHandler(async (req, res) => {
  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId !== req.user.id) {
    throw new ApiError(403, 'Only the host can edit this hotspot');
  }
  if (hotspot.status === 'cancelled') {
    throw new ApiError(409, 'This hotspot has been cancelled');
  }

  const { categoryId, activityId, requirementIds, tags, location, pricing, isFeatured, ...rest } =
    req.body;

  /**
   * Edit Hotspot's lock (option A, ruled 1 Oct 2026) — the one rule for what may
   * change once somebody is in. See utils/editLocks.js.
   *
   * Price, date & time and location are frozen once `joinedCount > 0` (or a
   * captured payment is still held). This supersedes the older "time is locked
   * once anybody has paid" check: one rule, the same one `editLocks` on the
   * host's GET reports, so the greyed fields and the 409 can never disagree.
   * Values are compared, not tested for presence — the Edit screen re-sends the
   * whole form and an unchanged price riding along must not fail the save.
   */
  const lock = editLockState(hotspot, {
    hasCapturedPayment: hotspot.status !== 'draft' && (await hasCapturedPayment(hotspot._id)),
  });
  if (lock.locked) {
    const lockedFields = attemptedLockedFields(hotspot, { ...rest, pricing, location });
    if (lockedFields.length) {
      throw new ApiError(409, lock.reason, {
        code: 'HOTSPOT_FIELDS_LOCKED',
        lockedFields,
        joinedCount: hotspot.joinedCount,
      });
    }
  }

  if (tags) await assertTagsAllowed(tags);
  // Moving to free drops the payout account; the model clears it on save too.
  if ((pricing?.mode ?? hotspot.pricing.mode) !== 'paid') {
    rest.payoutAccountId = null;
  } else if (rest.payoutAccountId !== undefined) {
    rest.payoutAccountId = await assertUsablePayoutAccount(req.user.id, rest.payoutAccountId);
  }
  // A live hotspot turning paid, or switching account, passes the paid-publish gate too.
  if (
    hotspot.status === 'published' &&
    (pricing?.mode ?? hotspot.pricing.mode) === 'paid' &&
    (hotspot.pricing.mode !== 'paid' || rest.payoutAccountId !== undefined)
  ) {
    await assertCanPublishPaid(req.user.id, rest.payoutAccountId !== undefined ? rest.payoutAccountId : (hotspot.payoutAccountId ?? null));
  }

  const previousActivityId = hotspot.activity?.id ?? null;

  if (categoryId && activityId) {
    const resolved = await resolveCategoryAndActivity(req.accessToken, categoryId, activityId);
    hotspot.category = resolved.category;
    hotspot.activity = resolved.activity;
  }

  if (requirementIds) {
    hotspot.requirements = await resolveRequirements(
      requirementIds,
      hotspot.activity?.slug ?? null
    );
  } else if (hotspot.activity?.id && hotspot.activity.id !== previousActivityId) {
    // The activity moved and the client did not resend the requirements, so what
    // is on the document was chosen for the old one. Re-resolving against the new
    // activity drops the tiles that no longer apply — a football match that used
    // to be cricket must not keep asking people to bring a bat. Silent because
    // the alternative is rejecting an edit the host has no way to fix without
    // knowing which of their tiles went stale.
    hotspot.requirements = await resolveStaleRequirements(
      hotspot.requirements,
      hotspot.activity.slug
    );
  }

  if (tags) {
    const previousTags = [...hotspot.tags];
    hotspot.tags = tags;
    await recordTags(tags, previousTags);
  }

  if (location) {
    if (location.name !== undefined) hotspot.location.name = location.name;
    if (location.addressNote !== undefined) hotspot.location.addressNote = location.addressNote;
    if (location.city !== undefined) hotspot.location.city = location.city;
    if (location.locationType !== undefined) hotspot.location.locationType = location.locationType;
    if (location.lat !== undefined && location.lng !== undefined) {
      hotspot.location.point = { type: 'Point', coordinates: [location.lng, location.lat] };
    }
  }

  // Checked before the assignment, not after: validating a value you have
  // already written onto the document is one refactor away from a silent bug.
  // Shrinking below the number of people already in is not a resize, it is data
  // loss — someone would lose their place.
  if (rest.maxSpots !== undefined && rest.maxSpots < hotspot.joinedCount) {
    throw new ApiError(
      409,
      `Cannot reduce to ${rest.maxSpots} spots — ${hotspot.joinedCount} people have already joined`
    );
  }

  /**
   * The team-size check has to run here rather than in the schema, because either
   * half of the pair can arrive alone.
   *
   * A PATCH sending only `maxSpots: 14` on a hotspot already set to eight per
   * team is exactly as broken as sending both together — and the validator cannot
   * see the stored value. Resolving both against the document first is what makes
   * one rule cover all three shapes of the edit.
   */
  const effectiveMaxSpots = rest.maxSpots ?? hotspot.maxSpots;
  const effectiveTeamSize = rest.teamSize !== undefined ? rest.teamSize : hotspot.teamSize;
  if (!teamSizeDivides(effectiveMaxSpots, effectiveTeamSize)) {
    throw new ApiError(
      400,
      `${effectiveMaxSpots} spots does not divide evenly by ${effectiveTeamSize} per team`
    );
  }

  Object.assign(hotspot, rest);

  if (pricing) hotspot.pricing = { ...hotspot.pricing.toObject(), ...pricing };
  // Featuring is an editorial decision, not something a host grants themselves.
  if (isFeatured !== undefined && req.user.role === 'admin') hotspot.isFeatured = isFeatured;

  /**
   * Spots stay editable under the lock, but the price per person does not.
   *
   * `splitPerPerson` is derived as `totalCost / maxSpots`, so on a paid hotspot a
   * new spot count would silently re-price every seat — "₹200 per person" on the
   * Edit screen is exactly the figure the lock promises not to move. So while
   * locked, the per-person price is held and `totalCost` follows the new count
   * instead (16 × ₹200 → 20 × ₹200).
   */
  if (lock.locked && hotspot.pricing.mode === 'paid' && rest.maxSpots !== undefined) {
    hotspot.pricing.totalCost = (hotspot.pricing.splitPerPerson ?? 0) * hotspot.maxSpots;
  }

  hotspot.recalculatePricing();

  /**
   * A renamed or rescheduled hotspot gets a new slug, and the old one stops
   * working.
   *
   * That is the right trade for a link whose whole value is being readable: a
   * link saying `football-24aug` for something now happening in September is
   * worse than a link that 404s. Only published hotspots are re-slugged — a
   * draft has no link to break.
   */
  if (hotspot.status !== 'draft' && (rest.name !== undefined || rest.startsAt !== undefined)) {
    hotspot.slug = await claimSlug(hotspot.name, hotspot.startsAt, { excludeId: hotspot._id });
  }

  await hotspot.save();

  // More spots is a seat coming back for everybody on the waitlist.
  if (rest.maxSpots !== undefined && hotspot.status === 'published') {
    const promoted = await fillFromWaitlist(hotspot._id);
    if (promoted.length) hotspot.joinedCount += promoted.length;
  }

  const profiles = await getProfiles(req.accessToken, [hotspot.hostUserId]);
  // Chat slice 8: name, time or place may have changed — the group header and its pin follow.
  hotspotChanged(hotspot._id, 'updated');

  res.status(200).json({
    success: true,
    data: toHotspotJson(hotspot, {
      profiles,
      isHost: true,
      editLocks: editLockState(hotspot, { hasCapturedPayment: lock.locked && !hotspot.joinedCount }),
    }),
  });
});

/**
 * The Visibility and "Close entries" rows in the manage sheet.
 *
 * Separate from the general edit because it is the one setting a host changes
 * while the hotspot is running, often minutes before it starts, and PATCHing the
 * whole hotspot to flip one switch would mean re-validating dates that are now
 * in the past.
 */
export const updateJoinPolicy = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  if (hotspot.status === 'cancelled') throw new ApiError(409, 'This hotspot has been cancelled');

  /**
   * Only the Close entries switch. `mode` is fixed at `approval` for every
   * hotspot and the validator refuses any attempt to send it.
   *
   * Closing does not touch what is already waiting: requests stay pending and the
   * badge keeps showing. The host may still approve somebody they had been
   * thinking about — closing stops *new* asks, it is not a decision about the
   * people who already asked.
   */
  hotspot.joinPolicy.closed = req.body.closed;
  await hotspot.save();

  res.status(200).json({
    success: true,
    data: {
      mode: hotspot.joinPolicy.mode,
      closed: hotspot.joinPolicy.closed,
      pendingRequestCount: hotspot.joinPolicy.pendingRequestCount,
    },
  });
});

/**
 * "Duplicate hotspot — reuse these settings", and "Run this hotspot again" at
 * the foot of the insights screen.
 *
 * Copies the settings and nothing else: no participants, no requests, no
 * takings, no funnel. Those belong to the event that happened. The new one comes
 * back as a **draft** with no date, because the one thing a duplicate certainly
 * needs is a new date, and handing back something publishable with last month's
 * date is how a host accidentally re-runs a past event.
 */
export const duplicateHotspot = asyncHandler(async (req, res) => {
  const source = await loadOwnHotspot(req.params.id, req.user.id);

  /**
   * The Duplicate Hotspot form (screen 73) sends its overrides in this call.
   *
   * Previously the body was ignored: the copy came back as a draft with the old
   * date and the host had to PATCH it. That is two round trips and a window in
   * which a draft carries a date in the past, which `missingForPublish` then
   * reports as "date" — confusing, because they had just set one.
   *
   * Everything absent falls back to the source, which is what the form's
   * "Carried over from the original" chips promise: category, activity, tags,
   * requirements and cover are not settable here at all.
   */
  const over = req.body ?? {};

  /**
   * The duplicate form sends the same three controls as the create form — one
   * date, two times — so it is resolved the same way rather than by a second
   * rule that could drift from the first.
   *
   * All three or none: a start time with no date has nothing to attach to, and
   * carrying the *source* hotspot's date forward under a new time is exactly the
   * "duplicated into the past" state this endpoint exists to avoid.
   */
  const sentSchedule = [over.date, over.startTime, over.endTime].filter((f) => f !== undefined);
  if (sentSchedule.length && sentSchedule.length < 3) {
    throw new ApiError(400, 'Send date, startTime and endTime together');
  }

  const schedule = sentSchedule.length
    ? resolveSchedule({
        date: over.date,
        startTime: over.startTime,
        endTime: over.endTime,
        timezone: over.timezone ?? env.hotspot.defaultTimezone,
      })
    : null;

  if (sentSchedule.length && !schedule) {
    throw new ApiError(400, 'date must look like 2026-09-20 and the times like 10:00AM or 22:00');
  }
  if (schedule && schedule.endsAt.getTime() <= schedule.startsAt.getTime()) {
    throw new ApiError(400, 'End time must be different from the start time');
  }

  const copy = new Hotspot({
    hostUserId: req.user.id,
    // Publishable when the form supplied a date, a draft when it did not — the
    // design's button says "Create Duplicate", not "Save as draft".
    status: schedule ? 'published' : 'draft',
    duplicatedFrom: source._id,
    name: over.name ?? source.name,
    // Carried over like the description. The pitch line belongs to the activity,
    // not to the date, so a re-run of the same hotspot keeps it.
    heading: over.heading ?? source.heading ?? null,
    description: source.description,
    coverKey: source.coverKey,
    category: source.category,
    activity: source.activity,
    requirements: source.requirements,
    tags: source.tags,
    // Plain object, not the live nested path off the source document. Handing
    // Mongoose another document's subtree is how two hotspots end up sharing one
    // object and an edit to the copy silently moves the original.
    location: (() => {
      const base = source.location?.toObject?.() ?? { ...source.location };
      if (!over.location) return base;
      const { lat, lng, ...rest } = over.location;
      return {
        ...base,
        ...rest,
        ...(lat !== undefined && lng !== undefined
          ? { point: { type: 'Point', coordinates: [lng, lat] } }
          : {}),
      };
    })(),
    startsAt: schedule?.startsAt,
    endsAt: schedule?.endsAt,
    maxSpots: over.maxSpots ?? source.maxSpots,
    /**
     * Carried over, and previously not.
     *
     * `visibility`, `teamSize` and `arriveMinutesEarly` were added to the model
     * after this function was written, so a duplicate silently reverted all three
     * to their defaults — a connections-only hotspot came back public, which is
     * the wrong direction for a privacy setting to drift on its own.
     */
    visibility: over.visibility ?? source.visibility ?? 'public',
    teamSize: over.teamSize !== undefined ? over.teamSize : (source.teamSize ?? null),
    arriveMinutesEarly: over.arriveMinutesEarly ?? source.arriveMinutesEarly ?? 10,
    pricing: over.pricing
      ? {
          mode: over.pricing.mode ?? source.pricing.mode,
          currency: over.pricing.currency ?? source.pricing.currency,
          totalCost: over.pricing.totalCost ?? source.pricing.totalCost,
        }
      : { mode: source.pricing.mode, currency: source.pricing.currency, totalCost: source.pricing.totalCost },
    // The copy pays into the same account, unless the form picked another or
    // that account can no longer take payouts (then the default). A free copy
    // keeps none.
    payoutAccountId:
      (over.pricing?.mode ?? source.pricing.mode) !== 'paid'
        ? null
        : over.payoutAccountId !== undefined
        ? await assertUsablePayoutAccount(req.user.id, over.payoutAccountId === '' ? null : over.payoutAccountId)
        : await assertUsablePayoutAccount(req.user.id, source.payoutAccountId ?? null).catch(() => null),
    // `mode` is a constant now — every hotspot is approval-only. Read from the
    // source rather than defaulted to `open`, which no longer exists as a policy.
    joinPolicy: { mode: source.joinPolicy?.mode ?? 'approval', closed: false },
    hostNote: source.hostNote,
    joinedCount: 0,
  });

  if (!teamSizeDivides(copy.maxSpots, copy.teamSize)) {
    throw new ApiError(
      400,
      `${copy.maxSpots} spots does not divide evenly by ${copy.teamSize} per team`
    );
  }

  copy.recalculatePricing();
  // A duplicate that goes live is a new hotspot like any other; a draft copy is not.
  if (copy.status !== 'draft') await assertCanPost(req.user.id);
  if (copy.status !== 'draft' && copy.pricing.mode === 'paid') await assertCanPublishPaid(req.user.id, copy.payoutAccountId ?? null);
  // A published duplicate needs its own slug; a draft gets one when it publishes.
  if (copy.status !== 'draft') copy.slug = await claimSlug(copy.name, copy.startsAt);
  if (copy.pricing.mode === 'paid') copy.revenue.payoutStatus = 'pending';
  await copy.save();

  const profiles = await getProfiles(req.accessToken, [req.user.id]);
  // A duplicate published straight away is exactly the "host repeats the event"
  // the notify-me toggle is for. A draft copy notifies when it is published.
  notifyHostSubscribers(copy, { accessToken: req.accessToken, hostProfile: profiles.get(req.user.id) });
  if (copy.status !== 'draft') hotspotPublished(copy._id);

  res.status(201).json({
    success: true,
    message:
      copy.status === 'draft'
        ? 'Duplicated as a draft — set a new date to publish'
        : 'Duplicated and published',
    data: toHotspotJson(copy, { profiles, joined: false, isHost: true }),
  });
});

/**
 * Loads a hotspot the caller is allowed to cancel, or explains why not.
 *
 * Shared by the preview and the cancellation itself so the two cannot disagree
 * about who is permitted — a preview that renders for somebody the cancel then
 * rejects is a screen that exists only to produce a 403.
 */
const loadCancellable = async (req) => {
  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId !== req.user.id && req.user.role !== 'admin') {
    throw new ApiError(403, 'Only the host can cancel this hotspot');
  }
  return hotspot;
};

/**
 * The apology the host is handed, already written.
 *
 * A default rather than an empty box, because the screen shows a filled-in
 * message with an edit pencil beside it — and because the paragraph nobody wants
 * to write is the one about the money, which has to be right. It names the
 * refund, names the fee that is not coming back, and does not promise a date the
 * provider has not committed to.
 *
 * The fee sentence is dropped entirely when there is no fee. "The payment
 * processing fee of ₹0 isn't refundable" is the sort of line that gets
 * screenshotted.
 */
const draftApology = (hotspot, { refund, processingFee: fee, currency, hours, refundsFailed = 0 }) => {
  const money = (n) => `${currency === 'INR' ? '₹' : ''}${n}`;
  const paid = hotspot.pricing?.mode === 'paid' && refund > 0;
  const feeLine = fee > 0 ? ` Please note the ${money(fee)} payment processing fee isn't refundable.` : '';

  return [
    `Hi everyone, I'm really sorry, but I've had to cancel ${hotspot.name}. I know this is disappointing and I appreciate your understanding.`,
    // One message goes to everybody, so when any refund was refused it promises
    // only what is true for all of them: the refund is being worked on.
    paid && refundsFailed
      ? `Your refund of ${money(refund)} for your spot is being processed. If it is delayed, it will be retried automatically until it reaches you.${feeLine}`
      : paid
        ? `You'll receive a refund of ${money(refund)} for your spot within ${hours} hours.${feeLine}`
        : null,
    'Thank you for being part of Chum — hope to see you at the next one.',
  ]
    .filter(Boolean)
    .join('\n\n');
};


/** AD-4: the default message when the chum team cancels, written as chum. */
const draftAdminNotice = (hotspot, { refund, processingFee: fee, currency, hours, refundsFailed = 0 }) => {
  const money = (n) => `${currency === 'INR' ? '₹' : ''}${n}`;
  const paid = hotspot.pricing?.mode === 'paid' && refund > 0;
  const feeLine = fee > 0 ? ` The ${money(fee)} payment processing fee isn't refundable.` : '';
  return [
    `Hi, the Chum team has cancelled ${hotspot.name}. We're sorry for the change of plans.`,
    paid && refundsFailed
      ? `Your refund of ${money(refund)} is being processed. If it is delayed, it will be retried automatically until it reaches you.${feeLine}`
      : paid
        ? `You'll receive a refund of ${money(refund)} for your spot within ${hours} hours.${feeLine}`
        : null,
    'If you have questions, write to us from Help & support.',
  ]
    .filter(Boolean)
    .join('\n\n');
};

/**
 * What cancelling would do, before it is done.
 *
 * The screen behind "Cancel hotspot" is not a confirmation dialog — it prints
 * how many people are affected, the per-person refund broken into paid, fee and
 * refund, and a drafted apology in an editable box. None of that is derivable
 * from the hotspot the client already has: the refund figure depends on the fee
 * rate frozen on each payment, and the headcount depends on holds that may have
 * lapsed since the last read.
 *
 * Read-only and safe to call repeatedly — nothing here writes, so a host who
 * opens the screen and backs out has cancelled nothing.
 */
export const getCancelPreview = asyncHandler(async (req, res) => {
  const hotspot = await loadCancellable(req);

  if (hotspot.status === 'cancelled') {
    throw new ApiError(409, 'This hotspot is already cancelled');
  }

  // Lapsed holds are not attendees. Released first so the count on screen is the
  // number of people who will actually be told.
  await releaseExpiredHolds(hotspot._id);

  const [enrolled, paidRows] = await Promise.all([
    Participant.countDocuments({
      hotspot: hotspot._id,
      status: { $in: OCCUPYING_STATUSES },
      userId: { $ne: hotspot.hostUserId },
    }),
    Participant.find({ hotspot: hotspot._id, 'payment.status': 'paid' })
      .select('payment.amount payment.currency')
      .lean(),
  ]);

  const currency = hotspot.pricing?.currency ?? 'INR';
  const perPerson = refundBreakdown(hotspot.pricing?.splitPerPerson ?? 0, currency);

  /**
   * Summed per row rather than multiplied out, for the same reason `expected` on
   * the payments screen is: everybody was charged what the price was on the day
   * they joined, and a host who raised it since would be shown a total they are
   * not actually refunding.
   */
  const totals = paidRows.reduce(
    (acc, row) => {
      const line = refundBreakdown(row.payment?.amount ?? 0, currency);
      acc.refund += line.refund;
      acc.processingFee += line.processingFee;
      return acc;
    },
    { refund: 0, processingFee: 0 }
  );

  res.status(200).json({
    success: true,
    data: {
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        startsAt: hotspot.startsAt,
        locationName: hotspot.location?.name ?? null,
      },
      /** "This message will be sent to all 16 people enrolled in this hotspot." */
      recipients: enrolled,
      /** How many of those actually paid, which is a smaller number on a hotspot with holds. */
      refundable: paidRows.length,
      perPerson,
      totals: { ...totals, currency },
      refundProcessingHours: env.hotspot.refundProcessingHours,
      /** The reason chips, keys and labels in order. Send the key back as `reason`. */
      reasons: CANCEL_REASONS,
      /**
       * The warning under the buttons — "If you frequently cancel 3 hotspots,
       * you won't be able to post hotspots for a while". `recent` is how many
       * counted cancellations are already inside the window; `counts` is whether
       * this one would count (only if somebody holds a seat); `wouldBlock` is
       * whether confirming would start a block, and `blockedUntil` its end.
       */
      cancelLimit: await (async () => {
        const status = await postingStatus(hotspot.hostUserId);
        const counts = hotspot.hostUserId === req.user.id && enrolled > 0;
        const wouldBlock = Boolean(status.limit) && counts && status.recent + 1 >= status.limit;
        return {
          limit: status.limit,
          windowDays: status.windowDays,
          blockDays: status.blockDays,
          recent: status.recent,
          counts,
          wouldBlock,
          blockedUntil: wouldBlock ? new Date(Date.now() + status.blockDays * 86_400_000) : null,
        };
      })(),
      message: draftApology(hotspot, {
        refund: perPerson.refund,
        processingFee: perPerson.processingFee,
        currency,
        hours: env.hotspot.refundProcessingHours,
      }),
    },
  });
});

export const cancelHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadCancellable(req);

  /**
   * Cancelling twice is not an error worth a 409 — it is a host tapping a button
   * on a stale screen, and the honest answer is that the hotspot is cancelled.
   * Returning early rather than falling through matters: the refund pass below
   * is idempotent, but a second run would overwrite the recorded message and
   * tallies of the first with zeroes.
   */
  if (hotspot.status === 'cancelled') {
    return res.status(200).json({
      success: true,
      message: 'This hotspot was already cancelled',
      data: cancellationJson(hotspot),
    });
  }

  const { refunds, recipients } = await runCancellation(hotspot, {
    actorId: req.user.id,
    hostMessage: req.body?.message?.trim() || null,
    reason: req.body?.reason ?? null,
    notifyAttendees: req.body?.notify !== false,
  });
  const posting = await postingStatus(hotspot.hostUserId);
  res.status(200).json({
    success: true,
    message: refunds.failed
      ? `Hotspot cancelled — ${refunds.failed} refund(s) could not be sent and will be retried`
      : refunds.refunded
        ? `Hotspot cancelled — ${refunds.refunded} refund(s) issued`
        : 'Hotspot cancelled',
    data: {
      /**
       * Present only when something went wrong with the money, so the app can
       * show it instead of returning to Profile as if all was well. The retry
       * route is `POST /hotspots/{id}/refunds/retry`; failed refunds are
       * also retried on a timer without anybody asking.
       */
      refundWarning: refunds.failed
        ? {
            failed: refunds.failed,
            message: `${refunds.failed} refund(s) could not be sent. We'll keep retrying automatically — you can also retry now.`,
          }
        : null,
      ...cancellationJson(hotspot, {
        // The host is not a participant row any more (utils/seating.js), so it is
        // filtered rather than subtracted — `length - 1` undercounted by one.
        recipients,
      }),
      /** Where the host stands on the cancel limit after this one — see GET /hotspots/me/posting-status. */
      posting,
    },
  });
});

/**
 * The cancellation itself: status, refunds to everyone who paid, holds and
 * requests closed, the cancel-limit ledger, attendees told, chat read-only.
 *
 * Shared by the host's Cancel button and the admin console (AD-4). The caller
 * has already loaded the hotspot and checked it is not cancelled yet.
 * `recordCancellation` counts toward the host's cancel limit only when the
 * actor is the host, so an admin cancel never does.
 *
 * `admin` (console only): { decision: 'admin' | 'host_asked', note } —
 * stored on the cancellation, and the default message to attendees is
 * written as chum rather than as the host.
 */
export const runCancellation = async (
  hotspot,
  { actorId, hostMessage = null, reason = null, notifyAttendees = true, admin = null }
) => {
  const currency = hotspot.pricing?.currency ?? 'INR';
  const perPerson = refundBreakdown(hotspot.pricing?.splitPerPerson ?? 0, currency);

  // Counted before the status changes: who held a seat is what decides whether
  // this cancellation counts toward the host's cancel limit.
  await releaseExpiredHolds(hotspot._id);
  const affected = await Participant.countDocuments({
    hotspot: hotspot._id,
    status: { $in: OCCUPYING_STATUSES },
    userId: { $ne: hotspot.hostUserId },
  });

  /**
   * The host's own words are sent as written. The drafted apology is written
   * again once the refunds have run (below), because "you'll receive a refund"
   * is a claim about their outcome — it said "full refund issued" to people
   * whose refund the provider had just refused.
   */
  const apologyFor = (refundsFailed) =>
    (admin ? draftAdminNotice : draftApology)(hotspot, {
      refund: perPerson.refund,
      processingFee: perPerson.processingFee,
      currency,
      hours: env.hotspot.refundProcessingHours,
      refundsFailed,
    });
  let message = hostMessage || apologyFor(0);

  // Cancel rather than delete: people joined this, and their record of having
  // done so should not evaporate.
  hotspot.status = 'cancelled';
  hotspot.cancellation = {
    cancelledAt: new Date(),
    cancelledBy: actorId,
    message,
    reason,
    refundedCount: 0,
    refundedAmount: 0,
    refundsFailed: 0,
    refundPerPerson: hotspot.pricing?.mode === 'paid' ? perPerson.refund : null,
    processingFeePerPerson: hotspot.pricing?.mode === 'paid' ? perPerson.processingFee : null,
    byAdmin: Boolean(admin),
    adminDecision: admin?.decision ?? null,
    adminNote: admin?.note ?? null,
  };
  await hotspot.save();

  /**
   * Everybody who paid gets it all back, and the cutoff does not apply.
   *
   * The cutoff exists to stop somebody dropping out too late for their seat to be
   * refilled — a reason that only holds when *they* chose to leave. Nobody got
   * what they paid for here, so charging them for the host's change of mind would
   * be indefensible.
   *
   * Held seats need nothing: no money ever moved.
   */
  const refunds = await refundAllForHotspot(hotspot, { actorId });

  /**
   * The tallies are written back, not just returned.
   *
   * The cancelled card prints "Refunds processing · within 24h" and the refund
   * screen behind it lists what went where — both are opened long after this
   * response has been discarded, and recounting from the ledger would fold in
   * any refund made by hand afterwards. See `cancellation` on the model.
   */
  hotspot.cancellation.refundedCount = refunds.refunded;
  hotspot.cancellation.refundedAmount = refunds.amount;
  hotspot.cancellation.refundsFailed = refunds.failed;
  if (!hostMessage && refunds.failed) {
    message = apologyFor(refunds.failed);
    hotspot.cancellation.message = message;
  }
  await hotspot.save();

  /**
   * Nobody is going any more, so nobody is holding or waiting either.
   *
   * Left alone, an unpaid `reserved` seat could still be paid for after the
   * cancel — ₹500 taken and a valid pass issued for an event that was off — and
   * a `pending` request kept sitting in the host's inbox counted as "waiting".
   * Holds become `expired` and their open orders `failed`, the way a lapsed hold
   * ends; pending requests become `expired` too, an existing status, so no
   * client needs a new one. The guest side already reads "cancelled" off the
   * hotspot, whatever the rows say.
   */
  await closeOutCancelled(hotspot);

  // The cancel-limit ledger. Survives a later permanent delete of this hotspot.
  await recordCancellation(hotspot, { actorId, affected });

  /**
   * Everyone who joined needs to know, and this is the one case worth a fan-out
   * loop: a cancelled plan is information people act on, unlike a like.
   *
   * Sent individually rather than grouped — each participant gets their own row,
   * because grouping only collapses repeats for a single recipient.
   *
   * The hotspot name is the preview, so the row and the push can say *what*
   * was cancelled; the host's own apology rides in meta.message, which tells
   * them it is off and their money is coming back (2 Nov 2026 — the message
   * used to be the preview, and the push read "<message> was cancelled").
   */
  const joined = await Participant.find({ hotspot: hotspot._id })
    .select('userId')
    .lean();

  if (notifyAttendees) {
    for (const participant of joined) {
      if (participant.userId === hotspot.hostUserId) continue;
      notify({
        userId: participant.userId,
        type: 'hotspot_cancelled',
        subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
        deepLink: `/hotspots/${hotspot._id}`,
        meta: message ? { message: String(message).slice(0, 200) } : null,
      });
    }
  }

  // Chat slice 8: the group goes read-only with a "cancelled" line.
  hotspotChanged(hotspot._id, 'cancelled');

  return {
    refunds,
    recipients: notifyAttendees ? joined.filter((participant) => participant.userId !== hotspot.hostUserId).length : 0,
  };
};

/**
 * Ends every hold, open order and pending request on a cancelled hotspot. See
 * the call in `cancelHotspot`. Idempotent: each update is filtered on the state
 * it moves rows out of.
 *
 * `joinedCount` is deliberately left as it was — the cancelled card reports the
 * hotspot as it stood when the host called it off.
 */
const closeOutCancelled = async (hotspot) => {
  const held = await Participant.find({ hotspot: hotspot._id, status: 'reserved' }).select('userId').lean();

  if (held.length) {
    await Participant.updateMany(
      { hotspot: hotspot._id, status: 'reserved' },
      { $set: { status: 'expired', waitlistPosition: null, 'payment.holdExpiresAt': null } }
    );
    // The approvals behind those holds end with them, as a lapsed hold's do.
    await JoinRequest.updateMany(
      { hotspot: hotspot._id, userId: { $in: held.map((p) => p.userId) }, status: 'approved' },
      { $set: { status: 'expired' } }
    );
  }

  // An order opened before the cancel. If it is paid anyway, the webhook finds a
  // hotspot that is no longer published and refunds the capture.
  await Payment.updateMany(
    { hotspot: hotspot._id, status: 'created' },
    { $set: { status: 'failed', failureReason: 'The hotspot was cancelled', failedAt: new Date() } }
  );

  await JoinRequest.updateMany({ hotspot: hotspot._id, status: 'pending' }, { $set: { status: 'expired' } });
  await Hotspot.updateOne({ _id: hotspot._id }, { $set: { 'joinPolicy.pendingRequestCount': 0 } });
};

/**
 * The cancellation, in the shape both the response and the hotspot card use.
 *
 * One serialiser rather than two, because the card is opened days later and must
 * show the same figures the host was shown at the moment they cancelled. Two
 * hand-built objects is how those two drift.
 */
const cancellationJson = (hotspot, { recipients } = {}) => {
  const c = hotspot.cancellation ?? {};

  return {
    cancelledAt: c.cancelledAt ?? null,
    message: c.message ?? null,
    reason: c.reason ?? null,
    reasonLabel: cancelReasonLabel(c.reason),
    refunded: c.refundedCount ?? 0,
    refundedAmount: c.refundedAmount ?? 0,
    /**
     * Surfaced rather than swallowed. A refund the provider rejected leaves
     * money with somebody who is owed it, and the host is the only person in a
     * position to chase it.
     */
    refundsFailed: c.refundsFailed ?? 0,
    refundPerPerson: c.refundPerPerson ?? null,
    processingFeePerPerson: c.processingFeePerPerson ?? null,
    /** The "Refunds processing · within 24h" line, as a number the client formats. */
    refundProcessingHours: env.hotspot.refundProcessingHours,
    currency: hotspot.pricing?.currency ?? 'INR',
    ...(recipients === undefined ? {} : { recipients }),
  };
};

// --- discovery -------------------------------------------------------------

/**
 * Every userId a page of cards needs a profile for: the hosts, plus everybody in
 * the avatar stacks.
 *
 * Gathered into **one** bulk call rather than two. The hosts were always fetched
 * live; the stacks used to render from the snapshot frozen on each participant
 * row, which is why changing your photo never changed the face on hotspots you
 * had already joined. Resolving both from the same request fixes that for the
 * cost of a longer query string — see `toHotspotJson`, which prefers the live
 * profile and falls back to the snapshot per person.
 *
 * This is why the avatar aggregation now runs **before** the profile call rather
 * than beside it. That costs one local round trip against Mongo to save a second
 * remote one against user-service, which is the better half of the trade.
 */
const profileIdsFor = (items, avatars) => {
  const ids = items.map((item) => item.hostUserId);
  for (const item of items) {
    for (const person of avatars.get(String(item._id)) ?? []) ids.push(person.userId);
  }
  // `getProfiles` de-duplicates and chunks, so overlap between hosts and stacks
  // costs nothing here.
  return ids;
};

/** A user-typed string made safe to embed in a regex. */
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);

/**
 * The PRICE chips as a Mongo clause on the per-person price. See PRICE_BANDS.
 * Free is matched on the mode, not on a zero price, so a paid hotspot whose split
 * rounds to nothing is never shown under Free.
 */
const priceBandClause = (band) =>
  ({
    free: { 'pricing.mode': 'free' },
    under_100: { 'pricing.mode': 'paid', 'pricing.splitPerPerson': { $lt: 100 } },
    '100_300': { 'pricing.mode': 'paid', 'pricing.splitPerPerson': { $gte: 100, $lte: 300 } },
    '300_plus': { 'pricing.mode': 'paid', 'pricing.splitPerPerson': { $gt: 300 } },
  })[band];

export const listHotspots = asyncHandler(async (req, res) => {
  const q = parseQuery(listHotspotsQuerySchema, req.query);
  // Every optional clause that needs its own `$or` goes in here, beside the
  // visibility one, so no clause can overwrite another.
  const and = [await visibilityClause(req)];
  /**
   * Hidden and host-deleted hotspots never reach discovery or search. Both can
   * only be finished ones, so the default upcoming-only window already excludes
   * them; this matters when a caller widens it with a past `from`. The other
   * discovery reads (areas, trending, recommended) are upcoming-only by
   * construction and need no clause.
   */
  const filter = { status: 'published', archivedAt: null, hiddenAt: null, $and: and };

  if (q.categoryId) filter['category.id'] = q.categoryId;
  if (q.activityId) filter['activity.id'] = q.activityId;
  if (q.pricing) filter['pricing.mode'] = q.pricing;
  if (q.priceBand) Object.assign(filter, priceBandClause(q.priceBand));
  if (q.tag) filter.tags = q.tag;
  if (q.featured) filter.isFeatured = q.featured === 'true';
  if (q.city) filter['location.city'] = { $regex: `^${escapeRegex(q.city)}$`, $options: 'i' };
  // A seat left, by the same comparison /hotspots/recommended uses.
  if (q.onlyAvailable === 'true') filter.$expr = { $lt: ['$joinedCount', '$maxSpots'] };

  /**
   * Search reads the name, the activity and the tags, so "football" finds "Sunday
   * kickabout" when its activity is Football. Escaped first: an unescaped query
   * lets a caller hand Mongo an arbitrary pattern.
   */
  if (q.search) {
    const pattern = { $regex: escapeRegex(q.search), $options: 'i' };
    and.push({ $or: [{ name: pattern }, { 'activity.label': pattern }, { tags: pattern }] });
  }

  // Past hotspots are noise in a discovery feed; default to upcoming only.
  if (q.when) {
    const window = whenWindow(q.when, q.tz ?? env.hotspot.defaultTimezone);
    filter.startsAt = { $gte: window.from };
    if (window.to) filter.startsAt.$lt = window.to;
  } else {
    filter.startsAt = { $gte: q.from ? new Date(q.from) : new Date() };
    if (q.to) filter.startsAt.$lte = new Date(q.to);
  }

  // All three or none — listHotspotsQuerySchema refuses any other combination,
  // so an incomplete set can no longer slip through as an unfiltered listing.
  if (q.radiusKm !== undefined) {
    filter['location.point'] = {
      $geoWithin: { $centerSphere: [[q.lng, q.lat], q.radiusKm / EARTH_RADIUS_KM] },
    };
  }

  /**
   * The Sort control on the "Recommended Hotspots" screen.
   *
   * `soonest` stays the default because a hotspot is an appointment — the thing
   * a browsing user most often wants is what is happening next. Featured still
   * leads within every ordering, since that is an editorial decision rather than
   * a ranking one.
   */
  const sortBy = {
    soonest: { isFeatured: -1, startsAt: 1 },
    trending: { isFeatured: -1, 'trending.score': -1, startsAt: 1 },
    newest: { isFeatured: -1, createdAt: -1 },
    /**
     * `nearest` now *requires* lat/lng/radiusKm — see `nearestNeedsGeo` — so the
     * geo filter is guaranteed to have narrowed the set to the radius asked for.
     *
     * Within that radius the order is still soonest-first: `$geoWithin` returns
     * results unordered, and this ordering does not pretend to sort by distance.
     * Every card carries `distanceKm`, so "within 5 km, soonest first" is exactly
     * what the control delivers. **True distance ordering needs `$geoNear` and an
     * aggregation pipeline in place of this `find`** — not done here, and worth
     * doing if the design means the list itself to be distance-ordered rather
     * than distance-filtered.
     */
    nearest: { isFeatured: -1, startsAt: 1 },
  }[q.sort ?? 'soonest'];

  const viewer = q.lat !== undefined ? { lat: q.lat, lng: q.lng } : undefined;

  /**
   * A text search with lat/lng and no radius (see `listGeoValid`): every match
   * comes back, nearest first, so "Football Match" is found from any city and
   * the one round the corner still leads. Ordered in memory because the geo
   * index cannot `$geoNear` a regex match; a name search matches a few dozen
   * hotspots at most, and the cap keeps a one-letter-wide query bounded. Online
   * hotspots (no point) go last, soonest first among equals.
   */
  const searchByDistance =
    Boolean(q.search) && viewer !== undefined && q.radiusKm === undefined && !q.sort;

  let items;
  let total;
  if (searchByDistance) {
    const matches = await Hotspot.find(filter).sort({ startsAt: 1 }).limit(SEARCH_DISTANCE_CAP);
    const away = (item) => {
      const [lng, lat] = item.location?.point?.coordinates ?? [];
      return lat === undefined ? Infinity : distanceKm(viewer, { lat, lng });
    };
    const ranked = matches
      .map((item, index) => ({ item, km: away(item), index }))
      .sort((a, b) => a.km - b.km || a.index - b.index)
      .map(({ item }) => item);
    total = ranked.length;
    items = ranked.slice((q.page - 1) * q.limit, q.page * q.limit);
  } else {
    [items, total] = await Promise.all([
      Hotspot.find(filter)
        .sort(sortBy)
        .skip((q.page - 1) * q.limit)
        .limit(q.limit),
      Hotspot.countDocuments(filter),
    ]);
  }

  // The face pile on each card — three avatars beside "+16 joined". One
  // aggregation for the page, not one per card. See `avatarsForCards`.
  const avatars = await avatarsForCards(items.map((item) => item._id));
  const profiles = await getProfiles(req.accessToken, profileIdsFor(items, avatars));

  res.status(200).json({
    success: true,
    data: items.map((item) =>
      toHotspotJson(item, { viewer, profiles, avatars: avatars.get(String(item._id)) ?? [] })
    ),
    meta: {
      ...pageMeta(q, total, req),
      sort: searchByDistance ? 'nearest' : q.sort ?? 'soonest',
    },
  });
});

/**
 * "OR CHECK" on the Nothing Nearby screen — Connaught Place 6 km, Gurugram 18 km.
 *
 * Grouped by the hotspot's `location.city`, the one place field every published
 * hotspot carries, and measured to the *nearest* hotspot in each group rather
 * than to a city centre, because "6 km" should be a trip the user could actually
 * make. Tapping a row opens GET /hotspots?city=<city>.
 *
 * Done with a `$geoWithin` and a small in-memory grouping rather than
 * `$geoNear`: the 2dsphere index is partial (drafts carry no point), and
 * `$geoWithin` needs no index at all. The candidate set is capped, so a dense
 * region costs a bounded read.
 */
const AREA_CANDIDATE_CAP = 500;

export const listAreas = asyncHandler(async (req, res) => {
  const q = parseQuery(areasQuerySchema, req.query);
  const viewer = { lat: q.lat, lng: q.lng };

  const filter = {
    status: 'published',
    startsAt: { $gte: new Date() },
    'location.city': { $nin: [null, ''] },
    'location.point': {
      $geoWithin: { $centerSphere: [[q.lng, q.lat], q.maxKm / EARTH_RADIUS_KM] },
    },
    ...(await visibilityClause(req)),
  };
  if (q.categoryId) filter['category.id'] = q.categoryId;

  const candidates = await Hotspot.find(filter)
    .select('location.city location.point')
    .limit(AREA_CANDIDATE_CAP)
    .lean();

  const byCity = new Map();
  for (const hotspot of candidates) {
    const [lng, lat] = hotspot.location.point.coordinates;
    const km = distanceKm(viewer, { lat, lng });
    if (km === null || km <= q.beyondKm) continue;

    const city = hotspot.location.city.trim();
    const key = city.toLowerCase();
    const area = byCity.get(key);
    if (!area) byCity.set(key, { city, distanceKm: km, hotspotCount: 1 });
    else {
      area.hotspotCount += 1;
      if (km < area.distanceKm) area.distanceKm = km;
    }
  }

  const areas = [...byCity.values()].sort((a, b) => a.distanceKm - b.distanceKm).slice(0, q.limit);

  res.status(200).json({
    success: true,
    data: areas,
    meta: { beyondKm: q.beyondKm, maxKm: q.maxKm, limit: q.limit },
  });
});

/**
 * "TRENDING NEAR YOU" chips on the Search screen — Cricket, Open mic, Turf
 * football.
 *
 * Built from what is actually on, not from what people typed: the activities of
 * upcoming hotspots nearby, weighted by the same trending score the Recommended
 * rail uses. A search log would be empty on day one and easy to game after; this
 * is never empty while hotspots exist, and every chip leads somewhere. Tapping
 * one runs GET /search?q=<label>.
 *
 * Without lat/lng it falls back to everywhere, so the chips still render before
 * location permission is granted.
 */
export const listTrendingSearches = asyncHandler(async (req, res) => {
  const q = parseQuery(trendingSearchQuerySchema, req.query);

  const windowEnd = new Date(Date.now() + env.hotspot.trendingWindowDays * 24 * 60 * 60 * 1000);
  const match = {
    status: 'published',
    startsAt: { $gte: new Date(), $lte: windowEnd },
    'activity.label': { $nin: [null, ''] },
    ...(await visibilityClause(req)),
  };
  if (q.lat !== undefined) {
    match['location.point'] = {
      $geoWithin: { $centerSphere: [[q.lng, q.lat], q.radiusKm / EARTH_RADIUS_KM] },
    };
  }

  const rows = await Hotspot.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$activity.id',
        label: { $first: '$activity.label' },
        categoryId: { $first: '$category.id' },
        hotspotCount: { $sum: 1 },
        // One point per hotspot plus its score, so a single viral hotspot cannot
        // outrank an activity with ten ordinary ones on the same weekend.
        score: { $sum: { $add: [1, { $ifNull: ['$trending.score', 0] }] } },
      },
    },
    { $sort: { score: -1, hotspotCount: -1, label: 1 } },
    { $limit: q.limit },
  ]);

  res.status(200).json({
    success: true,
    data: rows.map((row) => ({
      label: row.label,
      activityId: row._id,
      categoryId: row.categoryId,
      hotspotCount: row.hotspotCount,
    })),
    meta: {
      scope: q.lat === undefined ? 'everywhere' : 'nearby',
      ...(q.lat === undefined ? {} : { radiusKm: q.radiusKm }),
      windowDays: env.hotspot.trendingWindowDays,
      limit: q.limit,
    },
  });
});

/**
 * "Recommended Hotspots" on the home screen.
 *
 * Recommended is not the same as trending, which is why this is its own endpoint
 * rather than a sort option. Trending asks "what is popular"; this asks "what
 * should *this* person do this week", which means personalising on three things:
 *
 *   1. the interest categories they picked at step 5
 *   2. how close it is, when they send coordinates
 *   3. how soon it starts, and whether it still has room
 *
 * Their own hotspots and ones they have already joined are left out — a
 * recommendation you are already going to is not a recommendation.
 *
 * With no interests picked the category filter is dropped rather than left to
 * match nothing, so a new user still gets something to look at. That is the
 * opposite of the feed, where an empty interest list correctly means no stranger
 * posts: here, showing nothing would leave the main screen blank.
 */
/**
 * The Sort sheet on "See all", other than the default `recommended`.
 * `price_asc`: free hotspots carry no per-person price, which sorts first —
 * the same place the sheet promises them.
 */
const RECOMMENDED_SORTS = {
  soonest: { startsAt: 1, _id: 1 },
  popular: { joinedCount: -1, startsAt: 1, _id: 1 },
  price_asc: { 'pricing.splitPerPerson': 1, startsAt: 1, _id: 1 },
};

export const listRecommended = asyncHandler(async (req, res) => {
  const q = parseQuery(recommendedQuerySchema, req.query);

  const categories = await getMyInterestCategoryIds(req.accessToken);

  /**
   * Only a participant row that still *holds a place* takes a hotspot out of
   * recommendations.
   *
   * Every row used to count, which quietly meant a hotspot could never come back
   * once you had any history with it. Someone whose payment hold ran out lost the
   * seat **and** the listing: `expired` left the row behind, the row hid the
   * hotspot, and the only way back in was a direct link — the one flow where the
   * product most wants to offer a second chance. `left` had the same problem, and
   * the screen map already promised the opposite: "No cooldown — they can
   * re-join, and the hotspot reappears in /hotspots/recommended."
   *
   * `waitlist` stays excluded alongside the two occupying statuses: queueing is
   * still interest, and recommending something you are already in line for reads
   * as the list having forgotten.
   */
  const joined = await Participant.find({
    userId: req.user.id,
    status: { $in: [...OCCUPYING_STATUSES, 'waitlist'] },
  }).distinct('hotspot');

  const now = new Date();
  const windowEnd = new Date(
    now.getTime() + env.hotspot.trendingWindowDays * 24 * 60 * 60 * 1000
  );

  /**
   * The WHEN chips on the Filter sheet narrow the recommendation window, never
   * widen it: "This week" on a 7-day window changes nothing, "Tomorrow" keeps
   * only tomorrow's part of it.
   */
  const startsAt = { $gte: now, $lte: windowEnd };
  if (q.when) {
    const window = whenWindow(q.when, q.tz ?? env.hotspot.defaultTimezone, now);
    if (window.from > startsAt.$gte) startsAt.$gte = window.from;
    if (window.to) startsAt.$lt = window.to;
  }

  const base = {
    status: 'published',
    startsAt,
    hostUserId: { $ne: req.user.id },
    _id: { $nin: joined },
    // Something full is not worth recommending.
    $expr: { $lt: ['$joinedCount', '$maxSpots'] },
    // Connections-only hotspots belong in recommendations too — for the people
    // entitled to see them. See `visibilityClause`.
    ...(await visibilityClause(req)),
    // Same PRICE chips as GET /hotspots.
    ...(q.priceBand ? priceBandClause(q.priceBand) : {}),
  };

  /**
   * A category chip goes in `$and`, not on `category.id` directly: the two
   * passes below set `category.id` themselves (`$in` / `$nin` the reader's
   * interests) and would overwrite it. In `$and` both hold, so a chip in the
   * reader's interests fills the matched pass and one outside them the top-up.
   */
  if (q.categoryId) base.$and = [{ 'category.id': q.categoryId }];

  // All three or none — see geoSentTogether on recommendedQuerySchema.
  if (q.radiusKm !== undefined) {
    base['location.point'] = {
      $geoWithin: { $centerSphere: [[q.lng, q.lat], q.radiusKm / EARTH_RADIUS_KM] },
    };
  }

  /**
   * Two passes rather than one query, and deliberately so.
   *
   * The first asks for hotspots in the categories this person cares about. If
   * that comes back thin — a new account, or a quiet category — the second fills
   * the rest from everything else nearby. A single query with an $or would let
   * generic results outrank matched ones on score alone, which is the wrong
   * order for a list titled "Recommended".
   *
   * The other Sort sheet choices (`soonest`, `popular`, `price_asc`) drop the
   * split: the person picked an order, so the same set comes back as one list
   * in it. Featured does not jump the queue there either — under "Price: low to
   * high" a featured ₹500 hotspot on top would read as a bug. `reason` is still
   * set per card, from the category.
   *
   * Cursor-paged, not offset. The cursor carries which pass it stopped in and
   * that row's sort keys, so a page can end partway through the matches and the
   * next one picks up right after it, then runs on into the top-up. A hotspot
   * filling up or getting a join between loads moves only itself, not every row
   * after it. `_id` ends every sort so each row has a unique position.
   */
  const recommendedOrder = q.sort === 'recommended';
  const sort = recommendedOrder
    ? { isFeatured: -1, 'trending.score': -1, startsAt: 1, _id: 1 }
    : RECOMMENDED_SORTS[q.sort];
  const passes = !recommendedOrder
    ? [{ key: 'a', filter: base }]
    : categories.length
      ? [
          { key: 'm', filter: { ...base, 'category.id': { $in: categories } } },
          { key: 'f', filter: { ...base, 'category.id': { $nin: categories } } },
        ]
      : [{ key: 'f', filter: base }];

  const { rows: pageRows, nextCursor, hasNext } = await keysetPage(Hotspot, {
    passes,
    sort,
    cursor: q.cursor,
    limit: q.limit,
  });

  // The whole list, every pass, for "Show N hotspots". The passes split `base`
  // between them, so counting `base` is the same number in one query.
  const total = await Hotspot.countDocuments(base);

  const items = pageRows.map((row) => row.doc);
  const interestIds = new Set(categories.map(String));
  const matchedIds = new Set(
    pageRows
      .filter((row) => row.pass === 'm' || (row.pass === 'a' && interestIds.has(String(row.doc.category?.id))))
      .map((row) => String(row.doc._id))
  );
  const avatars = await avatarsForCards(items.map((item) => item._id));
  const profiles = await getProfiles(req.accessToken, profileIdsFor(items, avatars));
  const viewer = q.lat !== undefined ? { lat: q.lat, lng: q.lng } : undefined;
  // `pages` is offset arithmetic; a cursor list has no page numbers to count.
  const { pages: _pages, ...listMeta } = pageMeta(q, total, req);

  res.status(200).json({
    success: true,
    data: items.map((item) => ({
      ...toHotspotJson(item, {
        viewer,
        profiles,
        avatars: avatars.get(String(item._id)) ?? [],
      }),
      // Lets the client label the card, and makes the mix inspectable from
      // outside rather than being a black box.
      reason: matchedIds.has(String(item._id)) ? 'matches_your_interests' : 'popular_nearby',
    })),
    meta: {
      ...listMeta,
      // Send back as `cursor` for the next page. Null on the last one.
      nextCursor,
      hasNext,
      sort: q.sort,
      // This page's mix. The totals across every page are in `total`.
      matchedByInterest: matchedIds.size,
      filledIn: items.length - matchedIds.size,
      interestCategories: categories.length,
      windowDays: env.hotspot.trendingWindowDays,
    },
  });
});

/** Everything the detail screen needs, in one call. */
export const getHotspot = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(400, 'Invalid hotspot id');

  // Lapsed holds are released before anything is counted, so `spotsLeft` is
  // never stale for the person looking at the screen. The sweeper tidies the
  // rest on its own schedule; this is what makes the number in front of a user
  // correct right now.
  // Released first, then read — so the document loaded below already reflects
  // the seats that just came back.
  await releaseExpiredHolds(req.params.id);

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  // Soft-deleted by the host: gone for everybody who was not on it.
  await assertNotDeletedFor(req, hotspot);

  // Before anything is read off it. A connections-only hotspot must not leak its
  // name in a 403 body, let alone its participant stack.
  await assertCanView(req, hotspot);

  const isHostViewer = hotspot.hostUserId === req.user.id;
  const [participants, saved, mine, request, breakdown, hostedCount, paidHold] = await Promise.all([
    // The avatar stack shows people who are actually coming. A waitlisted row is
    // a queue position, not an attendee, and stacking them together would make a
    // full hotspot look over-subscribed. A held seat is not an attendee either —
    // nobody has confirmed yet.
    Participant.find({ hotspot: hotspot._id, status: 'going' }).sort({ joinedAt: 1 }).limit(20),
    SavedHotspot.exists({ hotspot: hotspot._id, userId: req.user.id }),
    Participant.findOne({ hotspot: hotspot._id, userId: req.user.id })
      // `checkedInAt` is here because `passStatus` reads it as the authority on
      // whether the pass is spent — see utils/entryPass.js. Omitting it reported
      // every attending viewer's pass as still active.
      .select(
        'status waitlistPosition checkedInAt payment.holdExpiresAt payment.status payment.amount payment.currency payment.method payment.paidAt entryPass'
      )
      .lean(),
    /**
     * `createdAt` and `decidedAt` as well as `status`.
     *
     * The Request Status timeline prints both — "Request sent 12 Aug, 2:10 PM",
     * "Host approved 12 Aug, 4:05 PM" — and selecting only the status meant those
     * two timestamps were stored and never reachable, so the screen could not be
     * drawn at all.
     */
    JoinRequest.findOne({ hotspot: hotspot._id, userId: req.user.id })
      .select('status createdAt decidedAt decidedBy')
      .lean(),
    seatBreakdown(hotspot._id),
    /**
     * "12 hotspots" under the host's name.
     *
     * Counted here and not in `toHotspotJson`, which also renders every card in a
     * twenty-item listing — a count per card would be twenty queries to draw one
     * screen. Drafts and archived rows are excluded: the number is a claim about
     * what this person has actually run. Hidden ones are excluded for anybody but
     * the host — the same rule as the profile stats bar (`hostedCountFilter`).
     */
    Hotspot.countDocuments(hostedCountFilter(hotspot.hostUserId, { includeHidden: isHostViewer })),
    // Only the host's view carries `editLocks`, and only it needs this.
    isHostViewer ? hasCapturedPayment(hotspot._id) : false,
  ]);

  // The Waitlist screen's card and its notify-me toggle, only for a queued viewer.
  const [myPeopleAhead, myHostSubscribed] =
    mine?.status === 'waitlist'
      ? await Promise.all([
          peopleAhead(hotspot._id, mine.waitlistPosition),
          HostSubscription.exists({ userId: req.user.id, hostUserId: hotspot.hostUserId }).then(Boolean),
        ])
      : [null, false];

  // The Rate & Review entry point: after it ends, for somebody the host checked in.
  const reviewable =
    Boolean(mine?.checkedInAt) && hotspot.phase() === 'past' && hotspot.hostUserId !== req.user.id;
  const existingReview = reviewable
    ? await Review.findOne({ hotspot: hotspot._id, userId: req.user.id }).select('rating').lean()
    : null;

  // The host card's chat icon: can this viewer message the host? Fetched beside
  // the profiles so it costs no extra round trip. Null for the host's own view.
  const [profiles, hostMessaging] = await Promise.all([
    getProfiles(
      req.accessToken,
      [hotspot.hostUserId, ...participants.map((p) => p.userId), request?.decidedBy].filter(Boolean)
    ),
    hostMessagingFor(req.user.id, hotspot.hostUserId),
  ]);

  const viewer =
    req.query.lat !== undefined && req.query.lng !== undefined
      ? { lat: Number(req.query.lat), lng: Number(req.query.lng) }
      : undefined;

  const avatarStack = participants.map((participant) => {
    const profile = profiles.get(participant.userId);
    return {
      userId: participant.userId,
      role: participant.role,
      displayName: profile?.displayName ?? participant.displayName,
      username: profile?.username ?? participant.username,
      avatarUrl: profile?.avatarUrl ?? participant.avatarUrl,
      joinedAt: participant.joinedAt,
    };
  });

  res.status(200).json({
    success: true,
    data: toHotspotJson(hotspot, {
      viewer,
      profiles,
      hostMessaging,
      participants: avatarStack,
      saved: Boolean(saved),
      // A held seat is not a confirmed one. `joined` stays the strict question —
      // "are you definitely coming" — and the hold is reported separately.
      joined: mine?.status === 'going',
      /**
       * What the primary button should say. Five states rather than a boolean,
       * because "Join", "Requested", "Waitlisted", "Pay now" and "Going" are five
       * different buttons and the client should not have to infer which from a
       * set of flags.
       */
      requestState:
        mine?.status === 'going'
          ? 'going'
          : mine?.status === 'reserved'
            ? 'reserved'
            : mine?.status === 'waitlist'
              ? 'waitlisted'
              : /**
                 * A lapsed hold is its own state, not "approved".
                 *
                 * Falling through to the request's status reported `approved` to
                 * somebody whose seat had already gone back to the pool — the
                 * screen then offered a button for a place they no longer had.
                 * `left` folds back to `none`: they dropped out and may start
                 * over, and the stale approval says nothing about now.
                 */
                mine?.status === 'expired'
                ? 'expired'
                : mine?.status === 'left'
                  ? 'none'
                  : request?.status === 'pending'
                    ? 'requested'
                    : request?.status === 'approved'
                      ? 'none'
                      : (request?.status ?? 'none'),
      /**
       * The viewer's own hold, when they have one. Everything the "Pay ₹125 —
       * 4 hours left" button needs, without a second call.
       */
      myHold:
        mine?.status === 'reserved'
          ? {
              expiresAt: mine.payment?.holdExpiresAt ?? null,
              amount: mine.payment?.amount ?? 0,
              currency: mine.payment?.currency ?? 'INR',
              // The policy line under the button — "Pay within 24 hours or your
              // spot is released". Sent rather than hard-coded on the client,
              // because the window is configuration and the copy would go stale
              // the first time it was tuned. Shorter on a waitlist offer.
              ...holdWindow(mine.payment),
            }
          : null,
      /**
       * The Waitlist screen's card — "#3 · 2 people ahead · 16 of 16 spots taken".
       * Print `position`, not the stored `waitlistPosition`, which keeps gaps.
       */
      myWaitlist:
        mine?.status === 'waitlist'
          ? {
              position: myPeopleAhead + 1,
              peopleAhead: myPeopleAhead,
              spotsTaken: hotspot.joinedCount ?? 0,
              maxSpots: hotspot.maxSpots ?? 0,
              // "30 min to confirm" once a seat is offered.
              holdMinutes: env.hotspot.waitlistOfferMinutes,
              holdHours: env.hotspot.waitlistOfferMinutes / 60,
              notifyNewHotspots: myHostSubscribed,
            }
          : null,
      /**
       * Whether to offer "Rate this hotspot". `canReview` is false for anyone who
       * was not checked in, and before the hotspot has ended — the POST would
       * refuse both. `submitted` switches the button to "Edit your review".
       */
      myReview: {
        canReview: reviewable,
        submitted: Boolean(existingReview),
        rating: existingReview?.rating ?? null,
      },
      /**
       * The timeline, on the detail response as well as its own endpoint.
       *
       * The viewer lands here from the approval notification, and a screen showing
       * "Requested" with the timeline one fetch behind it flickers through the
       * wrong state before settling on the right one.
       */
      myRequest: request
        ? {
            status: request.status,
            requestedAt: request.createdAt,
            decidedAt: request.decidedAt,
            decidedBy: request.decidedBy
              ? {
                  userId: request.decidedBy,
                  displayName: profiles.get(request.decidedBy)?.displayName ?? null,
                }
              : null,
          }
        : null,
      /**
       * Whether there is a pass to show, and nothing more.
       *
       * The QR and the code are deliberately **not** here. This response is read
       * by anyone who can see the hotspot, is cached by the client, and appears in
       * logs; a credential does not belong in it. `GET /hotspots/{id}/pass` is the
       * one place the code is served, and it serves it only to its owner.
       */
      /**
       * The reader's timezone, for the "STARTS TODAY" half of the eyebrow.
       *
       * Optional. A calendar day belongs to whoever is reading it, so without this
       * the server reports `startsToday: null` rather than guessing UTC — see
       * `Hotspot.startsWhen`.
       */
      tz: typeof req.query.tz === 'string' ? req.query.tz : null,
      myPass: mine
        ? {
            status: passStatus(mine),
            // Falls back to `checkedInAt` for somebody admitted by name rather
            // than by scan: the pass is spent either way, and reporting null
            // beside `status: "used"` would read as a contradiction.
            usedAt: mine.entryPass?.usedAt ?? mine.checkedInAt ?? null,
          }
        : null,
      breakdown,
      hostStats: { hostedCount },
      isHost: isHostViewer,
      editLocks: isHostViewer ? editLockState(hotspot, { hasCapturedPayment: paidHold }) : undefined,
    }),
  });
});

/**
 * A hotspot the host deleted (`archivedAt`) is 404 to everybody except the host,
 * an admin, and the people who were on it — anyone with a participant row or a
 * payment against it. Those keep their joined history, their pass record and
 * their refund status, which is the whole point of the soft delete.
 */
const assertNotDeletedFor = async (req, hotspot) => {
  if (!hotspot.archivedAt) return;
  if (hotspot.hostUserId === req.user.id || req.user.role === 'admin') return;
  const [onIt, paid] = await Promise.all([
    Participant.exists({ hotspot: hotspot._id, userId: req.user.id }),
    Payment.exists({ hotspot: hotspot._id, userId: req.user.id }),
  ]);
  if (onIt || paid) return;
  throw new ApiError(404, 'Hotspot not found');
};

/**
 * The top of the insights funnel — "842 saw the hotspot, 216 opened details".
 *
 * Client-fired, because only the client knows the difference between a card
 * scrolling past in a list and somebody actually opening the thing. Both stages
 * are deduplicated per person server-side rather than trusted to fire once: a
 * re-render loop would otherwise turn one curious user into two hundred views,
 * and a host reading 842 needs it to mean 842 people.
 *
 * Answers 200 either way. A view that was already counted is not an error, and a
 * client that has to branch on it would only ignore the branch.
 */
export const recordView = asyncHandler(async (req, res) => {
  const parsed = viewSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new ApiError(400, parsed.error.issues[0].message);

  const { stage, source } = parsed.data;
  const hotspot = await Hotspot.findById(req.params.id).select('hostUserId');
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  // A host browsing their own listing is not an audience. Counted views would
  // otherwise make every hotspot look more seen than it was, and the host is the
  // one person guaranteed to open it repeatedly.
  if (hotspot.hostUserId === req.user.id) {
    return res.status(200).json({ success: true, data: { counted: false, reason: 'own_hotspot' } });
  }

  const result = await HotspotView.findOneAndUpdate(
    { hotspot: req.params.id, userId: req.user.id, stage },
    { $setOnInsert: { hotspot: req.params.id, userId: req.user.id, stage, source } },
    { upsert: true, includeResultMetadata: true }
  );

  const counted = !result.lastErrorObject?.updatedExisting;
  if (counted) {
    await Hotspot.updateOne(
      { _id: req.params.id },
      { $inc: { [`funnel.${stage}`]: 1, ...(stage === 'saw' ? { [`sources.${source}`]: 1 } : {}) } }
    );
  }

  res.status(200).json({ success: true, data: { counted } });
});

// --- joining ---------------------------------------------------------------

export const joinHotspot = asyncHandler(async (req, res) => {
  // A seat whose hold lapsed is free again, and somebody tapping Join right now
  // should get it rather than being told the hotspot is full.
  await releaseExpiredHolds(req.params.id);

  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');
  // Somebody who may not see it may certainly not join it.
  await assertCanView(req, hotspot);
  // Nor somebody the host blocked, or who blocked the host (404, fails open).
  await assertNotBlocked(hotspot.hostUserId, req.user.id);
  if (hotspot.status !== 'published') throw new ApiError(409, `This hotspot is ${hotspot.status}`);
  if (hotspot.startsAt.getTime() <= Date.now()) throw new ApiError(409, 'This hotspot has already started');

  /**
   * "Close entries" is checked before capacity, deliberately.
   *
   * A closed hotspot with a free spot is still closed, and the message a would-be
   * joiner reads should say so rather than "this hotspot is full" — one is a
   * decision the host made and the other is arithmetic.
   */
  if (hotspot.joinPolicy?.closed) {
    throw new ApiError(409, 'The host has closed entries for this hotspot');
  }

  /**
   * **Every hotspot is approval-only, so this always refuses.**
   *
   * Kept rather than deleted, and kept as a 409 that names the right endpoint:
   * an app build still calling Join gets a sentence telling it where to go,
   * where a 404 would tell it nothing. The check reads the stored mode rather
   * than refusing unconditionally, so if a second mode is ever added this is
   * already correct.
   *
   * The request itself is not created here. There is exactly one code path that
   * makes a JoinRequest; doing it in two places would be two chances to forget
   * the pending-count bookkeeping.
   */
  if (hotspot.joinPolicy?.mode !== 'open') {
    throw new ApiError(
      409,
      'This hotspot is approval-only — send a request with POST /hotspots/{id}/requests',
      { joinMode: 'approval' }
    );
  }

  const profiles = await getProfiles(req.accessToken, [req.user.id]);
  const profile = profiles.get(req.user.id);

  /**
   * Seating is shared with the approval and invite paths, so all three doors
   * produce identical participants — including whether a paid hotspot seats
   * somebody as held rather than confirmed.
   */
  const seated = await seatParticipant(hotspot, {
    userId: req.user.id,
    profile,
    source: req.body?.source ?? 'direct',
  });

  /**
   * A full hotspot puts you on the waitlist instead of turning you away.
   *
   * The Waitlist tab on the attendees screen is only ever populated if a full
   * hotspot keeps taking names, and a host with three people queued has
   * something to do when someone drops out. The row carries no spot, so
   * `joinedCount` is untouched and capacity stays honest.
   */
  if (!seated.ok) {
    const ahead = await Participant.countDocuments({ hotspot: hotspot._id, status: 'waitlist' });

    try {
      const waiting = await Participant.create({
        hotspot: hotspot._id,
        userId: req.user.id,
        role: 'member',
        status: 'waitlist',
        waitlistPosition: ahead + 1,
        displayName: profile?.displayName ?? null,
        username: profile?.username ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
        payment: { status: 'not_required', currency: hotspot.pricing.currency },
        source: req.body?.source ?? 'direct',
      });

      return res.status(202).json({
        success: true,
        message: `This hotspot is full — you are number ${waiting.waitlistPosition} on the waitlist`,
        data: { state: 'waitlisted', waitlistPosition: waiting.waitlistPosition, spotsLeft: 0 },
      });
    } catch (error) {
      if (error.code === 11000) throw new ApiError(409, 'You are already on this hotspot');
      throw error;
    }
  }

  if (seated.alreadyOn) throw new ApiError(409, 'You have already joined this hotspot');

  /**
   * The host hears about every join, grouped by hotspot — "4 people joined
   * Football match" rather than four rows.
   *
   * When the last spot goes, a second, ungrouped notification goes out: a
   * hotspot filling up is a different event from someone joining it, and it is
   * the one that makes a host stop worrying.
   */
  notify({
    userId: hotspot.hostUserId,
    type: 'hotspot_joined',
    actor: {
      userId: req.user.id,
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
    },
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}`,
    groupKey: `hotspot_joined:${hotspot._id}`,
  });

  if (seated.isFull) {
    notify({
      userId: hotspot.hostUserId,
      type: 'hotspot_full',
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
      deepLink: `/hotspots/${hotspot._id}`,
    });
  }

  /**
   * A free hotspot seats you outright; a paid one holds the seat until you pay.
   * Both are a 201 — the seat is yours either way — and `state` is what tells the
   * app whether to say "You're in" or "Pay ₹125 to confirm".
   */
  res.status(201).json({
    success: true,
    message: seated.status === 'reserved' ? 'Seat held — pay to confirm' : 'Joined',
    data: {
      state: seated.status,
      spotsLeft: seated.spotsLeft,
      holdExpiresAt: seated.holdExpiresAt,
      amountDue: seated.amountDue,
    },
  });
});

export const leaveHotspot = asyncHandler(async (req, res) => {
  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  if (hotspot.hostUserId === req.user.id) {
    throw new ApiError(409, 'The host cannot leave their own hotspot — cancel it instead');
  }

  /**
   * Refund **before** the row is deleted, not after.
   *
   * `refundParticipant` reads the amount and the frozen cutoff off the
   * participant, so removing it first would throw away the only record of what
   * this person paid and what terms they accepted.
   *
   * A held seat and a free hotspot both fall through with nothing to do.
   */
  const leaving = await Participant.findOne({ hotspot: hotspot._id, userId: req.user.id });
  if (!leaving) throw new ApiError(404, 'You have not joined this hotspot');

  // Refund, remove, give the seat back, offer it to the waitlist — utils/leave.js,
  // shared with account deletion.
  /**
   * A provider that refuses the refund no longer stops the leave.
   *
   * It used to answer 502 and change nothing, which left the person unable
   * either to go or to get their money back. Now they leave; the row is kept as
   * `left` and still `paid` (see `releaseSeat`), the failed ledger entry is
   * retried on a timer and by the host, and the response says the refund is
   * pending rather than done.
   */
  const result = await releaseSeat(hotspot, leaving, { actorId: req.user.id, keepOnRefundFailure: true });
  const { refund } = result;
  const refundPending = refund.why === 'provider_error';

  if (!result.ok) throw new ApiError(404, 'You have not joined this hotspot');

  if (result.waitlistOnly) {
    return res.status(200).json({ success: true, message: 'Left the waitlist' });
  }
  const { promoted } = result;

  res.status(200).json({
    success: true,
    message: refund.refunded
      ? 'Left the hotspot — your payment has been refunded'
      : refundPending
        ? "Left the hotspot — your refund couldn't be sent yet and will be retried automatically"
        : 'Left the hotspot',
    data: {
      promotedFromWaitlist: promoted.length > 0,
      /**
       * Says plainly whether money came back and, when it did not, why. "You left
       * too late for a refund" is a thing somebody needs to be told, not left to
       * work out from a missing field.
       *
       * `pending: true` with reason `provider_error` is the refund that is owed
       * but was refused for now — `amount` is what will come back on the retry.
       */
      refund: {
        refunded: Boolean(refund.refunded),
        pending: refundPending,
        amount: refundPending ? (refund.quote?.amount ?? 0) : (refund.amount ?? 0),
        reason: refund.refunded ? null : refund.why,
        cutoffHours: refund.quote?.cutoffHours ?? null,
      },
    },
  });
});

export const listParticipants = asyncHandler(async (req, res) => {
  const q = readPagination(req.query);
  const { page, limit } = q;

  // Public list, so people who are coming only. The waitlist is the host's
  // business, and it is on the attendees screen behind an ownership check.
  const filter = { hotspot: req.params.id, status: 'going' };

  const [items, total] = await Promise.all([
    Participant.find(filter)
      .sort({ joinedAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Participant.countDocuments(filter),
  ]);

  const profiles = await getProfiles(req.accessToken, items.map((item) => item.userId));

  res.status(200).json({
    success: true,
    data: items.map((item) => {
      const profile = profiles.get(item.userId);
      return {
        userId: item.userId,
        role: item.role,
        displayName: profile?.displayName ?? item.displayName,
        username: profile?.username ?? item.username,
        avatarUrl: profile?.avatarUrl ?? item.avatarUrl,
        joinedAt: item.joinedAt,
      };
    }),
    meta: pageMeta(q, total, req),
  });
});

// --- save and share --------------------------------------------------------

export const saveHotspot = asyncHandler(async (req, res) => {
  const exists = await Hotspot.exists({ _id: req.params.id });
  if (!exists) throw new ApiError(404, 'Hotspot not found');

  /**
   * `upsert` with `rawResult` tells us whether a row was actually created, which
   * is what decides whether the counter moves. Without that, saving twice would
   * inflate savedCount and lift the hotspot up the trending list for free.
   */
  const result = await SavedHotspot.findOneAndUpdate(
    { hotspot: req.params.id, userId: req.user.id },
    { $setOnInsert: { hotspot: req.params.id, userId: req.user.id } },
    { upsert: true, includeResultMetadata: true }
  );

  const created = !result.lastErrorObject?.updatedExisting;
  if (created) await Hotspot.updateOne({ _id: req.params.id }, bumpAndRescore('savedCount', 1));

  res.status(200).json({ success: true, message: 'Saved', data: { changed: created } });
});

export const unsaveHotspot = asyncHandler(async (req, res) => {
  const removed = await SavedHotspot.findOneAndDelete({
    hotspot: req.params.id,
    userId: req.user.id,
  });
  if (!removed) throw new ApiError(404, 'This hotspot was not saved');

  await Hotspot.updateOne({ _id: req.params.id }, bumpAndRescore('savedCount', -1));

  res.status(200).json({ success: true, message: 'Removed from saved', data: { changed: true } });
});

export const getShareLink = asyncHandler(async (req, res) => {
  const hotspot = await Hotspot.findById(req.params.id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  /**
   * The id, never the slug.
   *
   * The slug follows the name and date, so a rename or reschedule used to break
   * every link already sent on WhatsApp. The id never changes, and a draft has
   * one too — so the link works from the invite screen before publishing.
   * `slug` still travels in the reply for anything that wants a readable label.
   */
  const handle = String(hotspot._id);
  const url = `${env.storage.publicBaseUrl}/h/${handle}`;

  res.status(200).json({
    success: true,
    data: {
      url,
      slug: hotspot.slug,
      deepLink: `chum://hotspot/${handle}`,
      title: hotspot.name,
      text: `Join "${hotspot.name}" on Chum`,
      coverUrl: buildPublicUrl(hotspot.coverKey),
      // "Anyone with the link can request to join" versus "can join" — the copy
      // under the link box depends on the policy, so the policy travels with it.
      joinMode: hotspot.joinPolicy?.mode ?? 'approval',
      spotsLeft: Math.max((hotspot.maxSpots ?? 0) - hotspot.joinedCount, 0),
    },
  });
});

/**
 * Resolves a readable slug to the hotspot, for the link a host just shared.
 *
 * Its own route rather than making `GET /hotspots/{id}` accept either, because
 * "looks like an ObjectId" is a weak test — a 24-character hex slug is unlikely
 * but not impossible, and one endpoint guessing which kind of identifier it was
 * handed is a bug waiting for the first host to name something accordingly.
 */
export const getHotspotBySlug = asyncHandler(async (req, res) => {
  const hotspot = await Hotspot.findOne({ slug: req.params.slug.toLowerCase() });
  if (!hotspot) throw new ApiError(404, 'That link does not point to a hotspot');

  /**
   * The slug route is the *reason* visibility needs a per-read check.
   *
   * This is the forwarded-link path: a connections-only hotspot dropped from every
   * feed is still one WhatsApp message away from a stranger, and this endpoint is
   * where they would arrive.
   */
  await assertNotDeletedFor(req, hotspot);
  await assertCanView(req, hotspot);

  const profiles = await getProfiles(req.accessToken, [hotspot.hostUserId]);
  res.status(200).json({
    success: true,
    data: toHotspotJson(hotspot, { profiles, isHost: hotspot.hostUserId === req.user.id }),
  });
});

// --- my lists --------------------------------------------------------------

const listForUser = async (req, res, filter, { decorate } = {}) => {
  const q = readPagination(req.query);
  const { page, limit } = q;

  const [items, total] = await Promise.all([
    Hotspot.find(filter).sort({ startsAt: 1 }).skip((page - 1) * limit).limit(limit),
    Hotspot.countDocuments(filter),
  ]);

  const profiles = await getProfiles(req.accessToken, items.map((item) => item.hostUserId));

  res.status(200).json({
    success: true,
    data: items.map((item) => {
      const json = toHotspotJson(item, {
        profiles,
        isHost: item.hostUserId === req.user.id,
      });
      // Lets a caller add its own per-row field without a second serialiser —
      // the waitlist list needs the position, and nothing else does.
      return decorate ? { ...json, ...decorate(item) } : json;
    }),
    meta: pageMeta(q, total, req),
  });
};

/**
 * A phase — the Live / Upcoming / Past chips — expressed as a Mongo filter.
 *
 * `live` and `upcoming` are questions about the clock, not about a stored field,
 * so both are date comparisons against `$$NOW`-equivalents computed here. That is
 * the same rule `Hotspot.phase()` applies to a loaded document; the two are kept
 * next to each other in the codebase precisely because they must agree, and a
 * chip whose count disagrees with the badge on the cards inside it is worse than
 * no chip at all.
 */
const phaseFilter = (phase, now = new Date()) => {
  switch (phase) {
    case 'live':
      return { status: 'published', startsAt: { $lte: now }, endsAt: { $gte: now } };
    case 'upcoming':
      return { status: 'published', startsAt: { $gt: now } };
    case 'past':
      return {
        $or: [{ status: 'completed' }, { status: 'published', endsAt: { $lt: now } }],
      };
    case 'draft':
      return { status: 'draft' };
    case 'cancelled':
      return { status: 'cancelled' };
    default:
      return {};
  }
};

/**
 * "Soonest" over a list that mixes the past with what is ahead.
 *
 * A plain `startsAt: 1` put every finished and cancelled hotspot — about 55 of
 * them for the QA host — before the first upcoming one. Instead: what is still
 * on (live and upcoming) first, soonest at the top; then drafts, newest first;
 * then everything over or cancelled, most recent first. Done as one aggregation
 * so the ordering holds across pages, and hydrated back into documents for the
 * serialiser.
 */
const soonestThenRecent = async (filter, now, q) => {
  const ms = (field) => ({ $toLong: { $ifNull: [field, new Date(0)] } });
  const rows = await Hotspot.aggregate([
    { $match: Hotspot.find().cast(Hotspot, filter) },
    {
      $addFields: {
        _bucket: {
          $switch: {
            branches: [
              { case: { $and: [{ $eq: ['$status', 'published'] }, { $gte: ['$endsAt', now] }] }, then: 0 },
              { case: { $eq: ['$status', 'draft'] }, then: 1 },
            ],
            default: 2,
          },
        },
      },
    },
    {
      $addFields: {
        _key: {
          $switch: {
            branches: [
              { case: { $eq: ['$_bucket', 0] }, then: ms('$startsAt') },
              { case: { $eq: ['$_bucket', 1] }, then: { $multiply: [-1, ms('$createdAt')] } },
            ],
            default: { $multiply: [-1, ms('$startsAt')] },
          },
        },
      },
    },
    { $sort: { _bucket: 1, _key: 1, _id: 1 } },
    { $skip: (q.page - 1) * q.limit },
    { $limit: q.limit },
    { $project: { _bucket: 0, _key: 0 } },
  ]);
  return rows.map((row) => Hotspot.hydrate(row));
};

/**
 * The Hotspots tab on your own profile.
 *
 * Replaces what was a bare list with the four things the design puts above it:
 * the chips and their counts, Sort, Filter and a search field.
 *
 * The counts are computed for every chip on every request rather than only for
 * the selected one. They are printed on the chips themselves — "All 8, Live 1,
 * Upcoming 2, Past 4" — so they are not optional extras, and six counts against
 * one indexed field is cheaper than the client making six requests to render one
 * row of chips.
 *
 * They are counted against `phase` alone, deliberately: `search`, `pricing` and
 * `categoryId` narrow the list but not the chips, because the chips are a map of
 * everything the host runs rather than a legend for the current filter.
 * `meta.total` is the filtered number.
 */
export const listHosting = asyncHandler(async (req, res) => {
  const q = parseQuery(hostingQuerySchema, req.query);
  const now = new Date();

  // Archived rows are gone from the host's own list by definition — that is what
  // Delete on a finished hotspot means. See `archivedAt` on the model.
  // Hidden ones move to Settings → Hidden hotspots (GET /hotspots/me/hidden) and
  // are counted separately in `meta.counts.hidden`.
  const mine = { hostUserId: req.user.id, archivedAt: null, hiddenAt: null };

  const filter = { ...mine, ...phaseFilter(q.phase, now) };
  if (q.pricing) filter['pricing.mode'] = q.pricing;
  if (q.categoryId) filter['category.id'] = q.categoryId;
  if (q.search) {
    // Escaped before it reaches a regex, for the same reason people search is.
    const safe = q.search.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);
    filter.name = { $regex: safe, $options: 'i' };
  }

  const sortBy = {
    // Ahead-only phases. Phases that include the past use `soonestThenRecent`:
    // what is ahead soonest-first, then the past newest-first.
    soonest: { startsAt: 1 },
    recent: { createdAt: -1 },
    popular: { joinedCount: -1, startsAt: 1 },
    // "Filling" is about pressure, not headcount: 16 of 22 is more urgent than
    // 30 of 200. Sorted in memory on the page, since there is no index for a
    // ratio and the page is at most 50 rows.
    filling: { startsAt: 1 },
  }[q.sort];

  /**
   * Requests on a cancelled or finished hotspot are not waiting for anything —
   * left out of the banner and the card pills, as in the request inbox.
   */
  const closed = await Hotspot.find({
    ...mine,
    $or: [{ status: { $in: ['cancelled', 'completed'] } }, { endsAt: { $lte: now } }],
  }).distinct('_id');

  const [items, total, counts, pendingRequests, hiddenCount] = await Promise.all([
    q.sort === 'soonest' && ['all', 'past', 'cancelled'].includes(q.phase)
      ? soonestThenRecent(filter, now, q)
      : Hotspot.find(filter).sort(sortBy).skip((q.page - 1) * q.limit).limit(q.limit),
    Hotspot.countDocuments(filter),
    Promise.all(
      // Every phase `hostingQuerySchema` accepts, including `cancelled`. A phase
      // that can be filtered on but has no count is a chip that cannot print its
      // own number, which is how the Cancelled chip ended up blank.
      ['all', 'live', 'upcoming', 'past', 'draft', 'cancelled'].map(async (phase) => [
        phase,
        await Hotspot.countDocuments({ ...mine, ...phaseFilter(phase, now) }),
      ])
    ),
    /**
     * The banner above the list: "3 join requests waiting across 2 hotspots".
     *
     * One grouped aggregation rather than a count per card, because the banner
     * needs both numbers and the cards need their own — and the alternative is a
     * request per hotspot on a screen that already lists twenty.
     */
    JoinRequest.aggregate([
      { $match: { hostUserId: req.user.id, status: 'pending', hotspot: { $nin: closed } } },
      { $group: { _id: '$hotspot', count: { $sum: 1 } } },
    ]),
    Hotspot.countDocuments({ hostUserId: req.user.id, archivedAt: null, hiddenAt: { $ne: null } }),
  ]);

  if (q.sort === 'filling') {
    items.sort(
      (a, b) => b.joinedCount / (b.maxSpots || 1) - a.joinedCount / (a.maxSpots || 1)
    );
  }

  // The face pile on each card. One aggregation for the page — see
  // `avatarsForCards`.
  const avatars = await avatarsForCards(items.map((item) => item._id));
  const profiles = await getProfiles(req.accessToken, profileIdsFor(items, avatars));
  const pendingByHotspot = new Map(pendingRequests.map((row) => [String(row._id), row.count]));
  // The Edit screen's greyed fields, per card — one query for the page.
  const heldMoney = await capturedPaymentHotspotIds(items.map((item) => item._id));

  /**
   * `lat`/`lng` are optional here, unlike on the discovery feed.
   *
   * The design prints "1.2 km" on a host's own card, which is a slightly odd
   * thing to want — you know where your own hotspot is — but it is useful for the
   * host deciding whether to leave now. Optional because the Hotspots tab is
   * reachable without a location permission, and a missing `distanceKm` is a line
   * the card can drop rather than a reason to fail the request.
   */
  const viewer =
    req.query.lat !== undefined && req.query.lng !== undefined
      ? { lat: Number(req.query.lat), lng: Number(req.query.lng) }
      : undefined;

  res.status(200).json({
    success: true,
    data: items.map((item) => ({
      ...toHotspotJson(item, {
        viewer,
        profiles,
        isHost: true,
        avatars: avatars.get(String(item._id)) ?? [],
        editLocks: editLockState(item, { hasCapturedPayment: heldMoney.has(String(item._id)) }),
      }),
      // The "2 requests pending" pill on the card.
      pendingRequestCount: pendingByHotspot.get(String(item._id)) ?? 0,
      /**
       * The four buttons along the foot of the card, which change with the phase.
       * Sent rather than switched on `phase` by the client, because two of the
       * rules are not derivable from the phase alone — see `hostCardActions`.
       */
      actions: hostCardActions(item),
    })),
    meta: {
      ...pageMeta(q, total, req),
      phase: q.phase,
      sort: q.sort,
      // `hidden` is not a chip — it is the "2 hidden" row in Settings. Hidden
      // hotspots are left out of every other count and out of `data`.
      counts: { ...Object.fromEntries(counts), hidden: hiddenCount },
      joinRequests: {
        total: pendingRequests.reduce((sum, row) => sum + row.count, 0),
        hotspots: pendingRequests.length,
      },
    },
  });
});

/**
 * "Delete" on a card, which is not one operation.
 *
 * A draft or a cancelled hotspot is deleted outright — nothing happened, there is
 * nothing to keep. A completed one is archived: it leaves the host's list and
 * keeps its attendance, its takings and the twelve reviews other people wrote.
 * See `archivedAt` on the model for why that asymmetry is deliberate rather than
 * an unfinished feature.
 *
 * A *published, upcoming* hotspot is refused. People are planning around it; the
 * action for that is Cancel, which tells them.
 */
export const removeHotspot = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id, {
    allowAdmin: true,
    role: req.user.role,
  });

  const phase = hotspot.phase();

  if (phase === 'live' || phase === 'upcoming') {
    throw new ApiError(
      409,
      'People are still planning around this — cancel it first with DELETE /hotspots/{id}'
    );
  }

  /**
   * A cancelled hotspot is only erased when nobody ever touched it.
   *
   * One that people joined, paid for or asked about carries payment, refund and
   * request rows that point at it — the Refund Status screen of every attendee
   * reads them — so it is soft-deleted like a finished one (ruled 1 Oct 2026).
   * Erasing it used to orphan those rows.
   */
  const hasHistory =
    hotspot.status === 'cancelled' &&
    Boolean(
      (await Payment.exists({ hotspot: hotspot._id })) ||
        (await Participant.exists({ hotspot: hotspot._id })) ||
        (await JoinRequest.exists({ hotspot: hotspot._id }))
    );

  if (hotspot.status === 'draft' || (hotspot.status === 'cancelled' && !hasHistory)) {
    await Promise.all([
      Participant.deleteMany({ hotspot: hotspot._id }),
      JoinRequest.deleteMany({ hotspot: hotspot._id }),
      SavedHotspot.deleteMany({ hotspot: hotspot._id }),
      HotspotView.deleteMany({ hotspot: hotspot._id }),
    ]);
    if (hotspot.coverKey) await deleteObject({ key: hotspot.coverKey });
    await hotspot.deleteOne();

    return res.status(200).json({
      success: true,
      message: hotspot.status === 'draft' ? 'Draft discarded' : 'Hotspot deleted',
      data: { deleted: true },
    });
  }

  // Idempotent: a second Delete keeps the first timestamp.
  if (!hotspot.archivedAt) {
    hotspot.archivedAt = new Date();
    await hotspot.save();
  }

  // Chat slice 8: a host-removed hotspot's group goes read-only.
  hotspotChanged(hotspot._id, 'archived');

  res.status(200).json({
    success: true,
    message: 'Removed from your list — attendance and reviews are kept',
    data: { deleted: false, archived: true },
  });
});

/**
 * How many hotspots this person hosts — the "8 Hotspots" figure in the profile
 * stats bar.
 *
 * Counts **hosted**, not attended, because the Hotspots tab beneath that number
 * lists the ones they run; a figure that also counted the ones they merely joined
 * would not match the list it sits above.
 *
 * Drafts and cancellations are excluded. A draft is not a hotspot yet, and
 * neither is something that was called off — publishing either into somebody
 * else's view of your profile would be surfacing a decision you had not made.
 * Your own count uses the same rule, so the number does not change depending on
 * who is reading it.
 */
export const countHostedForUser = asyncHandler(async (req, res) => {
  /**
   * Host-deleted hotspots never count. Hidden ones count on your own profile
   * (they are still yours, and the Hotspots tab's "All" is about your records)
   * but not for anybody else — hiding takes a hotspot off the public profile,
   * and a public "8 Hotspots" that included two hidden ones would say so.
   * user-service forwards the viewer's own token, so `req.user.id` is the reader.
   */
  const count = await Hotspot.countDocuments(
    hostedCountFilter(req.params.userId, { includeHidden: req.params.userId === req.user.id })
  );

  res.status(200).json({ success: true, data: { userId: req.params.userId, count } });
});

/**
 * The Joined Hotspots screen, and the rail of the same name on the home screen.
 *
 * A union of two collections, which is what the previous version got wrong. It
 * filtered participants on `status: 'going'` and returned plain hotspot JSON, so
 * the only row it could ever render was "Confirmed" — a seat awaiting payment, a
 * request waiting on a host, a lapsed hold and a hotspot already attended were
 * all simply absent from the one screen whose job is to show them. The design's
 * five chips are five states this endpoint could not express.
 *
 * Both sources are needed and neither is sufficient. A pending request has no
 * participant row at all; a finished attendance has no request. Reading only one
 * gives a list with holes in it, and the holes are the interesting rows.
 *
 * `?limit=5` serves the home rail (screen 78) off the same endpoint, so the chip
 * counts on the full screen and the cards on the home screen can never disagree
 * about what somebody is going to.
 */
export const listJoined = asyncHandler(async (req, res) => {
  const q = parseQuery(joinedQuerySchema, req.query);
  const now = Date.now();

  /**
   * Lapsed holds are released before anything is counted.
   *
   * Without it a row could read "Payment due" with a deadline an hour in the
   * past, offering a Pay button for a seat already back in the pool. The sweeper
   * gets there eventually; this screen cannot wait for it.
   *
   * Scoped to the viewer's own held seats rather than sweeping globally — this is
   * a read on somebody's home screen, not a maintenance job.
   */
  const myHolds = await Participant.find({
    userId: req.user.id,
    status: 'reserved',
    'payment.holdExpiresAt': { $lte: new Date() },
  }).distinct('hotspot');
  for (const hotspotId of myHolds) await releaseExpiredHolds(hotspotId);

  /**
   * Everything the viewer has ever been on or asked about, in two queries.
   *
   * `role: 'member'` is kept only to skip legacy `role: 'host'` rows written by
   * the old flow that seated a host on their own hotspot. A host holds no seat
   * now, so hosted hotspots cannot reach this list at all — those belong on
   * `/hotspots/me/hosting`, and a host is not "joined" to their own thing.
   */
  const [participants, requests, refundPayments, reviews] = await Promise.all([
    Participant.find({ userId: req.user.id, role: 'member' })
      .select('hotspot status checkedInAt updatedAt payment waitlistPosition')
      .lean(),
    JoinRequest.find({ userId: req.user.id })
      .select('hotspot status createdAt decidedAt')
      .lean(),
    // The Refund Status line on a cancelled row. Oldest first, so the map keeps the latest.
    Payment.find({ userId: req.user.id, 'refund.requestedAt': { $ne: null } })
      .sort({ 'refund.requestedAt': 1 })
      .select('hotspot refund')
      .lean(),
    Review.find({ userId: req.user.id }).select('hotspot rating').lean(),
  ]);

  const participantByHotspot = new Map(participants.map((p) => [String(p.hotspot), p]));
  const requestByHotspot = new Map(requests.map((r) => [String(r.hotspot), r]));
  const refundByHotspot = new Map(refundPayments.map((p) => [String(p.hotspot), p]));
  const reviewByHotspot = new Map(reviews.map((r) => [String(r.hotspot), r]));
  // "2 people ahead" per waitlisted row — one small count each, same as /me/waitlisted.
  const aheadByHotspot = new Map(
    await Promise.all(
      participants
        .filter((p) => p.status === 'waitlist')
        .map(async (p) => [String(p.hotspot), await peopleAhead(p.hotspot, p.waitlistPosition)])
    )
  );

  const hotspotIds = [...new Set([...participantByHotspot.keys(), ...requestByHotspot.keys()])];
  if (!hotspotIds.length) {
    return res.status(200).json({
      success: true,
      data: [],
      meta: {
        ...pageMeta(q, 0, req),
        bucket: q.bucket,
        counts: { all: 0, upcoming: 0, requests: 0, past: 0, cancelled: 0 },
        comingUp: 0,
      },
    });
  }

  /**
   * Loaded whole rather than paginated in the database, and that is a deliberate
   * trade.
   *
   * The bucket a row belongs to depends on the viewer's seat *and* the clock, and
   * neither is expressible as a Mongo filter over the Hotspot collection — so the
   * chip counts cannot be `countDocuments` calls the way the host's tab does it.
   * The bound is how many hotspots one person has ever joined or asked about,
   * which is tens, not thousands, and the alternative is either wrong counts or
   * an aggregation pipeline spanning three collections.
   */
  const hotspots = await Hotspot.find({ _id: { $in: hotspotIds } });

  const rows = hotspots
    .map((hotspot) => {
      const key = String(hotspot._id);
      const view = attendeeState(hotspot, {
        participant: participantByHotspot.get(key),
        request: requestByHotspot.get(key),
        refundPayment: refundByHotspot.get(key),
        peopleAhead: aheadByHotspot.get(key),
        review: reviewByHotspot.get(key),
        now,
      });
      // Null for a withdrawn request or a seat they left: they took themselves
      // off, and a row saying so is not something they need on this screen.
      return view ? { hotspot, view } : null;
    })
    .filter(Boolean);

  const counts = {
    all: rows.length,
    upcoming: rows.filter((r) => r.view.bucket === 'upcoming').length,
    requests: rows.filter((r) => r.view.bucket === 'requests').length,
    past: rows.filter((r) => r.view.bucket === 'past').length,
    cancelled: 0,
  };

  /**
   * Called off by the host — the attendee half of the Cancelled Hotspots screen.
   *
   * Every one of these is already counted under Past; this is a filter over it,
   * not a fifth bucket. A seat the person had already left, or a request they
   * withdrew, is not theirs to see here: they were not going when it was called
   * off, and nothing is owed back.
   */
  const cancelledRows = rows.filter(
    (r) =>
      r.view.state === 'cancelled' &&
      participantByHotspot.get(String(r.hotspot._id))?.status !== 'left' &&
      requestByHotspot.get(String(r.hotspot._id))?.status !== 'withdrawn'
  );
  counts.cancelled = cancelledRows.length;

  let visible =
    q.bucket === 'all'
      ? rows
      : q.bucket === 'cancelled'
        ? cancelledRows
        : rows.filter((r) => r.view.bucket === q.bucket);

  if (q.search) {
    const needle = q.search.toLowerCase();
    visible = visible.filter((r) => r.hotspot.name.toLowerCase().includes(needle));
  }

  /**
   * Soonest-first, but with the past reversed.
   *
   * One ordering cannot serve both halves: ahead of you, the next thing matters
   * most; behind you, the most recent does. Sorting everything ascending buried
   * last night's hotspot under one from three months ago.
   */
  // On "All": seats you hold first, then open requests, then the past — so the
  // list opens on tomorrow's confirmed seat, not on a request.
  const rank = { upcoming: 0, requests: 1, past: 2 };
  // Cancelled: the most recently called off first, whatever the sort chip says.
  const cancelledAt = (r) => (r.hotspot.cancellation?.cancelledAt ?? r.hotspot.updatedAt)?.getTime?.() ?? 0;
  visible.sort((a, b) => {
    if (q.bucket === 'cancelled') return cancelledAt(b) - cancelledAt(a);
    const at = a.hotspot.startsAt?.getTime() ?? 0;
    const bt = b.hotspot.startsAt?.getTime() ?? 0;
    if (q.sort === 'recent') return bt - at;
    const ar = rank[a.view.bucket] ?? 1;
    const br = rank[b.view.bucket] ?? 1;
    if (ar !== br) return ar - br;
    return a.view.bucket === 'past' ? bt - at : at - bt;
  });

  const total = visible.length;
  const page = visible.slice((q.page - 1) * q.limit, q.page * q.limit);
  const profiles = await getProfiles(req.accessToken, page.map((r) => r.hotspot.hostUserId));

  res.status(200).json({
    success: true,
    data: page.map(({ hotspot, view }) => ({
      ...toHotspotJson(hotspot, { profiles }),
      ...view,
    })),
    meta: {
      ...pageMeta(q, total, req),
      bucket: q.bucket,
      sort: q.sort,
      // The chips: "All 5 · Upcoming 3 · Requests 1 · Past 1".
      counts,
      // The header line, "5 hotspots · 3 coming up". Same number as the Upcoming
      // chip, named separately because the sentence reads independently of it.
      comingUp: counts.upcoming,
    },
  });
});

/**
 * Hotspots I am queued for but not in — the other half of what `listJoined` used
 * to return by accident.
 *
 * Its own list rather than a flag on the joined one, because they answer
 * different questions: one is "where am I going", the other is "what am I still
 * hoping for". A single list with a badge would put the two in the same place and
 * make the first one wrong.
 */
/**
 * Can I post right now? — the Create Hotspot screen asks on mount, so a blocked
 * host sees why before filling in the form rather than at the Create button.
 */
export const getPostingStatus = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await postingStatus(req.user.id) });
});

/**
 * Everything the Create Hotspot screen reads on mount, in one call: the cancel
 * limit (GET /me/posting-status) and the payout picker (GET /me/payout-accounts),
 * in the same shapes. Both stay as they are for callers that want one half.
 */
export const getCreateForm = asyncHandler(async (req, res) => {
  const [posting, payout] = await Promise.all([postingStatus(req.user.id), payoutAccountListJson(req.user.id)]);
  res.status(200).json({ success: true, data: { posting, payout } });
});

export const listWaitlisted = asyncHandler(async (req, res) => {
  const rows = await Participant.find({ userId: req.user.id, status: 'waitlist' }).select(
    'hotspot waitlistPosition'
  );

  const positions = new Map(rows.map((row) => [String(row.hotspot), row.waitlistPosition]));
  // Counted per row: stored positions keep their gaps, so only the count is the
  // "2 people ahead" the card prints. One small count per waitlisted hotspot.
  const ahead = new Map(
    await Promise.all(
      rows.map(async (row) => [String(row.hotspot), await peopleAhead(row.hotspot, row.waitlistPosition)])
    )
  );

  return listForUser(
    req,
    res,
    { _id: { $in: rows.map((row) => row.hotspot) } },
    {
      decorate: (hotspot) => {
        const n = ahead.get(String(hotspot._id)) ?? null;
        return {
          // Print `position` ("#3"). `waitlistPosition` is the raw stored number
          // and may have gaps; kept for anything that sorts by it.
          waitlistPosition: positions.get(String(hotspot._id)) ?? null,
          peopleAhead: n,
          position: n == null ? null : n + 1,
        };
      },
    }
  );
});

export const listSaved = asyncHandler(async (req, res) => {
  const saves = await SavedHotspot.find({ userId: req.user.id }).select('hotspot');
  // A hotspot the host deleted drops off a saved list — saving it was not being on it.
  return listForUser(req, res, { _id: { $in: saves.map((save) => save.hotspot) }, archivedAt: null });
});
