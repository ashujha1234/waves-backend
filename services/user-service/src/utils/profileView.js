import { presenceOf } from '../models/profile.model.js';
import { buildPublicUrl } from './storage.js';

/**
 * The non-owner-safe slice of `location` — city and country only, gated by
 * "Show location on profile". Never coordinates and never the street address:
 * the design's own copy is "Others see your city, never your exact spot", and
 * this is the only place a viewer learns anything about where somebody is.
 * Shared by both non-owner views so the shape can't drift between them.
 */
const publicLocation = (profile) => {
  if (profile.privacy?.showLocation === false) return null;
  const city = profile.location?.city ?? null;
  const country = profile.location?.country ?? null;
  if (!city && !country) return null;
  return { city, country };
};

/**
 * Single place that turns a Profile document into API shape. Storage keys are
 * internal; clients only ever see resolved URLs.
 */
export const toProfileJson = (profile) => {
  if (!profile) return null;
  const json = profile.toJSON();
  json.avatarUrl = buildPublicUrl(profile.avatarKey);
  /**
   * The green dot on your own avatar (screen 62). `presence.lastSeenAt` is raw
   * on the owner view — everywhere else reads it through `presenceOf`, and the
   * owner view is not a client's job to duplicate that 5-minute window in.
   */
  json.isOnline = presenceOf(profile);
  return json;
};

/**
 * The publicly safe view of a profile — what a feed card, comment row or
 * connection list shows.
 *
 * Built by naming the fields to include rather than deleting the ones to hide.
 * A subtractive version leaks every field added later until someone remembers
 * to exclude it; this one has to be edited on purpose to expose anything new.
 */
export const toPublicProfileJson = (profile, { showPresence = false } = {}) => {
  if (!profile) return null;

  return {
    userId: profile.userId,
    displayName: profile.displayName || profile.fullName || null,
    username: profile.username || null,
    avatarUrl: buildPublicUrl(profile.avatarKey),
    bio: profile.bio || '',
    visibility: profile.visibility ?? 'private',
    identityVerified: Boolean(profile.identityVerified),

    /**
     * The subtitle on a connection row — "Product Designer", "Photographer".
     *
     * Added here rather than fetched per row, because every screen that lists
     * people shows it: connections, search results, suggestions, the invite
     * picker. It was already being fetched by the suggestions endpoint alone,
     * which is how the connections list ended up with a blank second line.
     */
    jobTitle: profile.professional?.jobTitle ?? null,

    /** `{city, country}`, or null if hidden/unset — see `publicLocation`. */
    location: publicLocation(profile),

    /**
     * The green dot. A boolean derived from a timestamp the viewer never sees —
     * "last seen 4 minutes ago" on a stranger's card is a surveillance feature,
     * and a dot that is on or off is not.
     *
     * Connections only (13 Oct 2026): "Show online status — Connections can see
     * when you're active". The caller knows the viewer and passes `showPresence`
     * for an accepted connection; everyone else gets `false`, the same answer as
     * offline, so a stranger cannot tell "offline" from "not shown to you".
     */
    isOnline: showPresence ? presenceOf(profile) : false,
  };
};

/**
 * What a stranger sees of a **private** account — screen 73 in its locked state.
 *
 * As of 7 Sep 2026 this carries the same identity fields as the public view —
 * `bio`, `jobTitle` and `location` (still behind its own `showLocation` gate,
 * same as the public view) — so a private account no longer withholds anything
 * beyond what `restricted` itself signals: no post/connection/stats lists (those
 * stay gated on their own endpoints), and — as everywhere outside the owner's
 * own view — never coordinates. `restricted: true` is what still tells a client
 * to draw the locked state (grey out tabs, no Posts/Connections count detail),
 * not an empty bio or job title, which a person who simply left them blank
 * would also produce.
 *
 * A private account answers 200 with this rather than 403. A stranger has to be
 * able to tell they found the right person before pressing Connect; refusing
 * outright would make the request they are meant to send impossible to aim.
 * `GET /users/{userId}/connections` does refuse, and the difference is the point:
 * a name is not an enumeration of somebody's circle.
 *
 * Named fields, not deletions, for the same reason as toPublicProfileJson: a
 * subtractive version leaks every field added later until somebody remembers to
 * exclude it.
 */
export const toRestrictedProfileJson = (profile) => {
  if (!profile) return null;

  return {
    userId: profile.userId,
    displayName: profile.displayName || profile.fullName || null,
    username: profile.username || null,
    avatarUrl: buildPublicUrl(profile.avatarKey),
    bio: profile.bio || '',
    visibility: profile.visibility ?? 'private',
    identityVerified: Boolean(profile.identityVerified),
    jobTitle: profile.professional?.jobTitle ?? null,
    location: publicLocation(profile),
    // Only ever drawn for a viewer who is not connected, so never online.
    isOnline: false,
    restricted: true,
  };
};

export const toInterestCategoryJson = (category) => {
  const json = typeof category.toJSON === 'function' ? category.toJSON() : { ...category };
  json.imageUrl = buildPublicUrl(category.imageKey);
  json.iconUrl = buildPublicUrl(category.iconKey);
  delete json.imageKey;
  delete json.iconKey;
  return json;
};

export const toInterestJson = (interest) => {
  const json = typeof interest.toJSON === 'function' ? interest.toJSON() : { ...interest };
  json.imageUrl = buildPublicUrl(interest.imageKey);
  delete json.imageKey;
  return json;
};

export const toCountryJson = (country) => {
  const json = typeof country.toJSON === 'function' ? country.toJSON() : { ...country };
  json.flagUrl = buildPublicUrl(country.flagKey);
  delete json.flagKey;
  return json;
};

export const toDocumentTypeJson = (documentType) => {
  const json =
    typeof documentType.toJSON === 'function' ? documentType.toJSON() : { ...documentType };
  json.iconUrl = buildPublicUrl(documentType.iconKey);
  delete json.iconKey;
  return json;
};
