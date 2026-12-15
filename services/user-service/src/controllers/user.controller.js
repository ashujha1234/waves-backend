import { env } from '../config/env.js';
import { Block } from '../models/block.model.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { DELETED_DISPLAY_NAME, ONLINE_WINDOW_MS, Profile, presenceOf } from '../models/profile.model.js';
import { notifyChatUserChanged } from '../services/chatService.client.js';
import { notifyVisibilityChange } from '../services/feedService.client.js';
import { reverseGeocode } from '../services/geocode.client.js';
import { getAccountSummary } from '../services/hotspotAccount.client.js';
import { getHostedHotspotCount, getPostCount } from '../services/stats.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { blockedIdsFor, isBlockedPair } from '../utils/blocks.js';
import { toProfileJson, toPublicProfileJson, toRestrictedProfileJson } from '../utils/profileView.js';
import { buildPublicUrl } from '../utils/storage.js';
import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH, planUsernameChange, usernameMeta } from '../utils/username.js';
import { loadVerifiedUserIds } from '../utils/verified.js';
import { newUsernameSchema } from '../validators/user.validator.js';
import { pageMeta, readOffsetPage, readTopSlice } from '../utils/pagination.js';
import { PERSON_PROJECTION, loadConnectionStates, peopleSearchFilter, toPersonCards } from '../utils/personCards.js';

/**
 * A username candidate cut to the 20-character limit, without a dangling
 * separator — `aayushi_sharma_mumba` reads fine, `aayushi_sharma_` less so.
 */
const fitUsername = (candidate) => candidate.slice(0, USERNAME_MAX_LENGTH).replace(/[._]+$/, '');

/**
 * Builds alternatives for a taken username, mirroring the "auto-suggested based
 * on your name" hint under the field. Only suggestions that are actually free
 * are returned — offering a taken one would be worse than offering none.
 *
 * Every candidate is ≤ 20 characters (1 Oct 2026). The root is cut first so the
 * suffix survives — `aayushi_sharma26` is a suggestion, a root truncated back to
 * the taken name is not.
 */
const suggestUsernames = async (base) => {
  const root = base.slice(0, USERNAME_MAX_LENGTH - 3);
  const candidates = [
    `${root}_`,
    `${root}1`,
    `${root}${new Date().getFullYear() % 100}`,
    `${root}_official`,
    `the${root}`,
  ].filter(
    (candidate) =>
      candidate !== base && candidate.length >= USERNAME_MIN_LENGTH && candidate.length <= USERNAME_MAX_LENGTH
  );

  const taken = await Profile.find({ username: { $in: candidates } }).select('username').lean();
  const takenSet = new Set(taken.map((profile) => profile.username));

  return candidates.filter((candidate) => !takenSet.has(candidate)).slice(0, 3);
};

/**
 * Powers the "auto-suggested based on your name" hint under the username field.
 * Every returned handle is checked against the collection, so the app never
 * suggests something that is already gone.
 */
export const getUsernameSuggestions = asyncHandler(async (req, res) => {
  const name = String(req.query.name || '').trim();
  if (name.length < 2) throw new ApiError(400, 'Provide a name of at least 2 characters');

  const parts = name.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
  const [first = 'user', ...rest] = parts;
  const last = rest.at(-1);
  const year = new Date().getFullYear() % 100;

  const candidates = [
    last ? `${first}_${last}` : first,
    last ? `${first}.${last}` : `${first}_`,
    last ? `${first}${last}` : `${first}${year}`,
    `${first}_${year}`,
    last ? `${first}_${last}${year}` : `the_${first}`,
    `the_${first}`,
  ]
    // ≤ 20 since 1 Oct 2026 — a suggestion the save would then refuse is worse
    // than no suggestion.
    .map(fitUsername)
    .filter((candidate) => candidate.length >= USERNAME_MIN_LENGTH);

  const unique = [...new Set(candidates)];
  const taken = await Profile.find({ username: { $in: unique } }).select('username').lean();
  const takenSet = new Set(taken.map((profile) => profile.username));

  res.status(200).json({
    success: true,
    data: { suggestions: unique.filter((candidate) => !takenSet.has(candidate)).slice(0, 5) },
  });
});

/**
 * The "Available" chip — wizard step 2 and Settings → Username.
 *
 * Also answers the other half of the Save button on the settings screen: even a
 * free handle cannot be taken if the caller changed theirs in the last 30 days.
 * `canChange` / `nextChangeAt` carry that, so the screen can grey the button and
 * say when, instead of letting the user type a name, see "Available", tap Save
 * and only then hear about the cooldown.
 *
 * During onboarding `canChange` is always true — the first pick does not start
 * the clock (see utils/username.js).
 */
export const checkUsernameAvailability = asyncHandler(async (req, res) => {
  const parsed = newUsernameSchema.safeParse(req.query.u ?? '');
  const me = await Profile.findOne({ userId: req.user.id })
    .select('username usernameSetAt usernameChangedAt onboarding.completedAt createdAt')
    .lean();

  // Your own current handle is checked before the length rule, so a
  // grandfathered 24-character username still reads as "yours" rather than as
  // a validation error.
  const raw = String(req.query.u ?? '').trim().toLowerCase();
  const isCurrent = Boolean(me?.username) && raw === me.username;

  if (!parsed.success && !isCurrent) {
    throw new ApiError(400, parsed.error.issues[0].message, {
      u: parsed.error.issues[0].message,
    });
  }

  const username = isCurrent ? raw : parsed.data;
  const owner = await Profile.findOne({ username }).select('userId').lean();

  // The caller's own username reads as available so re-saving an unchanged
  // profile does not light the field up red.
  const available = !owner || owner.userId === req.user.id;

  const meta = usernameMeta(me);
  // Mid-wizard, or no handle yet: the pick is free regardless of the clock.
  const firstPick = !me?.username || !me?.onboarding?.completedAt;
  const canChange = firstPick || meta.canChange;

  res.status(200).json({
    success: true,
    data: {
      username,
      available,
      isCurrent,
      suggestions: available ? [] : await suggestUsernames(username),
      current: me?.username ?? null,
      canChange,
      nextChangeAt: canChange ? null : meta.nextChangeAt,
      cooldownDays: meta.cooldownDays,
      maxLength: USERNAME_MAX_LENGTH,
    },
  });
});

/**
 * The stats bar: "24 Posts · 8 Hotspots · 156 Connections".
 *
 * Three numbers, two of which live in other services. Gathered here rather than
 * by the client, which would otherwise fire three requests to draw one row of
 * text and then have to decide what to render when the second is slower than
 * the third.
 *
 * Counts that could not be fetched come back as `null`, not `0`, and the client
 * shows a dash. Those are different facts: nobody should read "0 Posts" on their
 * own profile because feed-service was restarting. Neither fan-out call throws —
 * see stats.client.js — so embedding this in a profile response can slow that
 * response down but can never fail it.
 *
 * `connections` is omitted entirely when the owner has hidden it — see the
 * `showConnectionCount` toggle. Omitted rather than nulled, so a client cannot
 * tell "hidden" from "unavailable" and neither can a curious viewer.
 */
const collectStats = async ({ profile, userId, viewerId, accessToken }) => {
  const showConnections = userId === viewerId || profile.privacy?.showConnectionCount !== false;

  const [posts, hotspots, connections] = await Promise.all([
    getPostCount(accessToken, userId),
    getHostedHotspotCount(accessToken, userId),
    showConnections
      ? Connection.countDocuments({
          status: 'accepted',
          $or: [{ userA: userId }, { userB: userId }],
        })
      : Promise.resolve(undefined),
  ]);

  return {
    userId,
    posts,
    hotspots,
    ...(showConnections ? { connections } : {}),
    connectionsHidden: !showConnections,
  };
};

/**
 * The whole of the profile screen's header in one call: the profile document
 * plus the stats bar under it as `stats`.
 *
 * The counts used to be their own `GET /users/me/stats`. Every client that drew
 * the header called both endpoints back to back and had nothing to show until
 * the pair returned, so the split bought a separate round trip and a second
 * loading state for no separate use.
 *
 * The stats fan-out cannot fail the response — an unreachable service leaves a
 * `null` count, exactly as it did on the old endpoint.
 */
export const getMyProfile = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id });
  if (!profile) throw new ApiError(404, 'Profile not found — create it with PUT /users/me');

  const stats = await collectStats({
    profile,
    userId: req.user.id,
    viewerId: req.user.id,
    accessToken: req.accessToken,
  });

  res.status(200).json({
    success: true,
    data: {
      ...toProfileJson(profile),
      stats,
      // Settings → Username: "Set 12 Mar 2026", and whether Save is allowed yet.
      usernameMeta: usernameMeta(profile),
    },
  });
});

/**
 * Somebody else's stats bar, still on its own route.
 *
 * The other-profile screen is not one screen — the counts sit above a tab strip
 * that loads separately — and this route is read by services that want the
 * numbers without the profile document, so it keeps its own address.
 *
 * **A private account answers with its counts.** Deliberately, and unlike
 * `GET /users/{userId}/connections`, which refuses with 403. The difference is
 * what the response is: three numbers say how much there is, and the endpoints
 * that would say *what* — the posts grid, the hotspot list, the connection list —
 * each apply their own privacy rules and hand a stranger nothing. A count is not
 * an enumeration, and "24 Posts" above a locked tab is the whole point of a
 * locked tab.
 *
 * Counts-only is therefore a contract, not an accident: nothing but `posts`,
 * `hotspots` and `connections` may be added to this response. Anything
 * identifying belongs on the profile endpoint, which restricts a private account
 * to the identity card.
 *
 * `connections` still honours the owner's `showConnectionCount` toggle — see
 * collectStats.
 */
export const getStats = asyncHandler(async (req, res) => {
  const userId = req.params.userId ?? req.user.id;

  const profile = await Profile.findOne({ userId }).select('privacy visibility status').lean();
  // Blocked (either way) or deleted reads exactly like "no such profile".
  if (!profile || profile.status === 'deleted' || (await isBlockedPair(req.user.id, userId))) {
    throw new ApiError(404, 'Profile not found');
  }

  res.status(200).json({
    success: true,
    data: await collectStats({
      profile,
      userId,
      viewerId: req.user.id,
      accessToken: req.accessToken,
    }),
  });
});

/**
 * "Share Profile".
 *
 * Uses the username when there is one, because that is the half of the link a
 * recipient recognises, and falls back to the account id when there is not — a
 * profile with no username still has to be shareable.
 *
 * Fixed — 8 Sep 2026: used to refuse on a **private** profile with 409. That
 * held while `GET /users/by-username/{username}` answered a private target
 * with the bare identity card; a share sheet handing out a link the recipient
 * would be refused at was worse than saying no here. It no longer refuses —
 * the restricted view now carries bio, job title and location too (see
 * `toRestrictedProfileJson`), so the link opens to real content either way,
 * `restricted: true` and all. Blocking generation stopped protecting anything
 * once opening it stopped being a dead end.
 */
export const getMyShareLink = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id }).select(
    'username displayName fullName avatarKey bio visibility'
  );
  if (!profile) throw new ApiError(404, 'Create a profile first');

  const handle = profile.username ?? req.user.id;
  const name = profile.displayName || profile.fullName || 'this profile';

  res.status(200).json({
    success: true,
    data: {
      url: `${env.storage.publicBaseUrl}/u/${handle}`,
      deepLink: `chum://user/${handle}`,
      title: name,
      text: `${name} on Chum`,
      avatarUrl: buildPublicUrl(profile.avatarKey),
      bio: profile.bio || '',
      // New alongside the 409 removal — a client showing this sheet for a
      // private account may want to say so ("only your name and photo show
      // to people who open this"), and had no way to know before.
      visibility: profile.visibility,
    },
  });
});

/**
 * GET /users/me/invite — "Invite Friends" (chat slice 8): the link and text a
 * person shares to bring friends to the app. Built like the share link above,
 * from the username (account id when there is none), so it needs no storage
 * and stays the same. Counting who signed up through it is not built.
 */
export const getMyInviteLink = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id }).select('username displayName fullName avatarKey');
  if (!profile) throw new ApiError(404, 'Create a profile first');

  const code = profile.username ?? req.user.id;
  const name = profile.displayName || profile.fullName || 'A friend';
  const url = `${env.storage.publicBaseUrl}/invite/${code}`;

  res.status(200).json({
    success: true,
    data: {
      code,
      url,
      deepLink: `chum://invite/${code}`,
      text: `${name} invited you to Chum. Join here: ${url}`,
      // What the QR on the screen encodes.
      qrPayload: url,
      avatarUrl: buildPublicUrl(profile.avatarKey),
    },
  });
});

/**
 * One Save for the whole Edit Profile screen.
 *
 * The wizard writes each step through its own PUT, which is right for a wizard.
 * This screen has a single Save button over Basic, Professional and Interests at
 * once, and three requests behind one button means a half-saved profile the
 * moment the second one fails — with no sensible way to tell the user which half
 * landed.
 *
 * Nested sections are merged field by field rather than replaced. A screen that
 * sends `professional: { jobTitle }` is editing a job title, not clearing a
 * company, and `$set` on the parent path would wipe every sibling. Arrays are
 * the deliberate exception: `skills` and `interests` arrive as the complete list
 * the editor is showing, and merging those would make removal impossible.
 *
 * Commented out — superseded by `saveEditProfileScreen` below, which does
 * everything this did plus the Privacy toggles from "edit profile 2.png"
 * (`PATCH /users/me/privacy` used to be a second request off the same Save
 * button). Left in place rather than deleted in case the merge needs undoing.
 */
// export const editMyProfile = asyncHandler(async (req, res) => {
//   const profile = await Profile.findOne({ userId: req.user.id });
//   if (!profile) throw new ApiError(404, 'Profile not found — create it with PUT /users/me');
//
//   const { professional, location, username, ...rest } = req.body;
//
//   if (username && username !== profile.username) {
//     const owner = await Profile.findOne({ username }).select('userId').lean();
//     // Checked here as well as by the availability endpoint. That one exists to
//     // colour the field while typing; this is the one that actually holds, because
//     // the handle can be taken in the seconds between the two.
//     if (owner && owner.userId !== req.user.id) {
//       throw new ApiError(409, 'That username has just been taken', { username: 'Already taken' });
//     }
//     profile.username = username;
//   }
//
//   Object.assign(profile, rest);
//
//   if (professional) {
//     for (const [key, value] of Object.entries(professional)) profile.professional[key] = value;
//   }
//
//   if (location) {
//     for (const [key, value] of Object.entries(location)) {
//       // lat/lng live under location.coordinates on the model; the pre-save hook
//       // turns them into the GeoJSON point. Accepted flat because that is how the
//       // form has them, and how every other endpoint here takes them.
//       if (key === 'lat' || key === 'lng') profile.location.coordinates[key] = value;
//       else profile.location[key] = value;
//     }
//   }
//
//   const identitySubmitted = Boolean(
//     await KycDocument.exists({
//       userId: req.user.id,
//       status: { $in: ['pending', 'in_review', 'verified'] },
//     })
//   );
//
//   profile.recomputeCompleteness(identitySubmitted);
//   await profile.save();
//
//   res.status(200).json({ success: true, data: toProfileJson(profile) });
// });

/**
 * One Save for the whole Edit Profile screen — "edit profile1.png" and
 * "edit profile 2.png" are one scrollable form with one button between them,
 * so it is one request: Basic, Professional (skills/portfolio), Interests
 * *and* the three Privacy toggles (Show location / Discoverable nearby / Show
 * connection count) shown at the bottom of the second screen.
 *
 * `visibility` and `shareStatus` are deliberately not here — neither appears
 * on this screen, and both stay on `PATCH /users/me/privacy` /
 * `updatePrivacy`, unchanged. This endpoint only absorbs the three toggles
 * this particular screen actually draws.
 *
 * Nested sections are merged field by field rather than replaced, same
 * reasoning as before: `professional: { jobTitle }` edits a job title, not a
 * company, and `$set` on the parent would wipe siblings. Arrays
 * (`skills`, `interests`) are the exception — sent as the complete list the
 * editor is showing, so merging them would make removal impossible.
 */
export const saveEditProfileScreen = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id });
  if (!profile) throw new ApiError(404, 'Profile not found — create it with PUT /users/me');

  const { professional, location, username, privacy, ...rest } = req.body;

  /**
   * Taken-check, 20-character rule and the 30-day cooldown, all in
   * `planUsernameChange` — the same call every username write path makes. Run
   * before anything else is assigned, so a refused username refuses the whole
   * Save rather than half-saving the form around it.
   */
  const usernameFields = await planUsernameChange(profile, username, req.user.id);
  if (usernameFields) Object.assign(profile, usernameFields);

  Object.assign(profile, rest);

  /**
   * Fixed — "Full Name" (edit profile1.png) is the only name field this
   * design has; there is no separate "Display Name" concept anywhere in it.
   * `displayName` still exists on the model and is what every read site
   * (public/restricted profile, Share Profile, connections, search) actually
   * shows — it was set once from `fullName` at onboarding
   * (`onboarding.controller.js`, `if (!profile.displayName) ...`) and never
   * touched again, so editing "Full Name" here used to save successfully and
   * change nothing anyone could see. Keeping both in step is simpler than
   * rewriting every `displayName || fullName` read site to read `fullName`
   * instead — this is the one place a client can change either.
   */
  if (rest.fullName) profile.displayName = rest.fullName;

  if (professional) {
    for (const [key, value] of Object.entries(professional)) profile.professional[key] = value;
  }

  if (location) {
    for (const [key, value] of Object.entries(location)) {
      // lat/lng live under location.coordinates on the model; the pre-save hook
      // turns them into the GeoJSON point. Accepted flat because that is how the
      // form has them, and how every other endpoint here takes them.
      if (key === 'lat' || key === 'lng') profile.location.coordinates[key] = value;
      else profile.location[key] = value;
    }
  }

  if (privacy) {
    if (privacy.showLocation !== undefined) profile.privacy.showLocation = privacy.showLocation;
    if (privacy.showConnectionCount !== undefined) {
      profile.privacy.showConnectionCount = privacy.showConnectionCount;
    }

    /**
     * Same safeguard as `updatePrivacy`: turning off "Discoverable nearby"
     * clears the stored coordinates, not just the flag. The flag alone covers
     * every query written today, but leaves an exact point sitting in the
     * database for the first future query that forgets to check it — someone
     * who said they do not want to be found by location has said something
     * about the data, not only about the search.
     */
    if (privacy.discoverableNearby !== undefined) {
      profile.privacy.discoverableNearby = privacy.discoverableNearby;
      if (!privacy.discoverableNearby) {
        profile.location.coordinates = { lat: null, lng: null };
        profile.location.point = undefined;
      }
    }
  }

  /**
   * Completeness is recomputed against the KYC collection, not against
   * `completedSteps`.
   *
   * The wizard's own save path does exactly this, and using the cheaper
   * step-flag here instead would make the score drift the moment somebody
   * skipped step 4 and uploaded a document afterwards — one screen would say 85%
   * and the other 100%.
   */
  const identitySubmitted = Boolean(
    await KycDocument.exists({
      userId: req.user.id,
      status: { $in: ['pending', 'in_review', 'verified'] },
    })
  );

  profile.recomputeCompleteness(identitySubmitted);
  await profile.save();

  res.status(200).json({ success: true, data: toProfileJson(profile) });
});

/**
 * The two legacy whole-document writes. Both can carry `username`, so both go
 * through `planUsernameChange` like every other path — otherwise `PATCH
 * /users/me { username }` would be the quiet way round the 30-day rule.
 */
export const upsertMyProfile = asyncHandler(async (req, res) => {
  const existing = await Profile.findOne({ userId: req.user.id });

  const { username, ...rest } = req.body;
  const usernameFields = await planUsernameChange(existing, username, req.user.id);

  const profile = await Profile.findOneAndUpdate(
    { userId: req.user.id },
    { $set: { ...rest, ...(usernameFields ?? {}), userId: req.user.id } },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
  );

  res.status(existing ? 200 : 201).json({ success: true, data: toProfileJson(profile) });
});

export const patchMyProfile = asyncHandler(async (req, res) => {
  const existing = await Profile.findOne({ userId: req.user.id });
  if (!existing) throw new ApiError(404, 'Profile not found — create it with PUT /users/me');

  const { username, ...rest } = req.body;
  const usernameFields = await planUsernameChange(existing, username, req.user.id);
  const update = { ...rest, ...(usernameFields ?? {}) };

  // `{ username: <same as now> }` alone is a valid request that changes nothing.
  const profile = Object.keys(update).length
    ? await Profile.findOneAndUpdate({ userId: req.user.id }, { $set: update }, { new: true, runValidators: true })
    : existing;

  res.status(200).json({ success: true, data: toProfileJson(profile) });
});

/**
 * **Deprecated** — kept working, but the Delete account screen uses
 * `POST /users/me/account-deletion` (controllers/accountDeletion.controller.js).
 *
 * This only erases the profile row in this service. It does not check the
 * hosting/balance blockers, does not tell hotspot-, feed-, notification- or
 * auth-service, and leaves cards, connections and KYC scans behind. Left in
 * place because removing a route an older client might still call is a breaking
 * change, and it is no more destructive than it always was.
 */
export const deleteMyProfile = asyncHandler(async (req, res) => {
  const result = await Profile.deleteOne({ userId: req.user.id });
  if (result.deletedCount === 0) throw new ApiError(404, 'Profile not found');

  res.status(204).send();
});

/**
 * Public profile cards for a list of account ids.
 *
 * Exists so other services (hotspot-service, for the host card and the
 * participant avatar stack) can render names and avatars without reaching into
 * this service's database. Returns only publicly safe fields, and silently omits
 * ids that have no profile rather than erroring — a missing profile is normal
 * for someone who skipped the wizard.
 */
export const getProfilesBulk = asyncHandler(async (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  if (!ids.length) throw new ApiError(400, 'Provide ids as a comma-separated list');
  if (ids.length > 100) throw new ApiError(400, 'At most 100 ids per request');

  const [profiles, blocked] = await Promise.all([
    Profile.find({ userId: { $in: ids } }).select(
      'userId fullName displayName username avatarKey bio visibility professional presence status'
    ),
    blockedIdsFor(req.user.id),
  ]);

  // `visibility` and `identityVerified` are here because other services render
  // author cards: feed-service needs the ✓ badge and needs to know a private
  // account when it sees one, and it cannot read this database to find out.
  const [verified, states] = await Promise.all([
    loadVerifiedUserIds(profiles.map((profile) => profile.userId)),
    // Callers forward the viewer's own token, so `req.user` is the person looking
    // at the card: the green dot is for their accepted connections and themselves.
    loadConnectionStates(req.user.id, profiles.map((profile) => profile.userId)),
  ]);
  const seesPresence = (userId) => userId === req.user.id || states.get(String(userId)) === 'connected';

  /**
   * Deleted and blocked accounts come back as **placeholders**, not omitted.
   *
   * Omitting them looked simpler and would have broken things elsewhere. A
   * deleted host's past hotspot, a review, a payment row or a refund in
   * hotspot-service still carries that userId and has to print a name; every
   * caller already treats a missing id as "no profile" and renders a blank,
   * which on a payments screen reads as a bug. So the row is present, with
   * `hidden: true` and nothing identifying in it:
   *
   *   deleted   displayName "Deleted user", `deleted: true`
   *   blocked   displayName "Chum user" — deliberately neutral, so neither
   *             side can tell from this response which of them blocked whom
   *
   * Placeholders never carry a username, photo, bio, job title or presence.
   * Callers that want blocked people *gone* (a feed, a member list) filter on
   * `hidden`, or ask `GET /internal/users/{userId}/blocked-ids` up front.
   */
  const placeholder = (profile, deleted) => ({
    userId: profile.userId,
    displayName: deleted ? DELETED_DISPLAY_NAME : 'Chum user',
    username: null,
    avatarUrl: null,
    bio: '',
    visibility: 'private',
    identityVerified: false,
    jobTitle: null,
    isOnline: false,
    hidden: true,
    ...(deleted ? { deleted: true } : {}),
  });

  res.status(200).json({
    success: true,
    data: profiles.map((profile) => {
      if (profile.status === 'deleted') return placeholder(profile, true);
      if (blocked.has(profile.userId)) return placeholder(profile, false);
      return {
        userId: profile.userId,
        displayName: profile.displayName || profile.fullName || null,
        username: profile.username || null,
        avatarUrl: buildPublicUrl(profile.avatarKey),
        bio: profile.bio || '',
        visibility: profile.visibility ?? 'private',
        identityVerified: verified.has(profile.userId),
        // The subtitle on hotspot-service's invite picker rows and host cards.
        // Deliberately narrower than the local profile card: no city, because that
        // is governed by a privacy toggle this response has no room to explain, and
        // no other service needs it.
        jobTitle: profile.professional?.jobTitle ?? null,
        isOnline: seesPresence(profile.userId) ? presenceOf(profile) : false,
        hidden: false,
      };
    }),
  });
});

/**
 * People search — the header magnifier's other half, and the "Tag people" picker
 * on the create-post screen.
 *
 * Private accounts are findable by name. That is deliberate and matches how
 * private accounts work elsewhere: you have to be able to find someone to ask to
 * connect with them. What stays hidden is their content, not their existence —
 * the card carries `visibility` so the client can label it, and their posts are
 * filtered by feed-service.
 */
export const searchUsers = asyncHandler(async (req, res) => {
  const query = String(req.query.q ?? '').trim();
  if (query.length < 2) throw new ApiError(400, 'Search needs at least 2 characters');

  const q = readTopSlice(req.query);
  const limit = q.limit;

  // Same filter and projection as the people half of GET /search — see
  // utils/personCards.js — so the two can never disagree.
  // Blocked people, either direction, are excluded in the query itself.
  const blocked = [...(await blockedIdsFor(req.user.id))];
  const profiles = await Profile.find(peopleSearchFilter(req.user.id, query, blocked))
    .select(PERSON_PROJECTION)
    .limit(limit);

  res.status(200).json({
    success: true,
    data: await toPersonCards(req.user.id, profiles),
    meta: pageMeta(q),
  });
});

/**
 * The privacy toggle.
 *
 * Flipping to private also asks feed-service to downgrade this author's existing
 * public posts to connections. Without that, "my profile is private" would be
 * false for everything posted beforehand.
 *
 * Flipping back to public does **not** re-publish them. Narrowing access
 * automatically is safe; widening it on a settings toggle is not — posts written
 * for connections were written for connections.
 */
export const updatePrivacy = asyncHandler(async (req, res) => {
  const { visibility, showLocation, discoverableNearby, showConnectionCount, shareStatus } = req.body;

  const profile = await Profile.findOne({ userId: req.user.id });
  if (!profile) throw new ApiError(404, 'Create a profile first');

  const previous = profile.visibility;

  /**
   * Settings → Privacy & safety → MESSAGES. Plain writes, no fan-out: chat
   * reads them live through `GET /internal/users/{userId}/privacy`, so there is
   * no copy to drift.
   */
  for (const key of ['messagesFrom', 'readReceipts']) {
    if (req.body[key] !== undefined) profile.privacy[key] = req.body[key];
  }

  /**
   * The three toggles are written the same way as `visibility` but propagate
   * nothing.
   *
   * Only `visibility` has a copy living in another service — feed-service stamps
   * it on every post so Explore can filter without reaching into this database.
   * The others are read from here on every request that needs them, which is why
   * they need no fan-out and cannot drift.
   */
  if (showLocation !== undefined) profile.privacy.showLocation = showLocation;
  if (showConnectionCount !== undefined) profile.privacy.showConnectionCount = showConnectionCount;
  if (shareStatus !== undefined) profile.presence.shareStatus = shareStatus;

  /**
   * Turning off "Discoverable nearby" clears the stored coordinates as well as
   * the flag.
   *
   * The flag alone would be enough for every query written today, and would leave
   * a precise location sitting in the database for the first future query that
   * forgot to check it. Somebody who has said they do not want to be findable by
   * location has said something about the data, not only about the search.
   */
  if (discoverableNearby !== undefined) {
    profile.privacy.discoverableNearby = discoverableNearby;
    if (!discoverableNearby) {
      profile.location.coordinates = { lat: null, lng: null };
      profile.location.point = undefined;
    }
  }

  if (visibility !== undefined) profile.visibility = visibility;
  await profile.save();
  if (req.body.messagesFrom !== undefined || req.body.readReceipts !== undefined) notifyChatUserChanged(req.user.id);

  const propagation =
    visibility === undefined || previous === visibility
      ? { ok: true, data: { unchanged: true } }
      : await notifyVisibilityChange(req.user.id, visibility);

  const p = profile.privacy ?? {};
  res.status(200).json({
    success: true,
    data: {
      visibility: profile.visibility,
      previous,
      privacy: profile.privacy,
      shareStatus: profile.presence.shareStatus,
      // The same flat keys GET /users/me/privacy answers with, so the Privacy &
      // safety screen can re-read every toggle from this reply (app ≤ 25 Oct
      // 2026 reads them here, not under `privacy`).
      showLocation: p.showLocation !== false,
      discoverableNearby: p.discoverableNearby !== false,
      showConnectionCount: p.showConnectionCount !== false,
      messagesFrom: p.messagesFrom ?? 'everyone',
      readReceipts: p.readReceipts !== false,
      posts: propagation.ok ? (propagation.data ?? null) : null,
      // Surfaced rather than hidden: if the downgrade could not be applied the
      // caller should know their old public posts may still be public.
      propagated: propagation.ok,
    },
  });
});

/**
 * Everything on Settings → Privacy & safety in one read.
 *
 * The design's two switches map onto settings that already existed:
 *
 *   "Public profile"           visibility === 'public'  (`publicProfile`)
 *   "Show me on the map"       privacy.discoverableNearby
 *
 * and the two SAFETY rows carry counts: "Blocked users 4" is counted here,
 * "Hidden hotspots 2" belongs to hotspot-service (`hiddenCount` on its internal
 * account summary). That one fails **soft** — `hiddenHotspotsCount: null`, draw
 * a dash — because a settings screen that will not open while hotspot-service
 * restarts is worse than a missing number.
 *
 * Returns defaults for a profile row written before the new settings existed,
 * which is what Mongoose's schema defaults already give a loaded document.
 */
export const getMyPrivacy = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id }).select('visibility privacy presence');
  if (!profile) throw new ApiError(404, 'Create a profile first');

  const [blockedCount, summary] = await Promise.all([
    Block.countDocuments({ blockerId: req.user.id }),
    getAccountSummary(req.user.id),
  ]);

  const hidden = summary.ok ? Number(summary.data?.hiddenCount) : NaN;
  const p = profile.privacy ?? {};

  res.status(200).json({
    success: true,
    data: {
      visibility: profile.visibility,
      publicProfile: profile.visibility === 'public',
      showLocation: p.showLocation !== false,
      discoverableNearby: p.discoverableNearby !== false,
      showConnectionCount: p.showConnectionCount !== false,
      shareStatus: profile.presence?.shareStatus !== false,
      messagesFrom: p.messagesFrom ?? 'everyone',
      readReceipts: p.readReceipts !== false,
      blockedCount,
      hiddenHotspotsCount: Number.isFinite(hidden) ? hidden : null,
    },
  });
});

/**
 * The green dot, kept alive.
 *
 * The client calls this while the app is in the foreground. A write per heartbeat
 * with no read, so it is deliberately the cheapest thing in this service: no
 * document loaded, no validators run, nothing returned but the window.
 *
 * `upsert: false` — a heartbeat must never bring a profile into existence. Someone
 * who has not finished onboarding has no profile yet, and creating an empty one
 * from a background ping would put a nameless row into search results.
 */
export const heartbeat = asyncHandler(async (req, res) => {
  const now = new Date();

  await Profile.updateOne({ userId: req.user.id }, { $set: { 'presence.lastSeenAt': now } });

  res.status(200).json({
    success: true,
    data: {
      lastSeenAt: now,
      // Told to the client so the ping interval is set by the server rather than
      // guessed, and can be changed without shipping an app update.
      onlineWindowMs: ONLINE_WINDOW_MS,
    },
  });
});

/**
 * "Deactivate account" — the red link at the foot of Edit Profile.
 *
 * Hides the profile; keeps everything. The account, its posts, its hotspot
 * history and its connections all survive, and signing back in restores them.
 *
 * Visibility is forced to private and propagated, because deactivating has to
 * take existing public posts out of Explore — a "deactivated" profile whose posts
 * kept circulating would be deactivated in name only. The previous visibility is
 * remembered on the response so a client can offer to restore it; it is not
 * restored automatically on reactivation, for the same reason flipping back to
 * public does not re-publish old posts. Widening access is a choice, not a
 * side effect.
 */
export const deactivateAccount = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id });
  if (!profile) throw new ApiError(404, 'Profile not found');
  if (profile.status === 'deactivated') throw new ApiError(409, 'This account is already deactivated');

  const previousVisibility = profile.visibility;

  profile.status = 'deactivated';
  profile.deactivatedAt = new Date();
  profile.visibility = 'private';
  profile.privacy.discoverableNearby = false;
  profile.presence.lastSeenAt = null;
  await profile.save();

  const propagation = await notifyVisibilityChange(req.user.id, 'private');

  res.status(200).json({
    success: true,
    message: 'Account deactivated. Signing back in reactivates it.',
    data: {
      status: profile.status,
      deactivatedAt: profile.deactivatedAt,
      previousVisibility,
      propagated: propagation.ok,
      // Said plainly, because the button next to this one does delete.
      dataDeleted: false,
    },
  });
});

export const reactivateAccount = asyncHandler(async (req, res) => {
  const profile = await Profile.findOne({ userId: req.user.id });
  if (!profile) throw new ApiError(404, 'Profile not found');
  if (profile.status === 'active') throw new ApiError(409, 'This account is already active');

  profile.status = 'active';
  profile.deactivatedAt = null;
  await profile.save();

  res.status(200).json({
    success: true,
    message: 'Welcome back',
    // Left private on purpose. See deactivateAccount: reopening the profile is
    // the account holder's call, not something reactivation should decide.
    data: { status: profile.status, visibility: profile.visibility },
  });
});

/**
 * The "Auto-detected" chip beside Location on Edit Profile.
 *
 * Answers with the city only — never the street address the provider returned.
 * The profile stores a city, and passing the full result through would put a
 * precise home address one careless assignment away from a public field.
 *
 * Nothing is written. This tells the client what the coordinates look like; the
 * client shows it, and the save goes through the ordinary edit endpoint. A lookup
 * that also wrote would mean opening the screen with location permission granted
 * silently changed the profile.
 */
export const reverseGeocodeLocation = asyncHandler(async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);

  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new ApiError(400, 'lat must be between -90 and 90');
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw new ApiError(400, 'lng must be between -180 and 180');

  const result = await reverseGeocode(lat, lng);

  if (!result.configured) {
    throw new ApiError(
      503,
      'Location lookup is not configured on this deployment — type the city instead',
      { reason: 'geocoding_disabled' }
    );
  }

  res.status(200).json({
    success: true,
    data: {
      city: result.city,
      country: result.country,
      countryName: result.countryName,
      // What the chip prints. Assembled here so every client formats it the same
      // way, and so a missing city degrades to the country rather than to ", IN".
      label: [result.city, result.countryName].filter(Boolean).join(', ') || null,
      source: 'auto',
    },
  });
});

/**
 * Somebody else's profile — the header of screen 73.
 *
 * Three payloads, chosen by who is asking:
 *
 *   yourself                          the owner view, same as GET /users/me
 *   a public account                  the public view — city only if they allow it
 *   a private account, not connected   the identity card, and `restricted: true`
 *
 * It used to answer with `toProfileJson` — the **owner** view — to every caller.
 * That put `location.coordinates` and `location.point`, the exact spot a profile
 * was pinned at, in a response any signed-in stranger could read, for private
 * accounts included. The rule this service works to is written on
 * `toPublicProfileJson`: others see your city, never your exact spot.
 *
 * The projection has to carry every field the view builders read. Trimming it to
 * the fields one screen happens to show is how `jobTitle` and the presence dot
 * silently came back null on the search endpoint — and how this endpoint came to
 * select `avatarUrl`, which is not a field (the column is `avatarKey`), and never
 * to select `fullName` at all, so the screen got no name and no photo.
 */
/**
 * The three-payload view shared by `GET /users/{userId}` and
 * `GET /users/by-username/{username}` — same rules, only how the target account
 * was located differs. See the route doc for what each of the three looks like.
 */
const buildProfileView = async (req, targetId) => {
  if (targetId === req.user.id) {
    const own = await Profile.findOne({ userId: targetId });
    if (!own) throw new ApiError(404, 'Profile not found');
    return toProfileJson(own);
  }

  const profile = await Profile.findOne({ userId: targetId }).select(
    'userId fullName displayName username avatarKey bio visibility professional privacy presence location.city location.country createdAt status'
  );

  /**
   * Blocked — in either direction — or deleted: **404, word for word the same
   * as a missing profile.** A 403 "you are blocked" would tell the blocked
   * person exactly what happened, which is the one thing a block must not do;
   * and the person who did the blocking has no reason to open the profile they
   * just blocked (they unblock from Settings → Blocked users).
   */
  if (!profile || profile.status === 'deleted' || (await isBlockedPair(req.user.id, targetId))) {
    throw new ApiError(404, 'Profile not found');
  }

  const [verified, link] = await Promise.all([
    loadVerifiedUserIds([targetId]),
    Connection.findOne(pairKey(req.user.id, targetId)).select('status requestedBy acceptedAt').lean(),
  ]);

  const connected = link?.status === 'accepted';
  // The profile header's Connect / Requested / Accept button. Same states as
  // GET /users/{userId}/connect, so the app needs no second call.
  let connectionState = 'none';
  if (connected) connectionState = 'connected';
  else if (link?.status === 'pending') {
    connectionState = link.requestedBy === req.user.id ? 'requested' : 'awaiting_your_approval';
  }
  const restricted = profile.visibility === 'private' && !connected;

  return {
    ...(restricted ? toRestrictedProfileJson(profile) : toPublicProfileJson(profile, { showPresence: connected })),
    identityVerified: verified.has(targetId),
    // The profile's Message button: their "Who can message me" (chat-service
    // enforces the same rule). A non-connection's message lands in Requests.
    canMessage: ((from) => from === 'everyone' || (from === 'connections' && connected))(profile.privacy?.messagesFrom ?? 'everyone'),
    messagesFrom: profile.privacy?.messagesFrom ?? 'everyone',
    connectedAt: connected ? link.acceptedAt ?? null : null,
    connectionState,
    // Accept / Decline need the request row: POST /users/me/connections/requests/{id}/accept|decline.
    connectionRequestId: connectionState === 'awaiting_your_approval' ? String(link._id) : null,
    // "Joined Oct 2025". Shown on both views — the month somebody signed up is
    // not what a private profile is private about.
    createdAt: profile.createdAt,
  };
};

export const getProfileByUserId = asyncHandler(async (req, res) => {
  const data = await buildProfileView(req, req.params.userId);
  res.status(200).json({ success: true, data });
});

/**
 * The receiving end of a Share Profile link/QR — screen 89.
 *
 * That screen hands out `chum.app/u/{handle}`, where `handle` is the username
 * when one is set. Nothing resolved that back to an account: `GET
 * /users/{userId}` takes an auth-service id, not a username, so opening the
 * link had nowhere to go. Same three-payload view as the id route — a scanned
 * QR is a stranger until proven otherwise, so it gets the same public or
 * restricted card, never the owner view for anyone but the owner.
 *
 * Looked up on the lowercased value: `username` is stored lowercase (see the
 * model), so a link copied with different casing still resolves.
 */
export const getProfileByUsername = asyncHandler(async (req, res) => {
  const username = String(req.params.username || '').trim().toLowerCase();
  if (!username) throw new ApiError(400, 'Username required');

  const owner = await Profile.findOne({ username }).select('userId');
  // Same message as buildProfileView's blocked/deleted 404, so the two cannot be
  // told apart by wording (it used to read "No profile with that username").
  if (!owner) throw new ApiError(404, 'Profile not found');

  const data = await buildProfileView(req, owner.userId);
  res.status(200).json({ success: true, data });
});

export const listProfiles = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const { page, limit } = q;
  const search = (req.query.search || '').trim();

  const filter = search ? { displayName: { $regex: search, $options: 'i' } } : {};

  const [items, total] = await Promise.all([
    Profile.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Profile.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: items.map((item) => item.toJSON()),
    meta: pageMeta(q, total),
  });
});
