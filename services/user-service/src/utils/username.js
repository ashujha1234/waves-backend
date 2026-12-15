import { Profile } from '../models/profile.model.js';
import { ApiError } from './ApiError.js';

/**
 * Username rules — Settings → Username (1 Oct 2026).
 *
 *   3–20 characters · letters, numbers, dots and underscores · not taken
 *   "You can change this once every 30 days. Your old link stops working right
 *    away, so tell people who saved it."
 *
 * Every route that can write a username goes through `planUsernameChange`:
 * `PUT /users/me`, `PATCH /users/me`, `PATCH /users/me/profile` and the wizard's
 * `PUT /users/me/basic`. Four doors to one field is exactly how a rule ends up
 * enforced on three of them, so the rule lives here and the doors only call it.
 *
 * The old handle is released the moment the new one is saved — there is no
 * redirect table (ruling: "old profile link stops working immediately"), and
 * nothing to reserve it for, so somebody else may take it straight away.
 */

export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
export const USERNAME_COOLDOWN_DAYS = 30;

const COOLDOWN_MS = USERNAME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

/**
 * Whether a write of this profile's username counts towards the cooldown.
 *
 * The first pick does not — that is the ruling. "First pick" is read as
 * "anything before onboarding is finished", not only "the very first write":
 * the wizard has a Back button, and someone who typed `aayushi_s`, went back
 * and changed it to `aayushi.sharma` on the same screen has still only chosen a
 * username once.
 */
const countsTowardsCooldown = (profile) =>
  Boolean(profile?.username) && Boolean(profile?.onboarding?.completedAt);

/**
 * The block under CURRENT on the Change Username screen.
 *
 *   setAt         when the current handle was written — "Set 12 Mar 2026".
 *                 Falls back to the profile's createdAt for handles written
 *                 before this was tracked, which is the closest honest date.
 *   changedAt     the last change that started a cooldown, or null.
 *   nextChangeAt  when the next change is allowed; null when it already is.
 *   canChange     the Save button.
 */
export const usernameMeta = (profile, now = new Date()) => {
  const changedAt = profile?.usernameChangedAt ? new Date(profile.usernameChangedAt) : null;
  const unlocksAt = changedAt ? new Date(changedAt.getTime() + COOLDOWN_MS) : null;
  const canChange = !unlocksAt || unlocksAt <= now;

  return {
    setAt: profile?.username ? (profile.usernameSetAt ?? profile.createdAt ?? null) : null,
    changedAt,
    nextChangeAt: canChange ? null : unlocksAt,
    canChange,
    cooldownDays: USERNAME_COOLDOWN_DAYS,
    minLength: USERNAME_MIN_LENGTH,
    maxLength: USERNAME_MAX_LENGTH,
  };
};

/**
 * Decides whether `requested` may replace this profile's username, and returns
 * the fields to write if so — `null` when there is nothing to change.
 *
 * Throws:
 *   409 USERNAME_TAKEN             somebody else holds it (checked here as well as
 *                                  by the availability endpoint, because the
 *                                  handle can go in the seconds between the two)
 *   409 USERNAME_CHANGE_COOLDOWN   changed within the last 30 days; `nextChangeAt`
 *                                  says when it unlocks
 *
 * `requested` is expected already validated and lowercased by `usernameSchema`.
 * `profile` may be null (a `PUT /users/me` creating the row), which is a first
 * pick by definition.
 */
export const planUsernameChange = async (profile, requested, userId) => {
  if (!requested) return null;

  const current = profile?.username ?? null;
  // Re-sending your own handle is not a change — and is how a grandfathered
  // 24-character username survives an Edit Profile save.
  if (current === requested) return null;

  // The 20 limit, on new values only (validators let up to 30 through for the
  // grandfathered case above).
  if (requested.length > USERNAME_MAX_LENGTH) {
    throw new ApiError(400, 'Validation failed', {
      username: `Username must be at most ${USERNAME_MAX_LENGTH} characters`,
    });
  }

  const owner = await Profile.findOne({ username: requested }).select('userId').lean();
  if (owner && owner.userId !== userId) {
    throw new ApiError(409, 'That username has just been taken', {
      code: 'USERNAME_TAKEN',
      username: 'Already taken',
    });
  }

  const counts = countsTowardsCooldown(profile);

  if (counts) {
    const meta = usernameMeta(profile);
    if (!meta.canChange) {
      throw new ApiError(
        409,
        `You can change your username once every ${USERNAME_COOLDOWN_DAYS} days`,
        {
          code: 'USERNAME_CHANGE_COOLDOWN',
          changedAt: meta.changedAt,
          nextChangeAt: meta.nextChangeAt,
          cooldownDays: USERNAME_COOLDOWN_DAYS,
        }
      );
    }
  }

  const now = new Date();
  return {
    username: requested,
    usernameSetAt: now,
    ...(counts ? { usernameChangedAt: now } : {}),
  };
};
