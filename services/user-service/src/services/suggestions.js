import { Connection } from '../models/connection.model.js';
import { Profile } from '../models/profile.model.js';
import { env } from '../config/env.js';
import { blockedIdsFor } from '../utils/blocks.js';
import { countMutuals } from '../utils/mutuals.js';

/**
 * "People You Might Know" on the home screen.
 *
 * Three signals, in the order they matter:
 *
 *   1. **mutual connections** — the strongest signal there is. Someone two of
 *      your friends know is a far better suggestion than someone who merely
 *      likes football.
 *   2. **shared interest categories** — the step 5 selections.
 *   3. **distance** — a meetup app is local by nature; someone 800 km away is a
 *      worse suggestion than someone in the same city, however much you have in
 *      common.
 *
 * Excluded: yourself, existing connections, and anyone with a pending request in
 * either direction. Suggesting somebody you already asked is noise, and
 * suggesting somebody who asked *you* buries a decision you owe them.
 */

/**
 * Distance is reported as a **band, never a number.**
 *
 * The design shows "0.4 km" on a stranger's card. That is precise enough to walk
 * to, and combined with a name and a photo it is a stalking tool — the kind of
 * thing that is obvious in hindsight after someone gets hurt. A band answers the
 * only question the user actually has ("is this person near me?") and answers it
 * without pinpointing anybody.
 *
 * The exact metres never leave this function.
 */
const distanceBand = (metres) => {
  if (metres === null || metres === undefined) return null;
  const km = metres / 1000;

  if (km < 1) return { band: 'under_1km', label: 'Under 1 km away' };
  if (km < 5) return { band: '1_5km', label: '1-5 km away' };
  if (km < 15) return { band: '5_15km', label: '5-15 km away' };
  if (km < 50) return { band: '15_50km', label: '15-50 km away' };
  return { band: 'far', label: 'Further away' };
};

/**
 * Everyone already linked to this person, in any state.
 *
 * Pending counts: a suggestion you have already acted on is not a suggestion.
 */
const linkedUserIds = async (userId) => {
  const rows = await Connection.find({ $or: [{ userA: userId }, { userB: userId }] })
    .select('userA userB status')
    .lean();

  const accepted = new Set();
  const anyLink = new Set([userId]);

  for (const row of rows) {
    const other = String(row.userA) === String(userId) ? row.userB : row.userA;
    anyLink.add(other);
    if (row.status === 'accepted') accepted.add(other);
  }

  return { accepted, anyLink };
};

/**
 * How many connections each candidate shares with this person.
 *
 * The aggregation now lives in utils/mutuals.js, because the connections list and
 * hotspot-service's join-request cards want the same figure. Anyone already
 * linked is dropped by the caller rather than inside the pipeline: the count
 * itself is what makes a candidate interesting, and filtering early would cost a
 * second pass.
 */
const mutualCounts = (userId, accepted) => countMutuals(accepted);

/**
 * Candidates near this person, by GeoJSON proximity.
 *
 * `$geoNear` has to be the first stage of a pipeline, which is why this is its
 * own query rather than a clause on a bigger one. Returns metres, which
 * distanceBand immediately throws away.
 */
const nearbyCandidates = async (profile, { excludeIds, limit }) => {
  const coords = profile.location?.point?.coordinates;
  if (!coords) return [];

  return Profile.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: coords },
        distanceField: 'metres',
        maxDistance: env.suggestions.radiusKm * 1000,
        query: {
          userId: { $nin: [...excludeIds] },
          /**
           * The "Discoverable nearby" toggle, honoured here.
           *
           * This is the only proximity query over profiles, which makes it the
           * one place the switch has to be respected — a toggle the search
           * ignores is a setting that lies to the person who set it. `$ne: false`
           * rather than `true` so profiles written before the field existed are
           * still found; their default is on.
           */
          'privacy.discoverableNearby': { $ne: false },
          // A deactivated profile is hidden, and being surfaced as a nearby
          // stranger is the most visible thing it could do.
          status: { $ne: 'deactivated' },
        },
        spherical: true,
      },
    },
    { $limit: limit },
  ]);
};

/**
 * Builds the suggestion list.
 *
 * Ranked by a weighted sum rather than any one signal, so a shared friend can
 * outweigh distance and vice versa. The score is returned alongside each card so
 * the ordering is inspectable from outside instead of being a mystery.
 *
 * Paged by keyset on (score desc, userId asc). `after` is the decoded cursor —
 * the last card of the previous page — and this page is everything strictly
 * below it. Keyset rather than offset because the pool is recomputed on every
 * call: if someone is connected to between pages they drop out, and an offset
 * would then skip the card that slid into their place.
 */
export const buildSuggestions = async (userId, { limit = 10, after = null } = {}) => {
  const me = await Profile.findOne({ userId });
  if (!me) return { suggestions: [], reason: 'no_profile', nextEntry: null };

  const { accepted, anyLink } = await linkedUserIds(userId);

  /**
   * Blocked people, in either direction, are treated exactly like existing
   * links: never a candidate. Folded into `anyLink` rather than filtered
   * at the end so all three candidate sources skip them, and the pool is not
   * spent on people who would be dropped anyway.
   */
  for (const id of await blockedIdsFor(userId)) anyLink.add(id);

  const mutuals = await mutualCounts(userId, accepted);
  const myInterests = new Set((me.interests ?? []).map(String));

  // A wider net than one page needs, since scoring reorders it. Independent of
  // `limit` so every page is cut from the same pool — see env.suggestions.
  const poolSize = Math.max(env.suggestions.poolSize, 50);

  const near = await nearbyCandidates(me, { excludeIds: anyLink, limit: poolSize });
  const nearById = new Map(near.map((row) => [String(row.userId), row]));

  /**
   * Candidates come from three places, and the union matters.
   *
   * Proximity alone would never suggest someone across town you have four
   * friends in common with. Mutuals alone would never suggest the person who
   * lives on your street. Interests alone would suggest strangers in another
   * country. So all three contribute, and the score sorts them out.
   */
  const candidateIds = new Set([
    ...nearById.keys(),
    ...[...mutuals.keys()].filter((id) => !anyLink.has(id)),
  ]);

  if (myInterests.size) {
    const sharing = await Profile.find({
      userId: { $nin: [...anyLink] },
      interests: { $in: [...myInterests] },
    })
      // Sorted so the same rows are picked on every call — an unsorted limit is
      // free to return a different subset, which would reshuffle later pages.
      .sort({ userId: 1 })
      .limit(poolSize)
      .select('userId')
      .lean();

    for (const row of sharing) candidateIds.add(String(row.userId));
  }

  // Only the first page can be "empty for a reason". Past it, an empty page just
  // means the pool ran out.
  if (!candidateIds.size) {
    return { suggestions: [], reason: after ? null : 'no_candidates', nextEntry: null };
  }

  const profiles = await Profile.find({ userId: { $in: [...candidateIds] } });

  const scored = profiles
    .filter((candidate) => !anyLink.has(String(candidate.userId)))
    // Interest and mutual candidates are not status-filtered at query time; a
    // deactivated or deleted account must not be suggested from either.
    .filter((candidate) => (candidate.status ?? 'active') === 'active')
    .map((candidate) => {
      const id = String(candidate.userId);
      const mutualCount = mutuals.get(id) ?? 0;
      const shared = (candidate.interests ?? []).filter((interest) =>
        myInterests.has(String(interest))
      );
      const metres = nearById.get(id)?.metres ?? null;
      const distance = distanceBand(metres);

      // Closer is worth more, and the curve is deliberately steep near zero: the
      // difference between 1 km and 3 km matters far more than 30 km vs 40 km.
      const proximityScore = metres === null ? 0 : 10 / (1 + metres / 1000);

      const score =
        mutualCount * env.suggestions.weights.mutual +
        shared.length * env.suggestions.weights.interest +
        proximityScore * env.suggestions.weights.proximity;

      return { candidate, mutualCount, shared, distance, score, id };
    })
    // userId breaks ties so the order is total — the cursor depends on it.
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .filter(
      (entry) =>
        !after || entry.score < after.score || (entry.score === after.score && entry.id > after.userId)
    );

  const page = scored.slice(0, limit);
  const last = page[page.length - 1];
  const nextEntry = scored.length > limit ? { score: last.score, userId: last.id } : null;

  return { suggestions: page, reason: null, nextEntry };
};

export { distanceBand };
