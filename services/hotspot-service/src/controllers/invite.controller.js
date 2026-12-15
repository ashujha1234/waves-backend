import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Hotspot } from '../models/hotspot.model.js';
import { HotspotInvite } from '../models/hotspotInvite.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { Participant } from '../models/participant.model.js';
import { listUserGroups } from '../services/chat.client.js';
import { notify } from '../services/notification.client.js';
import {
  getConnectionIds,
  getNearbyCandidates,
  getProfiles,
} from '../services/userService.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadOwnHotspot, parseQuery } from '../utils/hostGuard.js';
import { seatParticipant } from '../utils/seating.js';
import { assertNotBlocked, blockedSetFor } from '../utils/blocking.js';
import { inviteCandidatesQuerySchema } from '../validators/hotspot.validator.js';

/**
 * Who to offer in the invite picker.
 *
 * Two sources, matching the tabs: people near you who you are not connected to,
 * and your connections. Both are filtered against who is already on the hotspot
 * and who has already been asked — offering somebody you invited yesterday is
 * how a host accidentally pesters the same six people.
 *
 * The "Groups" tab lists the host's chat groups (chat-service), each with the
 * members still worth inviting — same exclusions as the people tabs. One row per
 * group rather than per person, because the tab's job is "invite the football
 * group", and the app sends that row's `userIds` to POST /hotspots/{id}/invites.
 * If chat-service cannot be reached the tab is reported unavailable, not empty.
 */
export const listInviteCandidates = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  const q = parseQuery(inviteCandidatesQuerySchema, req.query);

  const [already, invited, blocked] = await Promise.all([
    Participant.find({ hotspot: hotspot._id }).distinct('userId'),
    HotspotInvite.find({ hotspot: hotspot._id }).distinct('invitedUserId'),
    // Anyone the host blocked or is blocked by never appears in the picker.
    // Fails open (no filtering) if user-service is unreachable — see utils/blocking.js.
    blockedSetFor(req.user.id),
  ]);
  const excluded = new Set([...already, ...invited, ...blocked, req.user.id]);

  let candidates = [];
  let unavailableSources = [];

  /**
   * "Joined 3 of your hotspots" — how many of *this host's* hotspots each
   * candidate has been on before.
   *
   * One aggregation for the whole page, which is what makes it affordable. It was
   * skipped originally on the grounds that it would be a query per row, and that
   * was true of the shape it was reached for then; grouping by userId across the
   * host's own hotspots costs one round trip regardless of how many candidates
   * are shown.
   *
   * The strongest reason on the row, and worth having: somebody who has turned up
   * to three of your things is a better invite than a stranger who happens to be
   * nearby, and the host can see that at a glance rather than recognising a name.
   */
  const myHotspotIds = await Hotspot.find({ hostUserId: req.user.id }).distinct('_id');
  const priorJoins = myHotspotIds.length
    ? await Participant.aggregate([
        {
          $match: {
            hotspot: { $in: myHotspotIds },
            role: 'member',
            status: { $in: ['going', 'left'] },
          },
        },
        { $group: { _id: '$userId', count: { $sum: 1 } } },
      ])
    : [];
  const joinsByUser = new Map(priorJoins.map((row) => [row._id, row.count]));

  /**
   * Which sentence the row prints, strongest first.
   *
   * Ordered because a person can satisfy several at once and only one line fits:
   * a past attendee who is also a connection should read as the former, since it
   * is the more specific reason to invite them again.
   */
  const reasonFor = (userId, fallback) => {
    const joined = joinsByUser.get(userId) ?? 0;
    if (joined > 0) return { reason: 'past_attendee', priorJoins: joined };
    return { reason: fallback, priorJoins: 0 };
  };

  if (q.source === 'groups') {
    const groups = await listUserGroups(req.user.id);
    if (groups === null) unavailableSources = ['groups'];
    candidates = (groups ?? [])
      .map((group) => {
        const userIds = group.memberIds.filter((id) => !excluded.has(id));
        return {
          kind: 'group',
          groupId: group.id,
          title: group.title,
          avatarUrl: group.avatarUrl,
          memberCount: group.memberCount,
          // Who an "Invite group" tap would actually reach — already joined,
          // already invited and blocked people left out, like the other tabs.
          // Capped at 50, the most POST /invites takes in one call.
          userIds: userIds.slice(0, 50),
          eligibleCount: userIds.length,
        };
      })
      .filter((group) => group.eligibleCount > 0)
      .slice(0, q.limit);
  } else if (q.source === 'connections') {
    const ids = (await getConnectionIds(req.accessToken)).filter((id) => !excluded.has(id));
    const profiles = await getProfiles(req.accessToken, ids.slice(0, q.limit));

    candidates = [...profiles.values()].map((profile) => ({
      ...profile,
      ...reasonFor(profile.userId, 'connection'),
    }));
  } else {
    const nearby = await getNearbyCandidates(req.accessToken, { limit: q.limit + excluded.size });
    candidates = nearby
      .filter((entry) => !excluded.has(entry.userId))
      .slice(0, q.limit)
      .map((entry) => ({
        userId: entry.userId,
        displayName: entry.displayName,
        username: entry.username,
        avatarUrl: entry.avatarUrl,
        identityVerified: entry.identityVerified,
        // Carried straight through from user-service, which deliberately answers
        // with a band rather than a distance. See its comment on why.
        distance: entry.distance,
        mutualConnections: entry.mutualConnections,
        ...reasonFor(entry.userId, entry.sharedInterests > 0 ? 'shared_interests' : 'nearby'),
      }));
  }

  if (q.search) {
    const needle = q.search.toLowerCase();
    candidates = candidates.filter((entry) =>
      [entry.displayName, entry.username, entry.title].some((field) => field?.toLowerCase().includes(needle))
    );
  }

  res.status(200).json({
    success: true,
    data: candidates,
    meta: {
      // One cut rather than a paged list, so no `page` — but the limit reports
      // itself, and says so when it was trimmed to the ceiling.
      limit: q.limit,
      maxLimit: q.maxLimit,
      ...(q.requestedLimit === undefined ? {} : { requestedLimit: q.requestedLimit }),
      source: q.source,
      spotsLeft: Math.max((hotspot.maxSpots ?? 0) - hotspot.joinedCount, 0),
      // Said rather than left as an empty list, so the client can show why the
      // tab is bare instead of a spinner that never resolves. Only ever
      // ['groups'], and only when chat-service could not answer.
      unavailableSources,
    },
  });
});

/**
 * "Send 4 invites".
 *
 * An invite is a notification plus a record, not a reservation — it does not hold
 * a spot. Four invites for two spots is a legitimate thing for a host to do, and
 * holding capacity against maybes would make the hotspot look full to everybody
 * who found it another way.
 *
 * Already-invited people are reported as skipped rather than re-sent. The unique
 * index makes that safe under a double tap, and the response tells the host what
 * actually went out so the confirmation is not a lie.
 */
export const sendInvites = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  if (hotspot.status === 'cancelled') throw new ApiError(409, 'This hotspot has been cancelled');

  const requested = [...new Set(req.body.userIds)].filter((id) => id !== req.user.id);
  if (!requested.length) throw new ApiError(400, 'Pick someone other than yourself');

  const [alreadyIds, blocked] = await Promise.all([
    Participant.find({ hotspot: hotspot._id }).distinct('userId'),
    blockedSetFor(req.user.id),
  ]);
  const already = new Set(alreadyIds);

  const sent = [];
  const skipped = [];
  // The host's name and photo for the invitee's row — "Rahul invited you", not
  // "Someone invited you" (2 Nov 2026). A lookup failure only costs the name.
  const hostProfile = (await getProfiles(req.accessToken, [req.user.id]).catch(() => new Map())).get(req.user.id);
  const inviter = {
    userId: req.user.id,
    displayName: hostProfile?.displayName ?? null,
    username: hostProfile?.username ?? null,
    avatarUrl: hostProfile?.avatarUrl ?? null,
  };

  for (const userId of requested) {
    if (already.has(userId)) {
      skipped.push({ userId, reason: 'already_joined' });
      continue;
    }
    // Blocked either way: not invited. `unavailable` rather than `blocked`, so the
    // host's screen does not learn that somebody else blocked them.
    if (blocked.has(userId)) {
      skipped.push({ userId, reason: 'unavailable' });
      continue;
    }

    // eslint-disable-next-line no-await-in-loop -- one upsert per invitee; the
    // list is capped at 50 by the validator
    const result = await HotspotInvite.findOneAndUpdate(
      { hotspot: hotspot._id, invitedUserId: userId },
      { $setOnInsert: { hotspot: hotspot._id, invitedUserId: userId, invitedBy: req.user.id } },
      { upsert: true, includeResultMetadata: true }
    );

    if (result.lastErrorObject?.updatedExisting) {
      skipped.push({ userId, reason: 'already_invited' });
      continue;
    }

    sent.push(userId);
    notify({
      userId,
      type: 'hotspot_invite',
      actor: inviter,
      subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
      deepLink: `/hotspots/${hotspot.slug ?? hotspot._id}`,
    });
  }

  /**
   * Over-inviting is allowed, and deliberately so — a host asking ten people to
   * fill four spots is doing something sensible. What was missing is that the
   * host could not see they were doing it.
   *
   * `outstandingInvites` counts every invite still awaiting an answer, this batch
   * included, so the screen can say "4 spots left · 10 invited — first to accept
   * gets in" instead of letting the host discover it from the losers' complaints.
   */
  const outstandingInvites = await HotspotInvite.countDocuments({
    hotspot: hotspot._id,
    status: 'sent',
  });

  res.status(202).json({
    success: true,
    message: `Sent ${sent.length} invite${sent.length === 1 ? '' : 's'}`,
    data: {
      sent,
      skipped,
      spotsLeft: Math.max((hotspot.maxSpots ?? 0) - (hotspot.joinedCount ?? 0), 0),
      outstandingInvites,
    },
  });
});

/**
 * "Show QR" on the invite screen.
 *
 * Returns the payload and not an image. Rendering the QR on the device is
 * sharper at any size, works offline once the payload is in hand, and keeps this
 * service out of the business of generating and caching PNGs. The client already
 * has a QR library for the scanner on the attendees screen.
 */
export const getInviteQr = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);
  // The id, not the slug: a rename must not break a QR already printed.
  const handle = String(hotspot._id);

  res.status(200).json({
    success: true,
    data: {
      // A URL rather than a bare id, so a camera that is not the Chum app still
      // lands the scanner somewhere useful.
      payload: `${env.storage.publicBaseUrl}/h/${handle}`,
      deepLink: `chum://hotspot/${handle}`,
      label: hotspot.name,
      joinMode: hotspot.joinPolicy?.mode ?? 'approval',
      spotsLeft: Math.max((hotspot.maxSpots ?? 0) - hotspot.joinedCount, 0),
    },
  });
});

/**
 * Loads an invite the caller was actually sent, with its hotspot.
 *
 * 404 rather than 403 for somebody else's invite: whether a given invite id
 * exists is not information a stranger is owed.
 */
const loadMyInvite = async (inviteId, userId) => {
  if (!mongoose.isValidObjectId(inviteId)) throw new ApiError(400, 'Invalid invite id');

  const invite = await HotspotInvite.findOne({ _id: inviteId, invitedUserId: userId }).populate(
    'hotspot'
  );
  if (!invite) throw new ApiError(404, 'Invite not found');
  if (!invite.hotspot) throw new ApiError(404, 'That hotspot no longer exists');

  return invite;
};

/**
 * Accepting an invite — and the point at which an invite is worth more than a
 * suggestion.
 *
 * **This bypasses approval.** On an approval-mode hotspot everybody else has to
 * ask the host and wait; an invitee does not, because the host already picked
 * them by name. Making someone request permission from the person who just
 * invited them is the kind of thing that reads as a bug even when it is working
 * as written.
 *
 * The invite is the approval, so no JoinRequest is created. If the invitee had
 * already asked the ordinary way, that pending request is settled here too —
 * otherwise it sits in the host's queue for someone who is already in the park.
 */
export const acceptInvite = asyncHandler(async (req, res) => {
  const invite = await loadMyInvite(req.params.inviteId, req.user.id);
  const hotspot = invite.hotspot;

  if (invite.status === 'declined') throw new ApiError(409, 'You declined this invite');
  // A block placed after the invite went out wins over it (404, fails open).
  if (hotspot.archivedAt) throw new ApiError(404, 'That hotspot no longer exists');
  await assertNotBlocked(hotspot.hostUserId, req.user.id);

  if (hotspot.status !== 'published') throw new ApiError(409, `This hotspot is ${hotspot.status}`);
  if (hotspot.startsAt && hotspot.startsAt.getTime() <= Date.now()) {
    throw new ApiError(409, 'This hotspot has already started');
  }

  /**
   * Closing entries beats an earlier invite.
   *
   * Deliberate, and the opposite of how a payment hold should behave: closing is
   * a decision the host made *after* sending the invite, usually because the
   * venue shrank. Honouring the older act would let a host lose control of their
   * own headcount.
   */
  if (hotspot.joinPolicy?.closed) {
    throw new ApiError(409, 'The host has closed entries for this hotspot');
  }

  const profiles = await getProfiles(req.accessToken, [req.user.id]);

  const seated = await seatParticipant(hotspot, {
    userId: req.user.id,
    profile: profiles.get(req.user.id),
    // Attribution: this join belongs to "Direct invite" on the insights screen,
    // which is the whole reason invites are stored rather than fired and
    // forgotten.
    source: 'invite',
  });

  if (!seated.ok) {
    /**
     * Losing an invite race is an ordinary outcome, not a fault — and certainly
     * not the host's, which is what the old wording said out loud to a guest.
     *
     * `reason` is what lets the app route this to its own screen with somewhere
     * to go next, the way a declined request does, rather than flashing a toast
     * over a dead button.
     */
    throw new ApiError(409, 'This one filled up', {
      reason: 'hotspot_full',
      spotsLeft: 0,
    });
  }

  invite.status = 'accepted';
  invite.respondedAt = new Date();
  await invite.save();

  // Any request they had already sent is now moot. Settled as approved rather
  // than withdrawn: they are on the hotspot, and the host's decision log should
  // read as a yes.
  const pending = await JoinRequest.findOne({
    hotspot: hotspot._id,
    userId: req.user.id,
    status: 'pending',
  });

  if (pending) {
    pending.status = 'approved';
    pending.decidedAt = new Date();
    pending.decidedBy = hotspot.hostUserId;
    await pending.save();

    const remaining = await JoinRequest.countDocuments({
      hotspot: hotspot._id,
      status: 'pending',
    });
    await Hotspot.updateOne(
      { _id: hotspot._id },
      { $set: { 'joinPolicy.pendingRequestCount': remaining } }
    );
  }

  const profile = profiles.get(req.user.id);
  notify({
    userId: hotspot.hostUserId,
    type: 'hotspot_invite_accepted',
    actor: {
      userId: req.user.id,
      displayName: profile?.displayName ?? null,
      username: profile?.username ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
    },
    subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
    deepLink: `/hotspots/${hotspot._id}`,
    groupKey: `hotspot_invite_accepted:${hotspot._id}`,
  });

  /**
   * A free hotspot seats them outright. A paid one holds the seat until they
   * pay, exactly as an approved request does — an invite skips the host's
   * decision, not the payment.
   */
  res.status(201).json({
    success: true,
    message: seated.alreadyOn
      ? 'You are already on this hotspot'
      : seated.status === 'reserved'
        ? 'Seat held — pay to confirm'
        : 'Joined',
    data: {
      hotspotId: String(hotspot._id),
      state: seated.status,
      spotsLeft: seated.spotsLeft,
      holdExpiresAt: seated.holdExpiresAt,
      payment:
        seated.status === 'reserved'
          ? {
              status: 'pending',
              amount: seated.amountDue,
              currency: hotspot.pricing.currency,
            }
          : { status: 'not_required' },
    },
  });
});

/**
 * Declining an invite.
 *
 * Terminal, like a declined request: the row stays so the picker does not offer
 * the same person again, and so the host can see they were asked and said no.
 */
export const declineInvite = asyncHandler(async (req, res) => {
  const invite = await loadMyInvite(req.params.inviteId, req.user.id);

  if (invite.status === 'accepted') {
    throw new ApiError(409, 'You already accepted this invite — leave the hotspot instead');
  }

  invite.status = 'declined';
  invite.respondedAt = new Date();
  await invite.save();

  res.status(200).json({ success: true, message: 'Invite declined', data: { state: 'declined' } });
});

/** Invites I have been sent — the other half of the flow, for the invitee. */
export const listMyInvites = asyncHandler(async (req, res) => {
  const invites = await HotspotInvite.find({ invitedUserId: req.user.id, status: 'sent' })
    .sort({ createdAt: -1 })
    .limit(50)
    .populate('hotspot', 'name startsAt slug coverKey status joinedCount maxSpots pricing joinPolicy');

  res.status(200).json({
    success: true,
    data: invites
      // A cancelled or deleted hotspot leaves a dangling invite. Filtered here
      // rather than cleaned up on cancel: the cancel path already fans out
      // notifications, and one more sweep over invites is work for an invite
      // nobody will act on.
      .filter((invite) => invite.hotspot && invite.hotspot.status === 'published')
      .map((invite) => ({
        inviteId: String(invite._id),
        invitedBy: invite.invitedBy,
        invitedAt: invite.createdAt,
        hotspot: {
          id: String(invite.hotspot._id),
          name: invite.hotspot.name,
          slug: invite.hotspot.slug,
          startsAt: invite.hotspot.startsAt,
          spotsLeft: Math.max(invite.hotspot.maxSpots - invite.hotspot.joinedCount, 0),
          pricing: {
            mode: invite.hotspot.pricing?.mode ?? 'free',
            amount: invite.hotspot.pricing?.splitPerPerson ?? 0,
            currency: invite.hotspot.pricing?.currency ?? 'INR',
          },
        },
        /**
         * Accepting takes this person straight in, whatever the hotspot's join
         * mode is. Stated rather than left to be inferred, so the card can label
         * its button "Accept" and not "Request to Join" — the difference between
         * those two words is the entire point of the invite.
         */
        bypassesApproval: (invite.hotspot.joinPolicy?.mode ?? 'open') === 'approval',
        /**
         * The invite's own state, which this row simply never carried.
         *
         * Without it a card cannot tell a live invite from one already accepted
         * or declined, and somebody who lost the race to a full hotspot sees an
         * Accept button that will only ever answer 409.
         */
        status: invite.status,
        respondedAt: invite.respondedAt ?? null,
      })),
  });
});
