import { HotspotTag, Requirement } from '../models/catalog.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { isRequirementIconInUse } from '../utils/requirementIcons.js';
import { buildFileName, deleteObject, putObject, slugify } from '../utils/storage.js';
import { checkTag } from '../utils/tagModeration.js';
import { toRequirementJson } from './catalog.controller.js';

export const listRequirementsAdmin = asyncHandler(async (req, res) => {
  const filter = {};
  // Admins see deactivated rows too; the public catalog never does.
  if (req.query.isActive !== undefined) filter.isActive = req.query.isActive === 'true';
  // Slug, not id: an admin tool edits the mapping in the terms it is stored in,
  // and asking it to translate first would put a user-service round trip in the
  // middle of a list call.
  if (req.query.activitySlug) {
    Object.assign(filter, Requirement.filterForActivity(String(req.query.activitySlug).trim()));
  }

  // The one view that can answer "which icons are still placeholders?", which is
  // the whole reason an admin opens this screen before a launch.
  if (req.query.hasCustomIcon !== undefined) {
    filter.iconKey = req.query.hasCustomIcon === 'true' ? { $ne: null } : null;
  }

  const items = await Requirement.find(filter).sort({ sortOrder: 1, label: 1 });
  // Unlike the public list this one keeps `activities`: the mapping is exactly
  // what an admin screen exists to edit, and hiding it would mean fetching each
  // row again to find out what it is currently mapped to.
  res.status(200).json({
    success: true,
    data: items.map((item) => ({ ...toRequirementJson(item), activities: item.toJSON().activities })),
  });
});

export const createRequirement = asyncHandler(async (req, res) => {
  const payload = { ...req.body };
  if (!payload.slug) payload.slug = slugify(payload.label);

  const item = await Requirement.create(payload);
  res.status(201).json({ success: true, data: toRequirementJson(item) });
});

export const updateRequirement = asyncHandler(async (req, res) => {
  const item = await Requirement.findById(req.params.id);
  if (!item) throw new ApiError(404, 'Requirement not found');

  // Same rule as setRequirementActivities: a new activity list keeps each
  // pairing's own icon.
  const update = { ...req.body };
  if (update.activities) {
    const icons = new Map(item.activities.map((entry) => [entry.slug, entry.iconKey]));
    update.activities = update.activities.map((entry) => ({
      ...entry,
      iconKey: icons.get(entry.slug) ?? null,
    }));
  }
  item.set(update);
  await item.save();

  res.status(200).json({ success: true, data: toRequirementJson(item) });
});

export const deleteRequirement = asyncHandler(async (req, res) => {
  const item = await Requirement.findById(req.params.id);
  if (!item) throw new ApiError(404, 'Requirement not found');

  // Soft delete by default: hotspots keep a denormalised copy, but hard-deleting
  // still breaks any admin view that resolves the id back to a row.
  if (req.query.hard === 'true') {
    await item.deleteOne();
    return res.status(204).send();
  }

  item.isActive = false;
  await item.save();
  return res.status(200).json({ success: true, message: 'Requirement deactivated' });
});

/**
 * Replaces which activities a requirement applies to.
 *
 * A whole-list PUT rather than add/remove endpoints, because the admin screen
 * edits this as a set of checkboxes — sending the resulting set is one call and
 * one source of truth, where a pair of delta endpoints would let two admins
 * editing at once produce a mapping neither of them chose.
 *
 * Sending `[]` marks the requirement universal.
 */
export const setRequirementActivities = asyncHandler(async (req, res) => {
  const item = await Requirement.findById(req.params.id);
  if (!item) throw new ApiError(404, 'Requirement not found');

  // The admin screen sends slugs and flags only. Each pairing's own icon is
  // carried over by slug, so ticking a box does not throw away its artwork.
  const icons = new Map(item.activities.map((entry) => [entry.slug, entry.iconKey]));
  item.activities = req.body.activities.map((entry) => ({
    ...entry,
    iconKey: icons.get(entry.slug) ?? null,
  }));
  await item.save();

  res.status(200).json({
    success: true,
    data: { ...toRequirementJson(item), activities: item.toJSON().activities },
  });
});

export const reorderRequirements = asyncHandler(async (req, res) => {
  await Promise.all(
    req.body.items.map((entry) =>
      Requirement.updateOne({ _id: entry.id }, { $set: { sortOrder: entry.sortOrder } })
    )
  );
  res.status(200).json({ success: true, message: 'Order updated' });
});

// --- tags ------------------------------------------------------------------

/**
 * The moderation queue.
 *
 * Defaults to `status=pending` when nothing is asked for, because that is the
 * list somebody opening this screen came to work through — showing all several
 * hundred tags by default would bury the dozen that need a decision.
 */
export const listTagsAdmin = asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);

  const filter = {};
  if (req.query.status) filter.status = String(req.query.status);
  else if (req.query.all !== 'true') filter.status = 'pending';

  if (req.query.isActive !== undefined) filter.isActive = req.query.isActive === 'true';
  if (req.query.search) filter.label = { $regex: String(req.query.search).trim(), $options: 'i' };

  // Most-used pending tags first: those are the ones already appearing on real
  // hotspots, so a wrong call there costs the most.
  const tags = await HotspotTag.find(filter).sort({ usageCount: -1, label: 1 }).limit(limit);

  res.status(200).json({ success: true, data: tags.map((tag) => tag.toJSON()) });
});

/**
 * Creates a curated chip — one of the designed suggestions, not something a host
 * typed.
 *
 * Born `approved` and `isCustom: false`, which is also what puts it above organic
 * tags in the public ordering. The wordlist still applies: an admin typing a slur
 * by accident should be caught by the same gate as anyone else.
 */
export const createTag = asyncHandler(async (req, res) => {
  const reason = checkTag(req.body.label);
  if (reason) throw new ApiError(400, reason);

  const slug = req.body.slug || slugify(req.body.label);

  // Upsert rather than create: the phrase may already exist as a pending organic
  // tag, and an admin adding it as a curated chip is a clearer signal than the
  // 409 a plain insert would answer with.
  const tag = await HotspotTag.findOneAndUpdate(
    { slug },
    {
      $set: {
        label: req.body.label.trim(),
        isCustom: false,
        status: 'approved',
        isActive: true,
        moderatedBy: req.user.id,
        moderatedAt: new Date(),
      },
      $setOnInsert: { slug },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
  );

  res.status(201).json({ success: true, data: tag.toJSON() });
});

/**
 * Approve, reject or rename a tag.
 *
 * Rejecting is the moderation verb and it is terminal by design — see the
 * `status` field on HotspotTag. It does not touch hotspots that already carry the
 * phrase: those are the hosts' own words on their own events, and rewriting them
 * after the fact is not what "remove from the suggestion list" should mean.
 */
export const updateTag = asyncHandler(async (req, res) => {
  if (req.body.label) {
    const reason = checkTag(req.body.label);
    if (reason) throw new ApiError(400, reason);
  }

  const update = { ...req.body };
  if (update.label) update.label = update.label.trim();
  if (update.status) {
    update.moderatedBy = req.user.id;
    update.moderatedAt = new Date();
  }

  const tag = await HotspotTag.findByIdAndUpdate(
    req.params.id,
    { $set: update },
    { new: true, runValidators: true }
  );
  if (!tag) throw new ApiError(404, 'Tag not found');

  res.status(200).json({ success: true, data: tag.toJSON() });
});

/**
 * Takes a tag out of the suggestion list.
 *
 * Soft by default and, unlike the requirement equivalent, it also sets `rejected`
 * — a deactivated tag that stayed `pending` would be promoted back into
 * circulation by the usage threshold the moment three more hosts typed it.
 */
export const deleteTag = asyncHandler(async (req, res) => {
  const tag = await HotspotTag.findById(req.params.id);
  if (!tag) throw new ApiError(404, 'Tag not found');

  if (req.query.hard === 'true') {
    await tag.deleteOne();
    return res.status(204).send();
  }

  tag.isActive = false;
  tag.status = 'rejected';
  tag.moderatedBy = req.user.id;
  tag.moderatedAt = new Date();
  await tag.save();

  return res.status(200).json({ success: true, message: 'Tag rejected and deactivated' });
});

// --- icons -----------------------------------------------------------------

export const uploadRequirementIcon = asyncHandler(async (req, res) => {
  const item = await Requirement.findById(req.params.id);
  if (!item) throw new ApiError(404, 'Requirement not found');

  const fileName = buildFileName({
    kind: 'requirement',
    parts: [item.slug],
    mimeType: req.file.mimetype,
    originalName: req.file.originalname,
  });

  const key = await putObject({ folder: 'requirements', fileName, buffer: req.file.buffer });

  const previous = item.iconKey;
  item.iconKey = key;
  await item.save();
  // The old file may also be an activity pairing's icon or on a hotspot's frozen copy.
  if (previous && previous !== key && !(await isRequirementIconInUse(previous))) {
    await deleteObject({ key: previous });
  }

  res.status(201).json({ success: true, data: toRequirementJson(item) });
});
