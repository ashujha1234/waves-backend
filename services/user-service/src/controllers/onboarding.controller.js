import { Card } from '../models/card.model.js';
import { Industry, InterestCategory, Skill } from '../models/catalog.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import {
  ONBOARDING_STEPS,
  Profile,
  REQUIRED_STEPS,
} from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import {
  TOTAL_STEPS,
  buildAllSteps,
  buildSingleStep,
  isValidStep,
} from '../utils/onboardingSteps.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { toProfileJson } from '../utils/profileView.js';
import { planUsernameChange } from '../utils/username.js';
import { buildFileName, buildPublicUrl, deleteObject, putObject, slugify } from '../utils/storage.js';

const STEP_NAMES = {
  1: 'photo',
  2: 'basic',
  3: 'professional',
  4: 'identity',
  5: 'interests',
};

/** Creates the profile row on first touch so every step can assume it exists. */
const getOrCreateProfile = async (userId) => {
  const existing = await Profile.findOne({ userId });
  if (existing) return existing;
  return Profile.create({ userId });
};

const hasSubmittedIdentity = (userId) =>
  KycDocument.exists({ userId, status: { $in: ['pending', 'in_review', 'verified'] } });

const markStep = (profile, step, { skipped = false } = {}) => {
  const done = new Set(profile.onboarding.completedSteps);
  const skips = new Set(profile.onboarding.skippedSteps);

  if (skipped) {
    skips.add(step);
    done.delete(step);
  } else {
    done.add(step);
    skips.delete(step);
  }

  profile.onboarding.completedSteps = [...done].sort((a, b) => a - b);
  profile.onboarding.skippedSteps = [...skips].sort((a, b) => a - b);

  // Advance to the first step not yet touched, so a resumed wizard lands where
  // the user left off rather than always at the beginning.
  const touched = new Set([...done, ...skips]);
  const next = [1, 2, 3, 4, 5].find((candidate) => !touched.has(candidate));
  profile.onboarding.currentStep = next ?? 5;
};

const saveProfile = async (profile) => {
  profile.recomputeCompleteness(Boolean(await hasSubmittedIdentity(profile.userId)));
  await profile.save();
  return profile;
};

const missingRequiredSteps = (profile) => {
  const done = new Set(profile.onboarding.completedSteps);
  return REQUIRED_STEPS.filter((step) => !done.has(step));
};

const onboardingView = (profile) => ({
  currentStep: profile.onboarding.currentStep,
  completedSteps: profile.onboarding.completedSteps,
  skippedSteps: profile.onboarding.skippedSteps,
  completedAt: profile.onboarding.completedAt,
  completenessScore: profile.onboarding.completenessScore,
  missing: profile.onboarding.missing,
  // Required steps only — `missing` above also lists the skippable sections,
  // so it cannot tell the client which screen blocks Finish Setup.
  missingSteps: missingRequiredSteps(profile).map((step) => ({ step, name: STEP_NAMES[step] })),
  isComplete: Boolean(profile.onboarding.completedAt),
  totalSteps: 5,
});

/**
 * Stamps completion once. A second call — Finish Setup tapped twice, or the
 * interests edited again from the profile screen — keeps the original date.
 */
const completeIfReady = (profile) => {
  if (!profile.onboarding.completedAt && !missingRequiredSteps(profile).length) {
    profile.onboarding.completedAt = new Date();
  }
};

/**
 * The identity row on the Setup Complete screen. Three states only: the screen
 * has no design for a rejection yet, so a rejected document reads as pending
 * until it does, and a draft that was never sent reads as not started.
 */
const identityStatus = async (userId) => {
  const statuses = await KycDocument.distinct('status', { userId });
  if (statuses.includes('verified')) return 'verified';
  if (statuses.some((status) => ['pending', 'in_review', 'rejected'].includes(status))) {
    return 'pending';
  }
  return 'not_started';
};

/**
 * Everything the Setup Complete screen draws, so it renders from one response:
 * "You're all set, Aayushi", the photo / interests / identity rows and the
 * "Next up" card prompt. Interest ids are resolved to labels here for the same
 * reason the step data does it — the client should not join catalogs by hand.
 */
const buildSummary = async (profile) => {
  const [categories, identity, cardCount] = await Promise.all([
    InterestCategory.find({ _id: { $in: profile.interests }, isActive: true })
      .select('label sortOrder')
      .sort({ sortOrder: 1, label: 1 })
      .lean(),
    identityStatus(profile.userId),
    Card.countDocuments({ userId: profile.userId }),
  ]);

  const preview = categories.slice(0, 2).map((category) => category.label);
  const count = categories.length;

  return {
    firstName: (profile.fullName || profile.displayName || '').trim().split(/\s+/)[0] || null,
    photo: {
      status: profile.avatarKey ? 'added' : 'skipped',
      url: buildPublicUrl(profile.avatarKey),
    },
    interests: { count, preview, remaining: count - preview.length },
    identity: { status: identity },
    nextUp: cardCount === 0 ? { type: 'create_card' } : null,
  };
};

// --- wizard ----------------------------------------------------------------

export const getOnboarding = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  await saveProfile(profile);

  res.status(200).json({
    success: true,
    data: { ...onboardingView(profile), summary: await buildSummary(profile) },
  });
});

/**
 * The Back button's data source: what was saved for one step, or for all five.
 *
 *   GET /users/me/onboarding/steps      -> all five, one call
 *   GET /users/me/onboarding/steps/2    -> just step 2
 *
 * The all-steps form exists because Back should be instant. A client that
 * fetches once on entering the wizard never touches the network again while the
 * user moves back and forth. The single-step form is for a deep link that opens
 * straight into step 3.
 *
 * A profile that does not exist yet is not an error — a fresh signup pressing
 * Back on step 1 gets every step as `not_started` with empty values, rather than
 * a 404 it would have to special-case.
 */
export const getStepData = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  const raw = req.params.step;

  if (raw === undefined) {
    return res.status(200).json({
      success: true,
      data: {
        totalSteps: TOTAL_STEPS,
        currentStep: profile.onboarding.currentStep,
        isComplete: Boolean(profile.onboarding.completedAt),
        steps: await buildAllSteps(profile),
      },
    });
  }

  // Digits only: Number.parseInt('2.5') is 2, which would silently serve step 2
  // for a request that asked for something that does not exist.
  const step = /^\d+$/.test(String(raw)) ? Number.parseInt(raw, 10) : NaN;
  if (!isValidStep(step)) {
    throw new ApiError(400, `Step must be a number between 1 and ${TOTAL_STEPS}.`, {
      field: 'step',
      action: 'retry',
    });
  }

  return res.status(200).json({ success: true, data: await buildSingleStep(profile, step) });
});

export const skipStep = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  markStep(profile, req.body.step, { skipped: true });
  await saveProfile(profile);

  res.status(200).json({ success: true, data: onboardingView(profile) });
});

export const completeOnboarding = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  await saveProfile(profile);

  const missing = missingRequiredSteps(profile);

  // Name what is missing rather than a bare rejection — the client needs to know
  // which screen to send the user back to.
  if (missing.length) {
    throw new ApiError(400, 'Finish the required steps first', {
      missingSteps: missing.map((step) => ({ step, name: STEP_NAMES[step] })),
    });
  }

  completeIfReady(profile);
  await profile.save();

  res.status(200).json({
    success: true,
    message: 'Setup complete',
    data: {
      onboarding: onboardingView(profile),
      profile: toProfileJson(profile),
      summary: await buildSummary(profile),
    },
  });
});

// --- step 1: photo ---------------------------------------------------------

export const uploadAvatar = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);

  const fileName = buildFileName({
    kind: 'avatar',
    parts: [profile.username || 'user', req.user.id.slice(-8)],
    mimeType: req.file.mimetype,
    originalName: req.file.originalname,
  });

  const key = await putObject({
    visibility: 'public',
    folder: 'avatars',
    fileName,
    buffer: req.file.buffer,
  });

  // Remove the previous file only after the new one is safely written.
  const previous = profile.avatarKey;
  profile.avatarKey = key;
  markStep(profile, ONBOARDING_STEPS.PHOTO);
  await saveProfile(profile);
  if (previous && previous !== key) await deleteObject({ visibility: 'public', key: previous });

  const profileJson = toProfileJson(profile);
  res.status(201).json({
    success: true,
    data: {
      profile: profileJson,
      onboarding: onboardingView(profile),
      // Also at the top level: Edit Profile reads data.avatarUrl (app ≤ 25 Oct
      // 2026). Same value as profile.avatarUrl; kept for older builds.
      avatarUrl: profileJson.avatarUrl ?? null,
    },
  });
});

export const deleteAvatar = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  if (!profile.avatarKey) throw new ApiError(404, 'No profile photo to remove');

  await deleteObject({ visibility: 'public', key: profile.avatarKey });
  profile.avatarKey = null;
  await saveProfile(profile);

  res.status(200).json({ success: true, data: { profile: toProfileJson(profile) } });
});

// --- step 2: tell us about you ---------------------------------------------

export const updateBasicInfo = asyncHandler(async (req, res) => {
  const { fullName, username, dateOfBirth, gender, location, bio } = req.body;
  const profile = await getOrCreateProfile(req.user.id);

  /**
   * Same rule set as every other username write (utils/username.js): taken →
   * 409 USERNAME_TAKEN, longer than 20 → 400, and — only once onboarding is
   * finished — a change inside 30 days → 409 USERNAME_CHANGE_COOLDOWN. While the
   * wizard is still open the pick is free, Back button and all.
   */
  const usernameFields = await planUsernameChange(profile, username, req.user.id);

  profile.fullName = fullName;
  if (usernameFields) Object.assign(profile, usernameFields);
  // displayName defaults to the full name; the profile screens show it later.
  if (!profile.displayName) profile.displayName = fullName;
  if (dateOfBirth !== undefined) profile.dateOfBirth = new Date(dateOfBirth);
  if (gender !== undefined) profile.gender = gender;
  if (bio !== undefined) profile.bio = bio;

  if (location) {
    profile.location = {
      address: location.address ?? profile.location?.address ?? null,
      city: location.city ?? profile.location?.city ?? null,
      country: location.country ?? profile.location?.country ?? null,
      coordinates: {
        lat: location.lat ?? profile.location?.coordinates?.lat ?? null,
        lng: location.lng ?? profile.location?.coordinates?.lng ?? null,
      },
      source: location.source ?? 'manual',
    };
  }

  markStep(profile, ONBOARDING_STEPS.BASIC);
  await saveProfile(profile);

  res.status(200).json({
    success: true,
    data: { profile: toProfileJson(profile), onboarding: onboardingView(profile) },
  });
});

// --- step 3: professional info ---------------------------------------------

/**
 * Free-typed skills are recorded in the catalog as custom entries and counted,
 * so the "+ Add custom" field feeds back into the suggestion list instead of
 * scattering near-duplicate strings across profiles.
 */
const recordSkills = async (labels = []) => {
  for (const label of labels) {
    const slug = slugify(label);
    if (!slug) continue;
    await Skill.findOneAndUpdate(
      { slug },
      { $setOnInsert: { slug, label: label.trim(), isCustom: true }, $inc: { usageCount: 1 } },
      { upsert: true, new: true }
    );
  }
};

export const updateProfessionalInfo = asyncHandler(async (req, res) => {
  const profile = await getOrCreateProfile(req.user.id);
  const { jobTitle, company, industries, experienceBand, skills, portfolioUrl } = req.body;

  if (industries) {
    const found = await Industry.countDocuments({ _id: { $in: industries }, isActive: true });
    if (found !== industries.length) {
      throw new ApiError(400, 'One or more industries do not exist');
    }
    profile.professional.industries = industries;
  }

  if (jobTitle !== undefined) profile.professional.jobTitle = jobTitle;
  if (company !== undefined) profile.professional.company = company;
  if (experienceBand !== undefined) profile.professional.experienceBand = experienceBand;
  if (portfolioUrl !== undefined) profile.professional.portfolioUrl = portfolioUrl;

  if (skills) {
    profile.professional.skills = skills;
    await recordSkills(skills);
  }

  markStep(profile, ONBOARDING_STEPS.PROFESSIONAL);
  await saveProfile(profile);

  res.status(200).json({
    success: true,
    data: { profile: toProfileJson(profile), onboarding: onboardingView(profile) },
  });
});

// --- step 5: interests -----------------------------------------------------

export const updateInterests = asyncHandler(async (req, res) => {
  const { interests } = req.body;
  const profile = await getOrCreateProfile(req.user.id);

  const unique = [...new Set(interests)];
  const found = await InterestCategory.countDocuments({ _id: { $in: unique }, isActive: true });
  if (found !== unique.length) {
    throw new ApiError(400, 'One or more interest categories do not exist');
  }

  profile.interests = unique;
  markStep(profile, ONBOARDING_STEPS.INTERESTS);
  // Finish Setup on step 5 sends only this request, so completion happens here
  // rather than waiting for a POST /onboarding/complete the app never makes.
  completeIfReady(profile);
  await saveProfile(profile);

  res.status(200).json({
    success: true,
    data: {
      profile: toProfileJson(profile),
      onboarding: onboardingView(profile),
      summary: await buildSummary(profile),
    },
  });
});

export { getOrCreateProfile, hasSubmittedIdentity, markStep, onboardingView, saveProfile };
