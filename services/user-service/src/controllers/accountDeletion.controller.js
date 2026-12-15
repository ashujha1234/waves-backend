import { env } from '../config/env.js';
import { Block } from '../models/block.model.js';
import { Card } from '../models/card.model.js';
import { Connection } from '../models/connection.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { DELETED_DISPLAY_NAME, Profile } from '../models/profile.model.js';
import { SearchHistory } from '../models/searchHistory.model.js';
import { SupportTicket } from '../models/support.model.js';
import { WorkEmail, WorkEmailCode } from '../models/workEmail.model.js';
import { BusinessVerification } from '../models/businessVerification.model.js';
import { TeamMember } from '../models/teamMember.model.js';
import { SavedCard } from '../models/savedCard.model.js';
import { CardScan } from '../models/cardScan.model.js';
import { CardStatDay } from '../models/cardStatDay.model.js';
import { InterestSuggestion } from '../models/interestSuggestion.model.js';
import { notifyAuthAccountDeleted } from '../services/auth.client.js';
import { removeAuthorPosts } from '../services/feedService.client.js';
import { getAccountSummary, notifyHotspotAccountDeleted } from '../services/hotspotAccount.client.js';
import { deleteUserNotifications } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { deleteObject } from '../utils/storage.js';

/**
 * Delete account — Settings → Delete account (ruling, 1 Oct 2026).
 *
 * Permanent ("cannot be restored"). **Blocked** while the user
 *   (a) hosts a live/upcoming, non-cancelled hotspot that somebody has joined —
 *       "Cancel your hotspots first … we can't delete your account while their
 *       money is still held", or
 *   (b) has an unwithdrawn balance above zero — "Withdraw your balance before
 *       deleting".
 * Both facts belong to hotspot-service, which is asked through its internal
 * account summary. If it cannot be asked, the answer is **503, never delete**:
 * the blockers are a safety check, and a safety check that passes when it
 * cannot run is not one.
 *
 * Financial, payment, refund, payout and review records are kept in the other
 * services and render as "Deleted user" through `/users/bulk`.
 *
 * The cleanup is five services in a fixed order, each step idempotent:
 *
 *   1 hotspot        hotspot-service account-deleted: cancel pending requests
 *                    and waitlist rows, release seats (normal leave refund),
 *                    auto-cancel hosted hotspots nobody joined, anonymise
 *                    reviews. First, because it re-checks the blockers itself
 *                    and refuses with 409 — the last word on "may this go
 *                    ahead" belongs to the service that holds the money.
 *   2 feed           feed-service: soft-remove posts, hard-delete stories.
 *   3 notifications  notification-service: delete the inbox.
 *   4 local          this service: cards, connections and requests, blocks,
 *                    search history, KYC documents (and every file), then the
 *                    profile is scrubbed and its username freed.
 *   5 auth           auth-service account-deleted: revoke sessions, free the
 *                    email, clear the password. **Last**, because once it has
 *                    run the user can no longer sign in to retry a step that
 *                    failed before it.
 *
 * Each successful step is stamped on `profile.deletion.steps`; a failure stops
 * the sequence there and is recorded, and the next POST resumes from the first
 * unstamped step. Nothing is ever repeated that already succeeded.
 */

const STEP_ORDER = ['hotspot', 'feed', 'notifications', 'local', 'auth'];

/** The hotspot summary, normalised to what both screens draw. */
const readSummary = (data) => {
  const blocking = Array.isArray(data?.hosting?.blocking) ? data.hosting.blocking : [];
  const currency = data?.balance?.currency ?? 'INR';
  const unwithdrawn = Number(data?.balance?.unwithdrawn ?? 0) || 0;

  const hostedHotspots = blocking.map((row) => ({
    id: row.id ?? null,
    title: row.title ?? null,
    startsAt: row.startsAt ?? null,
    joinedCount: Number(row.joinedCount ?? 0) || 0,
    heldAmount: Number(row.heldAmount ?? 0) || 0,
    currency: row.currency ?? currency,
    coverUrl: row.coverUrl ?? null,
  }));

  const blockers = {
    hostedHotspots,
    // "You're hosting 2 live hotspots with 18 people joined".
    hostedJoinedTotal: hostedHotspots.reduce((sum, row) => sum + row.joinedCount, 0),
    unwithdrawnBalance: unwithdrawn > 0 ? { amount: unwithdrawn, currency } : null,
  };

  const reasons = [
    ...(hostedHotspots.length ? ['hosted_hotspots'] : []),
    ...(blockers.unwithdrawnBalance ? ['unwithdrawn_balance'] : []),
  ];

  return {
    blockers,
    reasons,
    joined: {
      total: Number(data?.joined?.total ?? 0) || 0,
      upcoming: Number(data?.joined?.upcoming ?? 0) || 0,
    },
    hostedTotal: Number(data?.hosting?.total ?? 0) || 0,
    balance: { amount: unwithdrawn, currency },
  };
};

/** Fail closed: no answer from hotspot-service means no deletion. */
const loadSummaryOrFail = async (userId) => {
  const result = await getAccountSummary(userId);
  if (!result.ok) {
    throw new ApiError(
      503,
      "We couldn't check your hotspots and balance right now, so nothing was deleted. Try again in a minute.",
      { code: 'DELETION_CHECK_UNAVAILABLE', service: 'hotspot-service', upstreamStatus: result.status }
    );
  }
  return readSummary(result.data);
};

const blockedError = (summary) =>
  new ApiError(409, 'Cancel your hosted hotspots and withdraw your balance before deleting your account', {
    code: 'ACCOUNT_DELETION_BLOCKED',
    reasons: summary.reasons,
    blockers: summary.blockers,
  });

const deletionView = (profile) => {
  const d = profile?.deletion;
  if (!d?.status) return null;
  return {
    status: d.status,
    requestedAt: d.requestedAt,
    completedAt: d.completedAt,
    attempts: d.attempts,
    lastFailedStep: d.lastFailedStep,
    lastError: d.lastError,
    steps: Object.fromEntries(STEP_ORDER.map((key) => [key, d.steps?.[key] ?? null])),
  };
};

/**
 * GET — the Delete account screen before the button is pressed.
 *
 * `willLose` is the YOU WILL LOSE box; `blockers` is the "Cancel your hotspots
 * first" sheet. `groups` is null: there is no groups feature to count yet, and
 * 0 would claim there is.
 */
export const getAccountDeletionPreview = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const profile = await Profile.findOne({ userId });

  if (profile?.deletion?.status === 'completed') {
    return res.status(200).json({
      success: true,
      data: { canDelete: false, alreadyDeleted: true, reasons: [], deletion: deletionView(profile) },
    });
  }

  const [summary, cards, connections] = await Promise.all([
    loadSummaryOrFail(userId),
    Card.countDocuments({ userId }),
    Connection.countDocuments({ status: 'accepted', $or: [{ userA: userId }, { userB: userId }] }),
  ]);

  res.status(200).json({
    success: true,
    data: {
      canDelete: summary.reasons.length === 0,
      reasons: summary.reasons,
      blockers: summary.blockers,
      willLose: {
        cards,
        joinedHotspots: summary.joined.total,
        joinedUpcoming: summary.joined.upcoming,
        hostedHotspots: summary.hostedTotal,
        connections,
        groups: null,
        unwithdrawnBalance: summary.balance,
      },
      confirmPhrase: 'DELETE',
      // Non-null when an earlier attempt stopped part-way; POST resumes it.
      deletion: deletionView(profile),
    },
  });
});

/** Step 4 — everything this service holds about the person. */
const cleanUpLocally = async (profile) => {
  const { userId } = profile;

  const cards = await Card.find({ userId }).select('photoKey').lean();
  for (const card of cards) {
    // eslint-disable-next-line no-await-in-loop -- a handful of files at most
    if (card.photoKey) await deleteObject({ key: card.photoKey });
  }

  const kyc = await KycDocument.find({ userId }).select('fileKey').lean();
  for (const doc of kyc) {
    // eslint-disable-next-line no-await-in-loop
    if (doc.fileKey) await deleteObject({ visibility: 'private', key: doc.fileKey });
  }

  const pair = { $or: [{ userA: userId }, { userB: userId }] };
  const [cardsRemoved, connectionsRemoved, blocksRemoved, searchesRemoved, kycRemoved, ticketsScrubbed] =
    await Promise.all([
      Card.deleteMany({ userId }),
      Connection.deleteMany(pair),
      Block.deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] }),
      SearchHistory.deleteMany({ userId }),
      KycDocument.deleteMany({ userId }),
      /**
       * Support tickets are kept — they can be evidence in a payment dispute —
       * but the reply-to address on them is the person's email, so it goes.
       */
      SupportTicket.updateMany(
        { userId, replyTo: { $ne: null } },
        { $set: { replyTo: null, replyToSource: 'scrubbed' } }
      ),
      // BE-5: the work addresses this account held are free for whoever proves them next.
      WorkEmail.deleteMany({ userId }),
      WorkEmailCode.deleteMany({ userId }),
      BusinessVerification.deleteMany({ userId }),
      // BE-7: their own team ends (cards are deleted above); teams they were on lose them.
      TeamMember.updateMany(
        { ownerId: userId, status: { $in: ['invited', 'joined'] } },
        { $set: { status: 'closed', endedAt: new Date() } }
      ),
      TeamMember.updateMany(
        { memberUserId: userId, status: { $in: ['invited', 'joined'] } },
        { $set: { status: 'left', endedAt: new Date() } }
      ),
      // BE-8: the cards they kept go; copies others kept of theirs keep only
      // the note and where they met (the card shows as unavailable anyway).
      SavedCard.deleteMany({ userId }),
      // BE-10: who opened whose card.
      CardScan.deleteMany({ $or: [{ viewerId: userId }, { ownerId: userId }] }),
      CardStatDay.deleteMany({ ownerId: userId }),
      // BE-12: their name comes off suggestions; the count of asks stays.
      InterestSuggestion.updateMany({ requestedBy: userId }, { $pull: { requestedBy: userId } }),
      SavedCard.updateMany(
        { ownerId: userId },
        {
          $set: {
            'snapshot.name': DELETED_DISPLAY_NAME,
            'snapshot.role': null,
            'snapshot.city': null,
            'snapshot.photoUrl': null,
            'snapshot.fields': [],
            'snapshot.badge': null,
          },
        }
      ),
    ]);

  if (profile.avatarKey) await deleteObject({ key: profile.avatarKey });

  // The profile row stays (see the model) with nothing personal left on it.
  profile.status = 'deleted';
  profile.deletedAt = profile.deletedAt ?? new Date();
  profile.displayName = DELETED_DISPLAY_NAME;
  profile.fullName = undefined;
  // Freed for anyone to take; the sparse unique index ignores an absent value.
  profile.username = undefined;
  profile.usernameSetAt = null;
  profile.usernameChangedAt = null;
  profile.avatarKey = null;
  profile.bio = '';
  profile.dateOfBirth = null;
  profile.gender = null;
  profile.location = {
    address: null,
    city: null,
    country: null,
    coordinates: { lat: null, lng: null },
    source: null,
  };
  profile.professional = {
    jobTitle: null,
    company: null,
    industries: [],
    experienceBand: null,
    skills: [],
    portfolioUrl: null,
  };
  profile.interests = [];
  profile.visibility = 'private';
  profile.privacy.discoverableNearby = false;
  profile.presence.lastSeenAt = null;
  profile.presence.shareStatus = false;

  return {
    cardsRemoved: cardsRemoved.deletedCount,
    connectionsRemoved: connectionsRemoved.deletedCount,
    blocksRemoved: blocksRemoved.deletedCount,
    searchesRemoved: searchesRemoved.deletedCount,
    kycDocumentsRemoved: kycRemoved.deletedCount,
    supportTicketsScrubbed: ticketsScrubbed.modifiedCount,
  };
};

const runStep = async (key, profile) => {
  const { userId } = profile;
  switch (key) {
    case 'hotspot':
      return notifyHotspotAccountDeleted(userId);
    case 'feed':
      return removeAuthorPosts(userId);
    case 'notifications':
      return deleteUserNotifications(userId);
    case 'local':
      return { ok: true, data: await cleanUpLocally(profile) };
    case 'auth':
      return notifyAuthAccountDeleted(userId);
    default:
      throw new Error(`Unknown deletion step ${key}`);
  }
};

const SERVICE_NAMES = {
  hotspot: 'hotspot-service',
  feed: 'feed-service',
  notifications: 'notification-service',
  auth: 'auth-service',
};

/**
 * POST — "Delete my account".
 *
 * 200 `{ deleted: true }` once every step has run. A step that fails answers
 * **502 ACCOUNT_DELETION_INCOMPLETE** with the step log: some of the account
 * is already gone, nothing will be redone, and the same POST picks up where
 * this one stopped. A deletion that already finished answers 200 again.
 */
export const deleteMyAccount = asyncHandler(async (req, res) => {
  const userId = req.user.id;

  let profile = await Profile.findOne({ userId });
  // No profile row (the wizard was never opened) still has an auth account to
  // delete, and the step log needs somewhere to live.
  if (!profile) profile = await Profile.create({ userId });

  if (profile.deletion?.status === 'completed') {
    return res.status(200).json({
      success: true,
      message: 'This account has already been deleted',
      data: { deleted: true, alreadyDeleted: true, deletion: deletionView(profile) },
    });
  }

  /**
   * One attempt at a time. Two taps on the button would otherwise run the
   * sequence twice in parallel — harmless for idempotent steps, but it doubles
   * the load on four services and makes the step log race itself. A lock older
   * than `lockSeconds` is treated as abandoned (a crashed attempt).
   */
  const staleBefore = new Date(Date.now() - env.accountDeletion.lockSeconds * 1000);
  const locked = await Profile.findOneAndUpdate(
    {
      userId,
      $or: [{ 'deletion.runningSince': null }, { 'deletion.runningSince': { $lt: staleBefore } }],
    },
    { $set: { 'deletion.runningSince': new Date() } },
    { new: true }
  );
  if (!locked) {
    throw new ApiError(409, 'Your account is already being deleted — give it a moment', {
      code: 'ACCOUNT_DELETION_IN_PROGRESS',
    });
  }
  profile = locked;

  try {
    // Until hotspot-service has run its own cleanup, the blockers are re-checked
    // here; after that it is the service that already said yes.
    if (!profile.deletion.steps?.hotspot) {
      const summary = await loadSummaryOrFail(userId);
      if (summary.reasons.length) throw blockedError(summary);
    }

    if (!profile.deletion.status) {
      profile.deletion.status = 'in_progress';
      profile.deletion.requestedAt = new Date();
    }
    profile.deletion.attempts = (profile.deletion.attempts ?? 0) + 1;
    await profile.save();

    for (const key of STEP_ORDER) {
      if (profile.deletion.steps?.[key]) continue;

      // eslint-disable-next-line no-await-in-loop -- the order is the point
      const result = await runStep(key, profile);

      if (!result.ok) {
        profile.deletion.lastFailedStep = key;
        profile.deletion.lastError = result.message ?? result.reason ?? `status ${result.status}`;
        // eslint-disable-next-line no-await-in-loop
        await profile.save();

        // hotspot-service saying 409 is the blockers reappearing between our
        // check and its own (somebody joined in the meantime).
        if (key === 'hotspot' && result.status === 409) {
          throw new ApiError(409, 'Cancel your hosted hotspots and withdraw your balance before deleting your account', {
            code: 'ACCOUNT_DELETION_BLOCKED',
            ...(result.data ?? {}),
          });
        }

        throw new ApiError(
          502,
          'Part of your account could not be deleted yet. Nothing is lost — try again and we will pick up where this stopped.',
          {
            code: 'ACCOUNT_DELETION_INCOMPLETE',
            failedStep: key,
            service: SERVICE_NAMES[key] ?? 'user-service',
            upstreamStatus: result.status ?? null,
            deletion: deletionView(profile),
          }
        );
      }

      profile.deletion.steps[key] = new Date();
      profile.deletion.results = { ...(profile.deletion.results ?? {}), [key]: result.data ?? null };
      profile.markModified('deletion.results');
      profile.deletion.lastFailedStep = null;
      profile.deletion.lastError = null;
      // eslint-disable-next-line no-await-in-loop -- each step is committed before the next
      await profile.save();
    }

    profile.deletion.status = 'completed';
    profile.deletion.completedAt = new Date();
    await profile.save();

    logger.info(`Account ${userId} deleted after ${profile.deletion.attempts} attempt(s)`);

    return res.status(200).json({
      success: true,
      message: 'Your account has been deleted',
      data: { deleted: true, alreadyDeleted: false, deletion: deletionView(profile), results: profile.deletion.results },
    });
  } finally {
    await Profile.updateOne({ userId }, { $set: { 'deletion.runningSince': null } }).catch((error) =>
      logger.warn(`Could not release the deletion lock for ${userId}:`, error.message)
    );
  }
});
