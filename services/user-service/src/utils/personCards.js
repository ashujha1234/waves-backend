import { InterestCategory } from '../models/catalog.model.js';
import { Connection } from '../models/connection.model.js';
import { toPublicProfileJson } from './profileView.js';
import { loadVerifiedUserIds } from './verified.js';

/**
 * What the Connect button should say for each of these people, in one query.
 *
 * The same four states as GET /users/{userId}/connect — none, requested,
 * awaiting_your_approval, connected — so a search row and a profile screen can
 * never disagree about the button.
 */
export const loadConnectionStates = async (viewerId, userIds) => {
  const ids = [...new Set(userIds.map(String))].filter((id) => id !== String(viewerId));
  const states = new Map(ids.map((id) => [id, 'none']));
  if (!ids.length) return states;

  const rows = await Connection.find({
    $or: [
      { userA: String(viewerId), userB: { $in: ids } },
      { userB: String(viewerId), userA: { $in: ids } },
    ],
  })
    .select('userA userB status requestedBy')
    .lean();

  for (const row of rows) {
    const other = row.userA === String(viewerId) ? row.userB : row.userA;
    if (row.status === 'accepted') states.set(other, 'connected');
    else if (row.status === 'pending') {
      states.set(other, row.requestedBy === String(viewerId) ? 'requested' : 'awaiting_your_approval');
    }
  }

  return states;
};

/**
 * Person rows for search — the card fields, plus the two things a search row
 * draws that a profile card does not: the Connect button's state, and the
 * interest line under the handle ("@rahul_m · Sports, Music").
 *
 * Interests are the person's step-5 **categories**, resolved to labels here so
 * the client does not join the catalog by hand. One catalog query for the page,
 * not one per row.
 */
export const toPersonCards = async (viewerId, profiles) => {
  const userIds = profiles.map((profile) => profile.userId);
  const categoryIds = [...new Set(profiles.flatMap((profile) => (profile.interests ?? []).map(String)))];

  const [verified, states, categories] = await Promise.all([
    loadVerifiedUserIds(userIds),
    loadConnectionStates(viewerId, userIds),
    categoryIds.length
      ? InterestCategory.find({ _id: { $in: categoryIds }, isActive: true })
          .select('label sortOrder')
          .lean()
      : [],
  ]);

  const byId = new Map(categories.map((category) => [String(category._id), category]));

  return profiles.map((profile) => {
    const connectionState = states.get(String(profile.userId)) ?? 'none';
    return {
      // The green dot only for an accepted connection — see toPublicProfileJson.
      ...toPublicProfileJson(profile, { showPresence: connectionState === 'connected' }),
      identityVerified: verified.has(profile.userId),
      connectionState,
      interests: (profile.interests ?? [])
        .map((id) => byId.get(String(id)))
        .filter(Boolean)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((category) => ({ id: String(category._id), label: category.label })),
    };
  });
};

// Escaped before it reaches a regex — an unescaped query lets a caller inject a
// pattern and turn a search into a denial of service.
export const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, (match) => `\\${match}`);

/**
 * The people half of search, shared by GET /users/search and GET /search so the
 * two can never rank or filter differently.
 *
 * A deactivated account is not findable, and neither is a deleted one (`status`
 * is `deleted` then). The projection has to carry everything
 * `toPublicProfileJson` reads — trimming it to the fields a card *used* to show
 * is how the job title and the presence dot once came back null on search alone.
 *
 * `excludeIds` is the viewer's block set (either direction — utils/blocks.js).
 * Applied in the query rather than after it, so a page of 20 is still 20 and
 * the section count never includes somebody the viewer cannot open.
 */
export const PERSON_PROJECTION =
  'userId fullName displayName username avatarKey bio visibility professional privacy presence location.city location.country interests';

export const peopleSearchFilter = (viewerId, query, excludeIds = []) => {
  const pattern = { $regex: escapeRegex(query), $options: 'i' };
  return {
    userId: { $nin: [viewerId, ...excludeIds] },
    status: 'active',
    $or: [{ displayName: pattern }, { fullName: pattern }, { username: pattern }],
  };
};
