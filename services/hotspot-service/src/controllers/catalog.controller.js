import { HotspotTag, Requirement } from '../models/catalog.model.js';
import { resolveActivitySlug } from '../services/userService.client.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildRequirementIconUrl, slugify } from '../utils/storage.js';
import { checkTag } from '../utils/tagModeration.js';

/**
 * One requirement as the create form wants it.
 *
 * `activitySlug` is the activity being listed for, when there is one. It decides
 * `isOptional`, which is a property of the pairing rather than of the row — the
 * same Gloves entry is optional for football and required for cricket — so
 * without an activity in hand there is no honest answer and the field is left
 * off entirely rather than guessed at.
 */
const toRequirementJson = (requirement, activitySlug = null, { forActivity = false } = {}) => {
  const json = requirement.toJSON();

  // Never null: the create form draws a grid of tiles, and a row that has not had
  // its real icon uploaded yet should be a generic tile, not a blank square.
  // With an activity in hand it is that activity's own artwork when there is one.
  const iconKey = requirement.iconKeyFor(activitySlug);
  json.iconUrl = buildRequirementIconUrl(iconKey);
  json.hasCustomIcon = Boolean(iconKey);

  // `isUniversal` rather than the raw mapping: the form only needs to know
  // whether to file the tile under "Common" or under the activity's own heading,
  // and shipping 29 slugs per row to answer a yes/no question is payload the
  // screen throws away.
  json.isUniversal = !requirement.activities?.length;

  // Keyed on whether an activity was *asked about*, not on whether it resolved.
  // An id that matches nothing still narrows the list to the universal rows, and
  // those have an honest answer — always optional. Omitting the field there would
  // mean a client that sent `activityId` sometimes gets it and sometimes does
  // not, which is worse than either.
  if (forActivity) json.isOptional = requirement.isOptionalFor(activitySlug);

  delete json.iconKey;
  delete json.activities;
  return json;
};

/**
 * The Requirements dropdown on the create form.
 *
 * With `activityId` the list narrows to that activity plus the universal rows —
 * football returns a ball, shoes, shin guards and optional gloves. Without it the whole
 * catalog comes back, which is what the filter sheet on the recommended screen
 * wants; it filters across activities, so narrowing there would hide the very
 * options it exists to offer.
 *
 * The client sends an id because that is what it holds from `/catalog/interests`;
 * the mapping is stored by slug, so the id is translated first.
 */
export const listRequirements = asyncHandler(async (req, res) => {
  const filter = { isActive: true };
  if (req.query.search) filter.label = { $regex: String(req.query.search).trim(), $options: 'i' };

  const activityId = req.query.activityId ? String(req.query.activityId).trim() : null;
  let activitySlug = null;

  if (activityId) {
    activitySlug = await resolveActivitySlug(req.accessToken, activityId);
    // An id that resolves to nothing leaves only the universal rows. Falling back
    // to the unfiltered catalog would be worse than a short list: the host would
    // pick a tile the write path then rejects.
    Object.assign(
      filter,
      activitySlug ? Requirement.filterForActivity(activitySlug) : { activities: { $size: 0 } }
    );
  }

  const requirements = await Requirement.find(filter).sort({ sortOrder: 1, label: 1 });
  const json = requirements.map((item) =>
    toRequirementJson(item, activitySlug, { forActivity: Boolean(activityId) })
  );

  // Required first, then universal, so the tiles the host actually has to bring
  // lead and "Water bottle" does not push "Shin guards" off the first row.
  // Array.sort is stable, so `sortOrder` still decides within each group.
  if (activityId) {
    json.sort(
      (a, b) =>
        Number(a.isUniversal) - Number(b.isUniversal) || Number(a.isOptional) - Number(b.isOptional)
    );
  }

  res.status(200).json({ success: true, data: json });
});

/**
 * Suggestion chips for the Tags row.
 *
 * Only approved tags. A phrase a host typed into "+ Add tag" is on their own
 * hotspot immediately, but it is not offered to everybody else until it has
 * either been used by enough separate hosts or approved by an admin — see the
 * `status` field on HotspotTag.
 *
 * Curated chips sort above custom ones regardless of counts. The design names
 * specific chips — "All levels", "Casual play", "Bring a friend" — and ordering
 * purely by `usageCount` would let the first organic tag to be used twice push a
 * designed chip off the row. Within each group it is most-used first, so popular
 * custom tags still rise.
 */
export const listTags = asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const filter = HotspotTag.publicFilter();
  if (req.query.search) filter.label = { $regex: String(req.query.search).trim(), $options: 'i' };

  const tags = await HotspotTag.find(filter)
    .sort({ isCustom: 1, usageCount: -1, label: 1 })
    .limit(limit);

  res.status(200).json({ success: true, data: tags.map(toPublicTagJson) });
});

/**
 * Checks one tag the moment it is typed, so "+ Add tag" can answer inline.
 *
 * Exists purely for the timing. The same rules run on `POST /hotspots` and that
 * is the check that actually protects anything — this one can be skipped by any
 * client that chooses not to call it, so it is a convenience, never the gate. The
 * two share `checkTag`, so they cannot drift into disagreeing about what is
 * allowed.
 *
 * **Writes nothing.** Creating the row here would fill the catalog with tags from
 * forms that were abandoned, and put them on the moderation queue where a human
 * would have to decide about phrases nobody ever published.
 *
 * Answers 200 with a verdict rather than 400 on a bad tag. Someone typing a word
 * into a text field and being told it will not do is the endpoint working, not
 * the request failing; a 400 would push a routine inline hint down the client's
 * error path.
 */
export const validateTag = asyncHandler(async (req, res) => {
  const label = String(req.body?.label ?? '').trim();

  const reason = checkTag(label);
  if (reason) {
    return res.status(200).json({ success: true, data: { label, valid: false, reason } });
  }

  const slug = slugify(label);
  const existing = await HotspotTag.findOne({ slug }).select('label status isActive');

  if (existing?.status === 'rejected') {
    return res.status(200).json({
      success: true,
      data: { label, valid: false, reason: 'That tag is not allowed' },
    });
  }

  const isKnown = Boolean(existing && existing.status === 'approved' && existing.isActive);

  return res.status(200).json({
    success: true,
    data: {
      // The catalog's own casing when it is a known chip, so "casual play"
      // becomes "Casual play" rather than a near-duplicate of it.
      label: isKnown ? existing.label : label,
      slug,
      valid: true,
      isKnown,
      // Straight-talking for the UI: a brand-new phrase goes on this hotspot but
      // is not offered to anyone else until it has been approved.
      willBeSuggested: isKnown,
    },
  });
});

/**
 * A tag as the create form needs it.
 *
 * Moderation state is stripped: every row here is approved by definition, so
 * `status` carries no information for this caller, and `moderatedBy` is an admin
 * account id that has no business being readable by every signed-in user.
 */
const toPublicTagJson = (tag) => {
  const json = tag.toJSON();
  delete json.status;
  delete json.moderatedBy;
  delete json.moderatedAt;
  return json;
};

export { toRequirementJson };
