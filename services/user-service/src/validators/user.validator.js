import { z } from 'zod';

import { AUDIENCE_LEVELS, EXPERIENCE_BANDS, GENDERS, SKIPPABLE_STEPS } from '../models/profile.model.js';
import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from '../utils/username.js';

const preferences = z
  .object({
    language: z.string().trim().min(2).max(10).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    newsletter: z.boolean().optional(),
  })
  .optional();

/**
 * The *shape* of a username on every route that accepts one.
 *
 * New usernames are 3–20 since 1 Oct 2026 (was 30) — the Change Username screen
 * prints "3–20 characters" and a 14 / 20 counter. Existing longer handles are
 * grandfathered, which is why this schema still lets 30 through: Edit Profile
 * sends the whole form, the user's unchanged 24-character handle included, and
 * refusing it here would make that profile impossible to save at all. The 20
 * limit is applied to *new values* by `planUsernameChange` (utils/username.js),
 * which every write path calls, and by `newUsernameSchema` below.
 */
export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(USERNAME_MIN_LENGTH, `Username must be at least ${USERNAME_MIN_LENGTH} characters`)
  .max(30, `Username must be at most ${USERNAME_MAX_LENGTH} characters`)
  .regex(/^[a-z0-9._]+$/, 'Username may contain only letters, numbers, dots and underscores');

/** A username somebody is about to pick — `GET /users/username-available`. */
export const newUsernameSchema = usernameSchema.pipe(
  z.string().max(USERNAME_MAX_LENGTH, `Username must be at most ${USERNAME_MAX_LENGTH} characters`)
);

export const upsertProfileSchema = z.object({
  displayName: z.string().trim().min(2, 'displayName must be at least 2 characters').max(120),
  username: usernameSchema.optional(),
  bio: z.string().trim().max(140).optional(),
  avatarUrl: z.string().trim().url('avatarUrl must be a valid URL').nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  location: z.string().trim().max(120).nullable().optional(),
  preferences,
});

export const updateProfileSchema = upsertProfileSchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

// --- step 2 ---------------------------------------------------------------

/**
 * An empty string from a cleared or never-filled input means "no value". The app
 * (≤ 25 Oct 2026) sends dateOfBirth: '' when no date is picked and country: ''
 * when the phone could not name the country; refusing those 400s the whole save.
 */
const blankTo = (replacement) => (value) =>
  typeof value === 'string' && value.trim() === '' ? replacement : value;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'dateOfBirth must be YYYY-MM-DD')
  .refine((value) => !Number.isNaN(Date.parse(value)), 'dateOfBirth is not a real date')
  .refine((value) => {
    const dob = new Date(value);
    const thirteenYearsAgo = new Date();
    thirteenYearsAgo.setFullYear(thirteenYearsAgo.getFullYear() - 13);
    return dob <= thirteenYearsAgo;
  }, 'You must be at least 13 years old');

export const basicInfoSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120),
  username: usernameSchema,
  dateOfBirth: z.preprocess(blankTo(undefined), isoDate.optional()),
  // "Optional" is printed next to Gender on the screen.
  gender: z.enum(GENDERS).nullable().optional(),
  location: z
    .object({
      address: z.string().trim().max(250).optional(),
      city: z.string().trim().max(120).optional(),
      country: z.preprocess(blankTo(undefined), z.string().trim().length(2).toUpperCase().optional()),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
      source: z.enum(['auto', 'manual']).optional(),
    })
    .optional(),
  // The counter on the design reads 0/140.
  bio: z.string().trim().max(140, 'Bio must be 140 characters or fewer').optional(),
});

// --- step 3 ---------------------------------------------------------------

export const professionalInfoSchema = z
  .object({
    jobTitle: z.string().trim().max(120).nullable().optional(),
    company: z.string().trim().max(120).nullable().optional(),
    industries: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid industry id')).max(5).optional(),
    experienceBand: z.enum(EXPERIENCE_BANDS).nullable().optional(),
    skills: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    portfolioUrl: z.string().trim().url('portfolioUrl must be a valid URL').nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

// --- step 5 ---------------------------------------------------------------

export const interestsSchema = z.object({
  // Interest category ids, not interest ids — step 5 selects "Music", never
  // "Hip-Hop". One is the minimum because the catalog holds only a few
  // categories.
  interests: z
    .array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid interest category id'))
    .min(1, 'Pick at least one interest')
    .max(30),
});

/**
 * The Privacy block on Edit Profile.
 *
 * `visibility` is still the whole-profile switch; the three booleans narrow what
 * a permitted viewer sees. All optional, because the screen writes each toggle as
 * it is flipped rather than on Save — a toggle that only took effect once you
 * remembered to press Save at the bottom of a long form would be a toggle people
 * think is broken.
 */
export const privacySchema = z
  .object({
    visibility: z.enum(['private', 'public']).optional(),
    showLocation: z.boolean().optional(),
    discoverableNearby: z.boolean().optional(),
    showConnectionCount: z.boolean().optional(),
    shareStatus: z.boolean().optional(),

    // Settings → Privacy & safety → MESSAGES. See the model for who enforces each.
    messagesFrom: z.enum(AUDIENCE_LEVELS).optional(),
    readReceipts: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one setting must be provided',
  });

/**
 * "Type DELETE to confirm". Exact and case-sensitive on purpose — `delete` or
 * `Delete ` is a 400. The field is the last thing between a tap and a permanent
 * loss, and a check that forgives near-misses is not much of a check.
 */
export const accountDeletionSchema = z.object({
  confirm: z.literal('DELETE', {
    errorMap: () => ({ message: 'Type DELETE (in capitals) to confirm' }),
  }),
});

/**
 * One Save for the whole Edit Profile screen.
 *
 * The wizard's three PUTs — `/basic`, `/professional`, `/interests` — are the
 * right shape for a wizard, where each step is its own commit. They are the wrong
 * shape for this screen, which has a single "Save Changes" button over all three
 * sections: three requests behind one button means a half-saved profile whenever
 * the second one fails, and no sensible way to report which half.
 *
 * Deliberately **not** built by composing the wizard schemas with `.partial()`.
 * Those require `fullName` and `username` because step 2 cannot be finished
 * without them; here every field is optional because the host may be editing only
 * their bio. Reusing them would have meant either a wrong rule or a `.partial()`
 * whose behaviour changes the day someone adds a required field to step 2.
 */
export const editProfileSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120).optional(),
    username: usernameSchema.optional(),
    dateOfBirth: z.preprocess(blankTo(null), isoDate.nullable().optional()),
    gender: z.enum(GENDERS).nullable().optional(),
    location: z
      .object({
        address: z.string().trim().max(250).nullable().optional(),
        city: z.string().trim().max(120).nullable().optional(),
        country: z.preprocess(blankTo(null), z.string().trim().length(2).toUpperCase().nullable().optional()),
        lat: z.number().min(-90).max(90).nullable().optional(),
        lng: z.number().min(-180).max(180).nullable().optional(),
        source: z.enum(['auto', 'manual']).optional(),
      })
      .optional(),
    bio: z.string().trim().max(140, 'Bio must be 140 characters or fewer').optional(),

    professional: z
      .object({
        jobTitle: z.string().trim().max(120).nullable().optional(),
        company: z.string().trim().max(120).nullable().optional(),
        industries: z
          .array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid industry id'))
          .max(5)
          .optional(),
        experienceBand: z.enum(EXPERIENCE_BANDS).nullable().optional(),
        skills: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
        portfolioUrl: z
          .string()
          .trim()
          .url('Portfolio must be a valid URL')
          .nullable()
          .optional()
          // The field is labelled Optional and shows a LinkedIn URL. An empty
          // string from a cleared input is a clear instruction to remove it, and
          // failing validation on it would be the form fighting the user.
          .or(z.literal('').transform(() => null)),
      })
      .optional(),

    // Category ids, same as step 5. Unlike step 5 the minimum is zero: clearing
    // your interests on an established profile is allowed, even though you could
    // not have got through onboarding without picking one.
    interests: z
      .array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid interest category id'))
      .max(30)
      .optional(),

    /**
     * The three Privacy toggles that live on this same Edit Profile screen
     * (edit profile 2.png) — not `visibility` and not `shareStatus`, which are
     * set elsewhere and stay on `privacySchema` / `PATCH /users/me/privacy`.
     */
    privacy: z
      .object({
        showLocation: z.boolean().optional(),
        discoverableNearby: z.boolean().optional(),
        showConnectionCount: z.boolean().optional(),
      })
      .optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

/**
 * "Deactivate account".
 *
 * Takes a body it barely needs, on purpose: an irreversible-looking action
 * reached by a bare POST is one mis-routed tap away from happening by accident.
 * `confirm: true` makes the request say what it is doing.
 */
export const deactivateSchema = z.object({
  confirm: z.literal(true, { message: 'Send confirm: true to deactivate' }),
  reason: z.string().trim().max(280).optional(),
});

// --- wizard ---------------------------------------------------------------

export const skipStepSchema = z.object({
  step: z
    .number()
    .int()
    .refine((value) => SKIPPABLE_STEPS.includes(value), {
      message: `Only steps ${SKIPPABLE_STEPS.join(', ')} can be skipped`,
    }),
});
