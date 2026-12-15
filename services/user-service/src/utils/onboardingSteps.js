import { Industry, InterestCategory } from '../models/catalog.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import {
  ONBOARDING_STEPS,
  REQUIRED_STEPS,
  SKIPPABLE_STEPS,
} from '../models/profile.model.js';
import { toInterestCategoryJson } from './profileView.js';
import { buildPublicUrl } from './storage.js';

/**
 * One place that says what each wizard step owns.
 *
 * The wizard writes through five separate endpoints, so without this the
 * definition of "step 3's data" would live implicitly in whichever controller
 * happened to save it. Reading it back for a Back button needs the same
 * definition, and two copies of it would drift.
 *
 * Two rules the shapes here follow:
 *
 *   1. **Field names match the PUT body.** `values` from step 2 can be dropped
 *      straight back into the form *and* straight back into PUT /users/me/basic
 *      with no remapping. That is what makes a Back button cheap rather than a
 *      translation layer.
 *   2. **Ids are resolved to labels.** The profile stores ObjectIds for
 *      industries, skills and interest categories. Returning those raw would
 *      force the client to fetch three catalogs and join by hand just to
 *      re-render chips it already rendered once — which is the whole reason this
 *      endpoint exists rather than the client picking fields out of
 *      GET /users/me.
 */

export const STEP_NAMES = {
  [ONBOARDING_STEPS.PHOTO]: 'photo',
  [ONBOARDING_STEPS.BASIC]: 'basic',
  [ONBOARDING_STEPS.PROFESSIONAL]: 'professional',
  [ONBOARDING_STEPS.IDENTITY]: 'identity',
  [ONBOARDING_STEPS.INTERESTS]: 'interests',
};

export const TOTAL_STEPS = Object.keys(STEP_NAMES).length;

export const isValidStep = (step) =>
  Number.isInteger(step) && step >= 1 && step <= TOTAL_STEPS;

/**
 * Dates go back out in the shape their own PUT accepts — `YYYY-MM-DD`, matching
 * the date input on the screen. Handing back a full ISO timestamp would mean the
 * client had to trim it before re-submitting, which is exactly the translation
 * step these values exist to avoid.
 */
const toDateOnly = (value) => (value ? new Date(value).toISOString().slice(0, 10) : null);

/**
 * Catalog rows for every id this profile references, fetched once for the whole
 * response rather than per step. Building all five steps then costs three
 * queries, not nine.
 */
const loadCatalogs = async (profile) => {
  const industryIds = profile.professional?.industries ?? [];
  const interestIds = profile.interests ?? [];

  // Skills are deliberately absent here. The profile stores them as the plain
  // labels the user typed, not as references — step 3 has a "+ Add custom"
  // field, so a skill does not have to exist in the catalog to be on a profile.
  // The Skill collection is an autocomplete list with usage counts, not the
  // source of truth for what someone put on their profile.
  const [industries, categories] = await Promise.all([
    industryIds.length ? Industry.find({ _id: { $in: industryIds } }) : [],
    interestIds.length ? InterestCategory.find({ _id: { $in: interestIds } }) : [],
  ]);

  return {
    industries: new Map(industries.map((row) => [String(row._id), row])),
    categories: new Map(categories.map((row) => [String(row._id), row])),
  };
};

/**
 * Step 4 is the one step whose data is not simply profile fields — it lives in
 * the KYC collection, which is deliberately separate.
 *
 * Everything about the submission comes back: which document, which sides, the
 * filename the user picked, when it was sent, and why it was rejected. The scan
 * itself does not. That file is the only thing in this system that is never
 * served statically, and the only door to it is an admin route with a
 * short-lived signed link. A URL returned here would end up in browser history,
 * logs, crash reports and screenshots — a different blast radius from an avatar,
 * and the reason `fileKey` is stripped in the model's own toJSON.
 *
 * The metadata is enough for the screen: "Aadhaar Card · front + back ·
 * aadhaar-front.jpg · sent 10:42 · rejected: photo was blurry" answers both
 * questions a user has on returning to this step.
 */
const identityValues = async (userId) => {
  const documents = await KycDocument.find({ userId }).sort({ createdAt: 1 });

  if (!documents.length) {
    return {
      status: 'not_started',
      countryCode: null,
      documentType: null,
      sidesSubmitted: [],
      files: [],
      submittedAt: null,
      reviewedAt: null,
      rejectionReason: null,
    };
  }

  const priority = ['rejected', 'draft', 'pending', 'in_review', 'verified'];
  const overall = documents
    .map((doc) => doc.status)
    .sort((a, b) => priority.indexOf(a) - priority.indexOf(b))[0];

  const front = documents.find((doc) => doc.side === 'front') ?? documents[0];

  return {
    status: overall,
    countryCode: front.countryCode,
    documentType: front.documentType,
    sidesSubmitted: documents.map((doc) => doc.side),
    // Filename, type and size — enough for the user to recognise what they
    // sent. No key, no URL.
    files: documents.map((doc) => ({
      side: doc.side,
      originalName: doc.originalName ?? null,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      status: doc.status,
    })),
    submittedAt: documents.find((doc) => doc.submittedAt)?.submittedAt ?? null,
    reviewedAt: documents.find((doc) => doc.reviewedAt)?.reviewedAt ?? null,
    rejectionReason: documents.find((doc) => doc.rejectionReason)?.rejectionReason ?? null,
  };
};

const stepValues = {
  [ONBOARDING_STEPS.PHOTO]: (profile) => ({
    avatarUrl: buildPublicUrl(profile.avatarKey),
  }),

  [ONBOARDING_STEPS.BASIC]: (profile) => ({
    fullName: profile.fullName ?? null,
    displayName: profile.displayName ?? null,
    username: profile.username ?? null,
    dateOfBirth: toDateOnly(profile.dateOfBirth),
    gender: profile.gender ?? null,
    bio: profile.bio ?? '',
    location: {
      address: profile.location?.address ?? null,
      city: profile.location?.city ?? null,
      country: profile.location?.country ?? null,
      lat: profile.location?.coordinates?.lat ?? null,
      lng: profile.location?.coordinates?.lng ?? null,
      source: profile.location?.source ?? null,
    },
  }),

  [ONBOARDING_STEPS.PROFESSIONAL]: (profile, catalogs) => ({
    jobTitle: profile.professional?.jobTitle ?? null,
    company: profile.professional?.company ?? null,
    experienceBand: profile.professional?.experienceBand ?? null,
    portfolioUrl: profile.professional?.portfolioUrl ?? null,
    industries: (profile.professional?.industries ?? [])
      .map((id) => catalogs.industries.get(String(id)))
      .filter(Boolean)
      .map((row) => ({ id: String(row._id), slug: row.slug, label: row.label })),
    // Returned as the same array of strings PUT /users/me/professional accepts,
    // so the chips can be re-rendered and re-submitted without translation.
    skills: [...(profile.professional?.skills ?? [])],
  }),

  [ONBOARDING_STEPS.INTERESTS]: (profile, catalogs) => ({
    categories: (profile.interests ?? [])
      .map((id) => catalogs.categories.get(String(id)))
      .filter(Boolean)
      .map(toInterestCategoryJson),
  }),
};

const stepStatus = (profile, step) => {
  if (profile.onboarding?.completedSteps?.includes(step)) return 'completed';
  if (profile.onboarding?.skippedSteps?.includes(step)) return 'skipped';
  return 'not_started';
};

/**
 * One step, ready for a form to consume.
 *
 * `catalogs` is passed in rather than fetched here so building all five steps
 * shares one set of lookups.
 */
export const buildStep = async (profile, step, catalogs) => ({
  step,
  name: STEP_NAMES[step],
  status: stepStatus(profile, step),
  isRequired: REQUIRED_STEPS.includes(step),
  canSkip: SKIPPABLE_STEPS.includes(step),
  previousStep: step > 1 ? step - 1 : null,
  nextStep: step < TOTAL_STEPS ? step + 1 : null,
  values:
    step === ONBOARDING_STEPS.IDENTITY
      ? await identityValues(profile.userId)
      : stepValues[step](profile, catalogs),
});

export const buildAllSteps = async (profile) => {
  const catalogs = await loadCatalogs(profile);

  return Promise.all(
    Object.keys(STEP_NAMES)
      .map(Number)
      .sort((a, b) => a - b)
      .map((step) => buildStep(profile, step, catalogs))
  );
};

export const buildSingleStep = async (profile, step) => {
  // Only step 3 and 5 reference the catalogs at all, so the others skip the
  // lookups entirely.
  const needsCatalogs =
    step === ONBOARDING_STEPS.PROFESSIONAL || step === ONBOARDING_STEPS.INTERESTS;

  const catalogs = needsCatalogs
    ? await loadCatalogs(profile)
    : { industries: new Map(), categories: new Map() };

  return buildStep(profile, step, catalogs);
};
