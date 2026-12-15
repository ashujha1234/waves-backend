import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Call, CallReminder } from '../models/call.model.js';
import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { emitToUser } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { cursorFilter, mergeFilters, paginate } from '../utils/cursor.js';
import { logger } from '../utils/logger.js';
import { isReadOnly } from '../utils/readOnly.js';
import { publicUrl } from '../utils/storage.js';
import { assertCallsConfigured, joinInfo } from './agora.js';
import { requireMember } from './messages.js';
import { CHAT_NOTIFICATION_TYPES, notify } from './notification.client.js';
import { pushToUsers } from './push.client.js';
import { getBlockedIds, getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 9: voice and video calls (Agora, 22 Oct decision #22).
 *
 * This service rings, keeps the state and the history, and hands each person
 * an Agora token; audio and video never pass through it.
 *
 * - **Start** rings everyone else in the chat at once (13 Oct decision #6),
 *   on their sockets and as a phone push. Someone already on a call is `busy`
 *   and not rung.
 * - **Ring** lasts 30 s, then that person has `missed` it (bell row "Missed
 *   call"). A 1:1 nobody answered ends `no_answer`.
 * - **Accept** puts you in. The first 8 in (the caller included) are in; the
 *   9th gets 409 CALL_FULL. In a group call anyone who declined, missed or
 *   left may join again while it goes on, and any member may join late.
 * - **End**: in a 1:1 either side ends it for both; in a group you leave, and
 *   the call ends when fewer than two are left and nobody is ringing. The
 *   caller hanging up before any answer cancels it.
 * - **Add people** mid-call rings more people (your connections, or members
 *   of the group); a 1:1 call becomes a group call.
 * - **Block** stops a 1:1 call at once and refuses new ones (BLOCKED).
 *
 * Every event goes to every participant, each with the call as *they* see it:
 * `{ call, …extra }`. Events: call.ringing, call.accepted, call.declined,
 * call.missed, call.busy, call.full, call.participant_joined,
 * call.participant_left, call.updated, call.answered_elsewhere,
 * call.cancelled, call.ended, call.reminder.
 */

const LIVE = ['ringing', 'ongoing'];
// Chats whose calls are group calls from the start: groups and hotspot groups.
const isGroupChat = (kind) => kind === 'group' || kind === 'hotspot';
// States that keep a person busy for any other call.
const IN = ['ringing', 'joined'];

const max = () => env.calls.maxParticipants;
const ringMs = () => env.calls.ringSeconds * 1000;

const callNotFound = () => new ApiError(404, 'Call not found', undefined, 'CALL_NOT_FOUND');
const callEnded = () => new ApiError(409, 'This call has ended', undefined, 'CALL_ENDED');

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const partOf = (call, userId) => call.participants.find((p) => p.userId === String(userId));
const joinedOf = (call) => call.participants.filter((p) => p.state === 'joined');
const ringingOf = (call) => call.participants.filter((p) => p.state === 'ringing');

// --- what the app sees ---------------------------------------------------------

/** A person on the call: their current card when a viewer token read one, else the snapshot. */
const personOf = (p, call, profiles) => {
  const live = profiles?.get(p.userId);
  return {
    userId: p.userId,
    displayName: live?.displayName ?? p.displayName ?? null,
    avatarUrl: live ? live.avatarUrl ?? null : p.avatarUrl ?? null,
    hidden: Boolean(live?.hidden),
    state: p.state,
    agoraUid: p.agoraUid,
    isInitiator: p.userId === call.initiatorId,
    joinedAt: p.joinedAt ?? null,
    leftAt: p.leftAt ?? null,
  };
};

/**
 * The call log's three kinds (call_history_screen.dart:12): I started it →
 * `outgoing`; I was in it, or it is still going → `incoming`; an ended call
 * I never joined → `missed` (declined and busy included, as WhatsApp shows them).
 */
const directionOf = (call, me) => {
  if (!me) return null;
  if (call.initiatorId === me.userId) return 'outgoing';
  return me.joinedAt || call.status !== 'ended' ? 'incoming' : 'missed';
};

/**
 * What happened, for this viewer. The caller: `answered`, or how it ended
 * (`no_answer`, `declined`, `busy`, `cancelled`, `blocked`), or `ringing`.
 * Anyone else: `answered`, or their own state (`ringing`, `missed`,
 * `declined`, `busy`, `full`).
 */
const resultOf = (call, me) => {
  if (!me) return null;
  if (call.initiatorId === me.userId) {
    if (call.answeredAt) return 'answered';
    return call.status === 'ended' ? call.endReason : 'ringing';
  }
  return me.joinedAt ? 'answered' : me.state;
};

export const toCallView = (call, viewerId, profiles = null) => {
  const me = partOf(call, viewerId);
  const people = call.participants.map((p) => personOf(p, call, profiles));
  const brief = (p) => (p ? { userId: p.userId, displayName: p.displayName, avatarUrl: p.avatarUrl, hidden: p.hidden } : null);
  return {
    id: String(call._id),
    conversationId: String(call.conversationId),
    channel: call.channel,
    media: call.media,
    isGroup: Boolean(call.isGroup),
    status: call.status,
    endReason: call.endReason ?? null,
    direction: directionOf(call, me),
    result: resultOf(call, me),
    myState: me?.state ?? null,
    myAgoraUid: me?.agoraUid ?? null,
    myRingUntil: me?.state === 'ringing' ? me.ringUntil : null,
    myRating: me?.rating ?? null,
    initiator: brief(people.find((p) => p.isInitiator)),
    // A 1:1 call: the other person. Null once it became a group call.
    peer: call.isGroup ? null : brief(people.find((p) => p.userId !== String(viewerId))),
    // A group chat's call: its title and photo when the call started. A 1:1
    // call people were added to has none — draw the participants' names.
    group: call.isGroup
      ? { title: call.title ?? null, avatarUrl: call.avatarUrl ?? publicUrl(call.avatarKey), fromDirect: call.conversationKind === 'direct' }
      : null,
    participants: people,
    joinedCount: people.filter((p) => p.state === 'joined').length,
    ringingCount: people.filter((p) => p.state === 'ringing').length,
    maxParticipants: max(),
    heartbeatSeconds: env.calls.heartbeatSeconds,
    startedAt: call.createdAt,
    answeredAt: call.answeredAt ?? null,
    endedAt: call.endedAt ?? null,
    durationSec: call.durationSec ?? 0,
  };
};

/** One event to each of `userIds` (default: every participant), each with their own view. */
const tell = (call, event, extra = {}, userIds = null) => {
  const ids = userIds ?? call.participants.map((p) => p.userId);
  for (const id of new Set(ids.map(String))) emitToUser(id, event, { call: toCallView(call, id), ...extra });
};

const withProfiles = async (call, viewerId, token) => {
  const profiles = token ? await getProfiles(token, call.participants.map((p) => p.userId)) : null;
  return toCallView(call, viewerId, profiles);
};

// --- ringing, push, the bell -------------------------------------------------------

/** What a phone needs to draw the incoming-call screen with the app closed. */
const ringData = (call, ringerId) => {
  const ringer = partOf(call, ringerId) ?? partOf(call, call.initiatorId);
  const until = Math.max(...ringingOf(call).map((p) => new Date(p.ringUntil).getTime()), Date.now());
  return {
    type: 'call.ringing',
    callId: String(call._id),
    conversationId: String(call.conversationId),
    media: call.media,
    isGroup: call.isGroup ? '1' : '0',
    callerId: ringer.userId,
    callerName: ringer.displayName,
    callerAvatarUrl: ringer.avatarUrl,
    title: call.title,
    memberCount: call.participants.length,
    ringUntil: new Date(until).toISOString(),
  };
};

/** Stops the ring on phones whose app is closed (CallKit / the full-screen notification). */
const pushStop = (userIds, call, type) =>
  userIds.length && pushToUsers({ userIds, data: { type, callId: String(call._id), reason: call.endReason }, ttlSeconds: 60 });

const missedPreview = (call) => `Missed ${call.isGroup ? 'group ' : ''}${call.media} call`;

/** A "Missed call" row on each one's bell. */
const notifyMissed = (call, userIds) => {
  const caller = partOf(call, call.initiatorId);
  for (const userId of userIds) {
    notify({
      userId,
      type: CHAT_NOTIFICATION_TYPES.missedCall,
      actor: { userId: caller.userId, displayName: caller.displayName, username: null, avatarUrl: caller.avatarUrl },
      subject: { kind: 'conversation', id: String(call.conversationId), preview: missedPreview(call) },
      deepLink: '/calls',
      groupKey: `chat_missed_call:${call.conversationId}`,
    });
  }
};

// One exact timer per live call for its next ring timeout; the sweep is the backstop.
const ringTimers = new Map();

const scheduleRingTimeout = (call) => {
  const key = String(call._id);
  clearTimeout(ringTimers.get(key));
  ringTimers.delete(key);
  const ringing = ringingOf(call);
  if (call.status === 'ended' || !ringing.length) return;
  const next = Math.min(...ringing.map((p) => new Date(p.ringUntil).getTime()));
  const timer = setTimeout(() => {
    ringTimers.delete(key);
    expireRings(key).catch((error) => logger.warn(`Ring timeout for call ${key} failed:`, error.message));
  }, Math.max(0, next - Date.now()) + 50);
  timer.unref();
  ringTimers.set(key, timer);
};

const startRinging = (call, userIds, ringerId) => {
  if (!userIds.length) return;
  tell(call, 'call.ringing', { ringerId: String(ringerId) }, userIds);
  pushToUsers({ userIds, data: ringData(call, ringerId), ttlSeconds: env.calls.ringSeconds, collapseKey: `call:${call._id}` });
  scheduleRingTimeout(call);
};

// --- ending -----------------------------------------------------------------

/**
 * Ends the call once, for everyone: whoever is in is now `left`, whoever was
 * still ringing has `missed` it (and gets the bell row, unless a block ended it).
 */
const finish = async (call, reason) => {
  const now = new Date();
  const before = await Call.findOneAndUpdate(
    { _id: call._id, status: { $ne: 'ended' } },
    [
      {
        $set: {
          status: 'ended',
          endReason: reason,
          endedAt: now,
          durationSec: {
            $cond: [
              { $ifNull: ['$answeredAt', false] },
              { $round: [{ $divide: [{ $subtract: [now, '$answeredAt'] }, 1000] }, 0] },
              0,
            ],
          },
          participants: {
            $map: {
              input: '$participants',
              as: 'p',
              in: {
                $mergeObjects: [
                  '$$p',
                  {
                    $switch: {
                      branches: [
                        { case: { $eq: ['$$p.state', 'joined'] }, then: { state: 'left', leftAt: now, inSince: null } },
                        { case: { $eq: ['$$p.state', 'ringing'] }, then: { state: 'missed', ringUntil: null } },
                      ],
                      default: {},
                    },
                  },
                ],
              },
            },
          },
        },
      },
    ],
    { new: false }
  ).lean();
  const ended = await Call.findById(call._id).lean();
  if (!before) return ended; // someone else ended it first

  clearTimeout(ringTimers.get(String(call._id)));
  ringTimers.delete(String(call._id));

  const wasRinging = ringingOf(before).map((p) => p.userId);
  tell(ended, reason === 'cancelled' ? 'call.cancelled' : 'call.ended', { reason });
  pushStop(wasRinging, ended, reason === 'cancelled' ? 'call.cancelled' : 'call.ended');
  if (reason !== 'blocked') notifyMissed(ended, wasRinging);
  return ended;
};

/**
 * After any change: does the call go on? Ringing (nobody answered yet) ends
 * when the caller is gone (cancelled) or nobody is left ringing; an answered
 * call ends when fewer than two are in and nobody is ringing.
 */
const settle = async (call) => {
  if (!call || call.status === 'ended') return call;
  const joined = joinedOf(call);
  const ringing = ringingOf(call);
  if (call.status === 'ringing') {
    if (partOf(call, call.initiatorId)?.state !== 'joined') return finish(call, 'cancelled');
    if (ringing.length) return call;
    const others = call.participants.filter((p) => p.userId !== call.initiatorId);
    const reason = others.every((p) => p.state === 'busy')
      ? 'busy'
      : others.every((p) => p.state === 'declined')
        ? 'declined'
        : 'no_answer';
    return finish(call, reason);
  }
  if (joined.length === 0 || (joined.length === 1 && !ringing.length)) return finish(call, 'completed');
  return call;
};

/** Rings that ran their 30 s: those people missed it. */
export const expireRings = async (callId) => {
  const now = new Date();
  const before = await Call.findOneAndUpdate(
    { _id: callId, status: { $in: LIVE }, participants: { $elemMatch: { state: 'ringing', ringUntil: { $lte: now } } } },
    { $set: { 'participants.$[p].state': 'missed', 'participants.$[p].ringUntil': null } },
    { arrayFilters: [{ 'p.state': 'ringing', 'p.ringUntil': { $lte: now } }], new: false }
  ).lean();
  if (!before) return;
  const missed = before.participants.filter((p) => p.state === 'ringing' && new Date(p.ringUntil) <= now).map((p) => p.userId);
  let call = await Call.findById(callId).lean();
  tell(call, 'call.missed', { userIds: missed });
  pushStop(missed, call, 'call.missed');
  notifyMissed(call, missed);
  call = await settle(call);
  scheduleRingTimeout(call);
};

// --- loading ------------------------------------------------------------------

const loadCall = async (callId) => {
  if (!mongoose.isValidObjectId(callId)) throw callNotFound();
  const call = await Call.findById(callId).lean();
  if (!call) throw callNotFound();
  return call;
};

/** May this person see the call: a participant, or a member of the group it belongs to. */
const loadForViewer = async (callId, viewerId) => {
  const call = await loadCall(callId);
  if (partOf(call, viewerId)) return call;
  if (isGroupChat(call.conversationKind) && (await Member.exists({ conversationId: call.conversationId, userId: String(viewerId), leftAt: null }))) {
    return call;
  }
  throw callNotFound();
};

const loadAsParticipant = async (callId, viewerId) => {
  const call = await loadCall(callId);
  if (!partOf(call, viewerId)) throw callNotFound();
  return call;
};

/** Of these people, who is ringing or in on a live call right now (other than `exceptCallId`). */
const busyAmong = async (userIds, exceptCallId = null) => {
  const ids = userIds.map(String);
  const rows = await Call.find({
    status: { $in: LIVE },
    ...(exceptCallId ? { _id: { $ne: exceptCallId } } : {}),
    participants: { $elemMatch: { userId: { $in: ids }, state: { $in: IN } } },
  })
    .select('participants.userId participants.state')
    .lean();
  const busy = new Set();
  for (const c of rows) for (const p of c.participants) if (IN.includes(p.state) && ids.includes(p.userId)) busy.add(p.userId);
  return busy;
};

/** The live call this person is in (joined), if any. */
const callIn = (userId, exceptCallId = null) =>
  Call.findOne({
    status: { $in: LIVE },
    ...(exceptCallId ? { _id: { $ne: exceptCallId } } : {}),
    participants: { $elemMatch: { userId: String(userId), state: 'joined' } },
  })
    .select('_id')
    .lean();

const alreadyInCall = (callId) =>
  new ApiError(409, 'You are already on a call. End it first.', { callId: String(callId) }, 'ALREADY_IN_CALL');

// --- start --------------------------------------------------------------------

/**
 * `POST /calls` — `{ view, created }`. The view carries `agora` (channel, uid,
 * token) for the caller only; nobody else's response or event ever does.
 */
export const startCall = async ({ viewerId, token, body }) => {
  assertCallsConfigured();
  const me = String(viewerId);

  if (body.clientCallId) {
    const existing = await Call.findOne({ initiatorId: me, clientCallId: body.clientCallId }).lean();
    if (existing) return { view: { ...toCallView(existing, me), agora: joinInfo(existing.channel, partOf(existing, me).agoraUid) }, created: false };
  }

  const member = await requireMember(body.conversationId, me);
  const conversation = await Conversation.findById(member.conversationId).lean();
  if (!conversation || conversation.status !== 'active') {
    throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
  }
  // Hotspot groups have calls too (2 Dec 2026 decision; they were off by
  // default): a group call of the host and the confirmed guests — everyone
  // rung, the first CALL_MAX_PARTICIPANTS in. Ended / cancelled hotspots are
  // read-only, so READ_ONLY below.
  if (isReadOnly(conversation)) throw new ApiError(403, 'This chat is read-only', undefined, 'READ_ONLY');
  if (member.requestState !== 'accepted') {
    throw new ApiError(403, 'Not until the request is accepted', undefined, 'REQUEST_NOT_ACCEPTED');
  }

  const others = await Member.find({ conversationId: conversation._id, userId: { $ne: me }, leftAt: null }).select('userId').lean();
  let ring = others.map((o) => o.userId);
  if (conversation.kind === 'direct') {
    if (ring.length !== 1) throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
    if ((await getRelationship(me, ring[0])).blocked) {
      throw new ApiError(403, 'You cannot call this person', undefined, 'BLOCKED');
    }
  } else {
    // Group members either side of a block with the caller are not rung.
    const blocked = await getBlockedIds(me);
    ring = ring.filter((id) => !blocked.has(id));
  }
  if (!ring.length) throw new ApiError(409, 'There is nobody to call here', undefined, 'NOBODY_TO_CALL');

  const mine = await callIn(me);
  if (mine) throw alreadyInCall(mine._id);

  const [busy, profiles] = await Promise.all([busyAmong(ring), getProfiles(token, [me, ...ring])]);
  const snap = (id) => ({ displayName: profiles.get(id)?.displayName ?? null, avatarUrl: profiles.get(id)?.avatarUrl ?? null });
  const now = new Date();
  const ringUntil = new Date(now.getTime() + ringMs());
  const _id = new mongoose.Types.ObjectId();

  let call;
  try {
    call = (
      await Call.create({
        _id,
        conversationId: conversation._id,
        conversationKind: conversation.kind,
        isGroup: isGroupChat(conversation.kind),
        title: isGroupChat(conversation.kind) ? conversation.title : null,
        avatarKey: conversation.kind === 'group' ? conversation.avatarKey : null,
        // A hotspot group's photo is the hotspot cover (a URL, not a storage key).
        avatarUrl: conversation.kind === 'hotspot' ? conversation.hotspot?.coverUrl ?? null : null,
        media: body.media,
        channel: `call_${_id}`,
        initiatorId: me,
        participants: [
          { userId: me, agoraUid: 1, state: 'joined', joinedAt: now, inSince: now, lastSeenAt: now, invitedAt: now, ...snap(me) },
          ...ring.map((id, i) => ({
            userId: id,
            agoraUid: i + 2,
            state: busy.has(id) ? 'busy' : 'ringing',
            ringUntil: busy.has(id) ? null : ringUntil,
            invitedBy: me,
            invitedAt: now,
            ...snap(id),
          })),
        ],
        nextUid: ring.length + 2,
        clientCallId: body.clientCallId,
      })
    ).toObject();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await Call.findOne({ initiatorId: me, clientCallId: body.clientCallId }).lean();
    return { view: { ...toCallView(existing, me), agora: joinInfo(existing.channel, partOf(existing, me).agoraUid) }, created: false };
  }

  /**
   * The "already on a call" check and the insert are two steps: the same
   * person starting two calls at once (two phones) could pass both. The
   * earliest stays; this one is ended before anyone is rung.
   */
  const earlier = await Call.findOne({
    _id: { $ne: call._id },
    status: { $in: LIVE },
    createdAt: { $lte: call.createdAt },
    participants: { $elemMatch: { userId: me, state: 'joined' } },
  })
    .select('_id')
    .lean();
  if (earlier) {
    await Call.deleteOne({ _id: call._id });
    throw alreadyInCall(earlier._id);
  }

  const rung = ring.filter((id) => !busy.has(id));
  const busyIds = ring.filter((id) => busy.has(id));
  // My other phones: a call started from this account.
  tell(call, 'call.updated', { reason: 'started' }, [me]);
  startRinging(call, rung, me);
  if (busyIds.length) {
    tell(call, 'call.busy', { userIds: busyIds }, [me]);
    notifyMissed(call, busyIds);
  }
  call = await settle(call);

  return { view: { ...toCallView(call, me, profiles), agora: joinInfo(call.channel, 1) }, created: true };
};

// --- answer / join ------------------------------------------------------------

/**
 * `POST /calls/{id}/accept` (ringing) and `/join` (a group call going on).
 * Idempotent: someone already in gets their join info again.
 */
export const joinCall = async ({ callId, viewerId, token, body = {} }) => {
  assertCallsConfigured();
  const me = String(viewerId);
  let call = await loadForViewer(callId, me);
  if (call.status === 'ended') throw callEnded();

  const mine = partOf(call, me);
  if (mine?.state === 'joined') return { ...(await withProfiles(call, me, token)), agora: joinInfo(call.channel, mine.agoraUid) };

  // A 1:1 call is only ever answered while it rings for you.
  if (!call.isGroup && mine?.state !== 'ringing') {
    throw new ApiError(409, 'This call is not ringing for you', undefined, 'NOT_RINGING');
  }
  // A group call nobody has answered yet is joined by answering the ring.
  if (call.isGroup && call.status === 'ringing' && mine?.state !== 'ringing') {
    throw new ApiError(409, 'This call is not ringing for you', undefined, 'NOT_RINGING');
  }
  if (call.conversationKind === 'direct' && !call.isGroup) {
    if ((await getRelationship(me, call.initiatorId)).blocked) {
      throw new ApiError(403, 'You cannot call this person', undefined, 'BLOCKED');
    }
  }
  const other = await callIn(me, call._id);
  if (other) throw alreadyInCall(other._id);

  const now = new Date();
  if (mine) {
    call = await Call.findOneAndUpdate(
      { _id: call._id, status: { $in: LIVE }, participants: { $elemMatch: { userId: me, state: { $ne: 'joined' } } } },
      {
        $set: {
          'participants.$[p].state': 'joined',
          'participants.$[p].inSince': now,
          'participants.$[p].lastSeenAt': now,
          'participants.$[p].ringUntil': null,
          'participants.$[p].leftAt': null,
        },
      },
      { arrayFilters: [{ 'p.userId': me }], new: true }
    ).lean();
    if (call && !partOf(call, me).joinedAt) {
      call = await Call.findOneAndUpdate(
        { _id: call._id },
        { $set: { 'participants.$[p].joinedAt': now } },
        { arrayFilters: [{ 'p.userId': me, 'p.joinedAt': null }], new: true }
      ).lean();
    }
  } else {
    // A group member who was not rung (joined the group after the call
    // started) joins it while it goes on. Not across a block with the caller.
    if ((await getBlockedIds(me)).has(call.initiatorId)) {
      throw new ApiError(403, 'You cannot join this call', undefined, 'BLOCKED');
    }
    const profile = (await getProfiles(token, [me])).get(me);
    const reserved = await Call.findOneAndUpdate({ _id: call._id }, { $inc: { nextUid: 1 } }, { new: false }).lean();
    call = await Call.findOneAndUpdate(
      { _id: call._id, status: 'ongoing', 'participants.userId': { $ne: me } },
      {
        $set: { isGroup: true },
        $push: {
          participants: {
            userId: me,
            agoraUid: reserved.nextUid,
            state: 'joined',
            joinedAt: now,
            inSince: now,
            lastSeenAt: now,
            invitedAt: now,
            displayName: profile?.displayName ?? null,
            avatarUrl: profile?.avatarUrl ?? null,
          },
        },
      },
      { new: true }
    ).lean();
  }
  if (!call) {
    // It ended, or my ring was cancelled, between the read and the write.
    const fresh = await loadCall(callId);
    if (fresh.status === 'ended') throw callEnded();
    if (partOf(fresh, me)?.state === 'joined') return { ...(await withProfiles(fresh, me, token)), agora: joinInfo(fresh.channel, partOf(fresh, me).agoraUid) };
    throw new ApiError(409, 'This call is not ringing for you', undefined, 'NOT_RINGING');
  }

  // The first 8 in (decision #6), ranked by when each got in this time.
  const order = joinedOf(call).sort((a, b) => new Date(a.inSince) - new Date(b.inSince) || a.userId.localeCompare(b.userId));
  if (order.findIndex((p) => p.userId === me) >= max()) {
    call = await Call.findOneAndUpdate(
      { _id: call._id },
      { $set: { 'participants.$[p].state': 'full', 'participants.$[p].inSince': null } },
      { arrayFilters: [{ 'p.userId': me }], new: true }
    ).lean();
    tell(call, 'call.full', {}, [me]);
    throw new ApiError(409, `This call already has ${max()} people`, { max: max() }, 'CALL_FULL');
  }

  let firstAnswer = false;
  if (call.status === 'ringing') {
    const answered = await Call.findOneAndUpdate(
      { _id: call._id, status: 'ringing' },
      { $set: { status: 'ongoing', answeredAt: now } },
      { new: true }
    ).lean();
    if (answered) {
      call = answered;
      firstAnswer = true;
    } else {
      call = await Call.findById(call._id).lean();
    }
  }

  if (firstAnswer) tell(call, 'call.accepted', { userId: me });
  tell(call, 'call.participant_joined', { userId: me });
  // My other phones stop ringing; the one that answered ignores its own deviceId.
  emitToUser(me, 'call.answered_elsewhere', { callId: String(call._id), deviceId: body.deviceId ?? null });
  pushToUsers({ userIds: [me], data: { type: 'call.answered_elsewhere', callId: String(call._id), deviceId: body.deviceId ?? null }, ttlSeconds: 60 });

  const seat = partOf(call, me);
  return { ...(await withProfiles(call, me, token)), agora: joinInfo(call.channel, seat.agoraUid) };
};

// --- decline / end ------------------------------------------------------------

/** `POST /calls/{id}/decline` — stops the ring for you (all your phones). */
export const declineCall = async ({ callId, viewerId, token }) => {
  const me = String(viewerId);
  const loaded = await loadAsParticipant(callId, me);
  let call = await Call.findOneAndUpdate(
    { _id: loaded._id, status: { $in: LIVE }, participants: { $elemMatch: { userId: me, state: 'ringing' } } },
    { $set: { 'participants.$[p].state': 'declined', 'participants.$[p].ringUntil': null } },
    { arrayFilters: [{ 'p.userId': me }], new: true }
  ).lean();
  if (!call) {
    const fresh = await loadCall(callId);
    // A retry, or the ring already stopped: say how it stands.
    if (['declined', 'missed'].includes(partOf(fresh, me).state) || fresh.status === 'ended') return withProfiles(fresh, me, token);
    throw new ApiError(409, 'This call is not ringing for you', undefined, 'NOT_RINGING');
  }
  tell(call, 'call.declined', { userId: me });
  pushStop([me], call, 'call.declined');
  call = await settle(call);
  scheduleRingTimeout(call);
  return withProfiles(call, me, token);
};

/**
 * `POST /calls/{id}/end` — hang up. The caller before any answer cancels it;
 * in a 1:1 either side ends it; in a group call you leave. While it rings for
 * you, the same as decline.
 */
export const endCall = async ({ callId, viewerId, token }) => {
  const me = String(viewerId);
  let call = await loadAsParticipant(callId, me);
  if (call.status === 'ended') return withProfiles(call, me, token);
  const mine = partOf(call, me);
  if (mine.state === 'ringing') return declineCall({ callId, viewerId, token });
  if (mine.state !== 'joined') return withProfiles(call, me, token);

  if (call.status === 'ringing' && call.initiatorId === me) {
    call = await finish(call, 'cancelled');
  } else if (!call.isGroup) {
    call = await finish(call, 'completed');
  } else {
    call = await leave(call, me, 'hung_up');
  }
  return withProfiles(call, me, token);
};

/** Takes one person out of a group call and lets the rest go on (or ends it). */
const leave = async (call, userId, reason) => {
  const now = new Date();
  const updated = await Call.findOneAndUpdate(
    { _id: call._id, status: { $in: LIVE }, participants: { $elemMatch: { userId, state: 'joined' } } },
    { $set: { 'participants.$[p].state': 'left', 'participants.$[p].leftAt': now, 'participants.$[p].inSince': null } },
    { arrayFilters: [{ 'p.userId': userId }], new: true }
  ).lean();
  if (!updated) return Call.findById(call._id).lean();
  // The caller leaving before anyone answered is a cancel, not a leave.
  if (updated.status === 'ringing' && updated.initiatorId === userId) return settle(updated);
  tell(updated, 'call.participant_left', { userId, reason });
  return settle(updated);
};

// --- during the call ------------------------------------------------------------

const requireJoined = async (callId, me) => {
  const call = await loadAsParticipant(callId, me);
  if (call.status === 'ended') throw callEnded();
  if (partOf(call, me).state !== 'joined') throw new ApiError(409, 'You are not on this call', undefined, 'NOT_IN_CALL');
  return call;
};

/** `PATCH /calls/{id}` `{ media }` — voice ↔ video, for everyone on it. */
export const updateCall = async ({ callId, viewerId, token, body }) => {
  const me = String(viewerId);
  let call = await requireJoined(callId, me);
  if (call.media !== body.media) {
    call = await Call.findOneAndUpdate({ _id: call._id, status: { $in: LIVE } }, { $set: { media: body.media } }, { new: true }).lean();
    if (!call) throw callEnded();
    tell(call, 'call.updated', { reason: 'media', by: me });
  }
  return withProfiles(call, me, token);
};

/**
 * `POST /calls/{id}/invite` `{ userIds }` — "Add people" mid-call. Each is
 * rung, or skipped with a code: ALREADY_IN_CALL, BUSY, BLOCKED, NOT_CONNECTED
 * (only your connections, or members of the group the call is in).
 */
export const inviteToCall = async ({ callId, viewerId, token, body }) => {
  const me = String(viewerId);
  let call = await requireJoined(callId, me);
  if (joinedOf(call).length >= max()) {
    throw new ApiError(409, `This call already has ${max()} people`, { max: max() }, 'CALL_FULL');
  }

  const wanted = [...new Set(body.userIds.map(String))].filter((id) => id !== me);
  const results = [];
  const eligible = [];
  for (const id of wanted) {
    const seat = partOf(call, id);
    if (seat && IN.includes(seat.state)) {
      results.push({ userId: id, status: 'skipped', code: 'ALREADY_IN_CALL' });
      continue;
    }
    const rel = await getRelationship(me, id);
    if (rel.blocked) {
      results.push({ userId: id, status: 'skipped', code: 'BLOCKED' });
      continue;
    }
    const inGroup =
      isGroupChat(call.conversationKind) &&
      (await Member.exists({ conversationId: call.conversationId, userId: id, leftAt: null }));
    if (!inGroup && !rel.connected) {
      results.push({ userId: id, status: 'skipped', code: 'NOT_CONNECTED' });
      continue;
    }
    eligible.push(id);
  }
  const busy = await busyAmong(eligible, call._id);
  const ring = [];
  for (const id of eligible) {
    if (busy.has(id)) results.push({ userId: id, status: 'skipped', code: 'BUSY' });
    else ring.push(id);
  }

  if (ring.length) {
    const now = new Date();
    const ringUntil = new Date(now.getTime() + ringMs());
    const again = ring.filter((id) => partOf(call, id));
    const fresh = ring.filter((id) => !partOf(call, id));
    const profiles = fresh.length ? await getProfiles(token, fresh) : new Map();
    if (again.length) {
      await Call.updateOne(
        { _id: call._id },
        { $set: { 'participants.$[p].state': 'ringing', 'participants.$[p].ringUntil': ringUntil, 'participants.$[p].invitedBy': me, 'participants.$[p].invitedAt': now } },
        { arrayFilters: [{ 'p.userId': { $in: again }, 'p.state': { $nin: IN } }] }
      );
    }
    if (fresh.length) {
      const reserved = await Call.findOneAndUpdate({ _id: call._id }, { $inc: { nextUid: fresh.length } }, { new: false }).lean();
      await Call.updateOne(
        { _id: call._id },
        {
          $push: {
            participants: {
              $each: fresh.map((id, i) => ({
                userId: id,
                agoraUid: reserved.nextUid + i,
                state: 'ringing',
                ringUntil,
                invitedBy: me,
                invitedAt: now,
                displayName: profiles.get(id)?.displayName ?? null,
                avatarUrl: profiles.get(id)?.avatarUrl ?? null,
              })),
            },
          },
        }
      );
    }
    call = await Call.findOneAndUpdate({ _id: call._id }, { $set: { isGroup: true } }, { new: true }).lean();
    for (const id of ring) results.push({ userId: id, status: 'ringing', code: null });
    const others = call.participants.map((p) => p.userId).filter((id) => !ring.includes(id));
    tell(call, 'call.updated', { reason: 'participants', by: me, userIds: ring }, others);
    startRinging(call, ring, me);
  }

  return { call: await withProfiles(call, me, token), results };
};

/** `POST /calls/{id}/token` — a fresh token when Agora says the old one is about to expire. */
export const renewToken = async ({ callId, viewerId }) => {
  const me = String(viewerId);
  const call = await requireJoined(callId, me);
  return joinInfo(call.channel, partOf(call, me).agoraUid);
};

/**
 * `POST /calls/{id}/heartbeat` (or socket `call.heartbeat`) every
 * `heartbeatSeconds` while in the call. Answers how the call stands, so a
 * phone that missed `call.ended` hangs up on the next beat.
 */
export const heartbeat = async ({ callId, viewerId }) => {
  const me = String(viewerId);
  if (!mongoose.isValidObjectId(callId)) throw callNotFound();
  await Call.updateOne(
    { _id: callId, status: { $in: LIVE } },
    { $set: { 'participants.$[p].lastSeenAt': new Date() } },
    { arrayFilters: [{ 'p.userId': me, 'p.state': 'joined' }] }
  );
  const call = await loadAsParticipant(callId, me);
  return { status: call.status, myState: partOf(call, me).state, endReason: call.endReason ?? null };
};

// --- after the call -------------------------------------------------------------

/** `POST /calls/{id}/rating` `{ stars }` — 1–5, once you were in and are out. Again = replace. */
export const rateCall = async ({ callId, viewerId, body }) => {
  const me = String(viewerId);
  const call = await loadAsParticipant(callId, me);
  const mine = partOf(call, me);
  if (!mine.joinedAt) throw new ApiError(409, 'Only people who were on the call can rate it', undefined, 'NOT_IN_CALL');
  if (call.status !== 'ended' && mine.state === 'joined') {
    throw new ApiError(409, 'Rate the call once you have left it', undefined, 'CALL_NOT_OVER');
  }
  await Call.updateOne(
    { _id: call._id },
    { $set: { 'participants.$[p].rating': body.stars, 'participants.$[p].ratedAt': new Date() } },
    { arrayFilters: [{ 'p.userId': me }] }
  );
  return { callId: String(call._id), rating: body.stars };
};

const reminderView = (r) => ({
  id: String(r._id),
  callId: String(r.callId),
  conversationId: String(r.conversationId),
  caller: { userId: r.callerId, displayName: r.callerName, avatarUrl: r.callerAvatarUrl },
  media: r.media,
  isGroup: r.isGroup,
  title: r.title,
  remindAt: r.remindAt,
  status: r.status,
  createdAt: r.createdAt,
});

/**
 * `POST /calls/{id}/remind` — "Remind me" on the incoming screen: declines
 * the ring (if it still rings) and reminds you to call back in `minutes`
 * (default 60) with a push, a bell row and `call.reminder`. One per call; again
 * = moved.
 */
export const remindLater = async ({ callId, viewerId, token, body }) => {
  const me = String(viewerId);
  let call = await loadAsParticipant(callId, me);
  if (call.initiatorId === me) throw new ApiError(409, 'You started this call', undefined, 'NOT_RINGING');
  const mine = partOf(call, me);
  if (mine.state === 'ringing') {
    await declineCall({ callId, viewerId, token });
    call = await loadCall(callId);
  } else if (mine.joinedAt) {
    throw new ApiError(409, 'You answered this call', undefined, 'NOT_RINGING');
  }
  const caller = partOf(call, mine.invitedBy ?? call.initiatorId) ?? partOf(call, call.initiatorId);
  const remindAt = new Date(Date.now() + (body.minutes ?? env.calls.remindMinutes) * 60 * 1000);
  const reminder = await CallReminder.findOneAndUpdate(
    { userId: me, callId: call._id },
    {
      $set: {
        conversationId: call.conversationId,
        callerId: caller.userId,
        callerName: caller.displayName,
        callerAvatarUrl: caller.avatarUrl,
        media: call.media,
        isGroup: Boolean(call.isGroup),
        title: call.title,
        remindAt,
        status: 'pending',
        sentAt: null,
        lockedUntil: null,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  return reminderView(reminder);
};

/** `GET /calls/reminders` — your reminders still to come, soonest first. */
export const listReminders = async ({ viewerId }) => {
  const rows = await CallReminder.find({ userId: String(viewerId), status: 'pending' }).sort({ remindAt: 1 }).limit(50).lean();
  return { reminders: rows.map(reminderView) };
};

/** `DELETE /calls/reminders/{id}` */
export const cancelReminder = async ({ reminderId, viewerId }) => {
  const notFound = new ApiError(404, 'Reminder not found', undefined, 'REMINDER_NOT_FOUND');
  if (!mongoose.isValidObjectId(reminderId)) throw notFound;
  const row = await CallReminder.findOneAndUpdate(
    { _id: reminderId, userId: String(viewerId), status: 'pending' },
    { $set: { status: 'cancelled' } },
    { new: true }
  ).lean();
  if (!row) throw notFound;
  return reminderView(row);
};

const sendReminder = async (r) => {
  const view = reminderView({ ...r, status: 'sent' });
  emitToUser(r.userId, 'call.reminder', { reminder: view });
  const who = r.isGroup && r.title ? r.title : r.callerName ?? 'them';
  notify({
    userId: r.userId,
    type: CHAT_NOTIFICATION_TYPES.callReminder,
    actor: { userId: r.callerId, displayName: r.callerName, username: null, avatarUrl: r.callerAvatarUrl },
    subject: { kind: 'conversation', id: String(r.conversationId), preview: `Call back ${who}` },
    deepLink: `/chat/${r.conversationId}`,
    groupKey: `chat_call_reminder:${r._id}`,
  });
  pushToUsers({
    userIds: [r.userId],
    kind: 'alert',
    ttlSeconds: 3600,
    data: {
      type: 'call.reminder',
      reminderId: String(r._id),
      callId: String(r.callId),
      conversationId: String(r.conversationId),
      media: r.media,
      callerId: r.callerId,
      callerName: r.callerName,
      title: 'Call back',
      body: `Call back ${who}`,
    },
  });
  await CallReminder.updateOne({ _id: r._id }, { $set: { status: 'sent', sentAt: new Date(), lockedUntil: null } });
};

// --- history ------------------------------------------------------------------

/**
 * `GET /calls` — your call log, newest first. `q` matches the other people's
 * names (as they were on the call) and a group's title; `filter=missed` keeps
 * calls you did not answer. Ended calls only.
 */
export const listCalls = async ({ viewerId, token, q, filter, cursor, limit }) => {
  const me = String(viewerId);
  const base =
    filter === 'missed'
      ? {
          status: 'ended',
          initiatorId: { $ne: me },
          participants: { $elemMatch: { userId: me, joinedAt: null } },
        }
      : { status: 'ended', 'participants.userId': me };
  const hidden = { hiddenFor: { $ne: me } };
  const text = q?.trim()
    ? (() => {
        const re = { $regex: escapeRegex(q.trim()), $options: 'i' };
        return { $or: [{ title: re }, { participants: { $elemMatch: { userId: { $ne: me }, displayName: re } } }] };
      })()
    : {};
  const rows = await Call.find(mergeFilters(base, hidden, text, cursorFilter(cursor)))
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();
  const { page, nextCursor } = paginate(rows, limit);

  // Current names for the faces a row draws: the caller and, in a 1:1, the other person.
  const ids = new Set();
  for (const c of page) {
    ids.add(c.initiatorId);
    if (!c.isGroup) for (const p of c.participants) ids.add(p.userId);
  }
  const profiles = token ? await getProfiles(token, [...ids]) : null;
  return { calls: page.map((c) => toCallView(c, me, profiles)), nextCursor };
};

/** `GET /calls/{id}` */
export const getCall = async ({ callId, viewerId, token }) => withProfiles(await loadForViewer(callId, viewerId), viewerId, token);

/**
 * `GET /calls/active` — the call ringing for you or that you are in (the app
 * opens on it after a push or a restart), or with `conversationId` the call
 * going on in that chat ("3 in call" in a group header). `call: null` if none.
 */
export const activeCall = async ({ viewerId, token, conversationId }) => {
  const me = String(viewerId);
  let call;
  if (conversationId) {
    const member = await requireMember(conversationId, me);
    call = await Call.findOne({ conversationId: member.conversationId, status: { $in: LIVE } }).sort({ createdAt: -1 }).lean();
    if (call && !partOf(call, me) && !isGroupChat(call.conversationKind)) call = null;
  } else {
    call =
      (await Call.findOne({ status: { $in: LIVE }, participants: { $elemMatch: { userId: me, state: 'joined' } } }).lean()) ??
      (await Call.findOne({ status: { $in: LIVE }, participants: { $elemMatch: { userId: me, state: 'ringing', ringUntil: { $gt: new Date() } } } })
        .sort({ createdAt: -1 })
        .lean());
  }
  return { call: call ? await withProfiles(call, me, token) : null };
};

/** `DELETE /calls/{id}` — off your log only. */
export const hideCall = async ({ callId, viewerId }) => {
  const me = String(viewerId);
  if (!mongoose.isValidObjectId(callId)) throw callNotFound();
  const r = await Call.updateOne({ _id: callId, status: 'ended', 'participants.userId': me }, { $addToSet: { hiddenFor: me } });
  if (!r.matchedCount) throw callNotFound();
  return { callId: String(callId), removed: true };
};

/** `DELETE /calls` — "Clear call log": every ended call, for you only. */
export const clearCalls = async ({ viewerId }) => {
  const me = String(viewerId);
  const r = await Call.updateMany({ status: 'ended', 'participants.userId': me, hiddenFor: { $ne: me } }, { $addToSet: { hiddenFor: me } });
  return { cleared: r.modifiedCount };
};

// --- blocks, the sweep -------------------------------------------------------------

/** user-service told us of a block: a 1:1 call between the two ends now. */
export const endCallsOnBlock = async (a, b) => {
  const calls = await Call.find({
    status: { $in: LIVE },
    isGroup: false,
    $and: [{ 'participants.userId': String(a) }, { 'participants.userId': String(b) }],
  }).lean();
  for (const call of calls) await finish(call, 'blocked');
  return calls.length;
};

/**
 * Every CALL_SWEEP_MS: ring timeouts the exact timer did not get to (a
 * restart), people whose phone went silent, and reminders that are due.
 */
export const runCallSweep = async () => {
  const now = new Date();
  const expired = await Call.find({ status: { $in: LIVE }, participants: { $elemMatch: { state: 'ringing', ringUntil: { $lte: now } } } })
    .select('_id')
    .limit(50)
    .lean();
  for (const c of expired) await expireRings(c._id);

  const staleBefore = new Date(now.getTime() - env.calls.staleSeconds * 1000);
  const stale = await Call.find({ status: { $in: LIVE }, participants: { $elemMatch: { state: 'joined', lastSeenAt: { $lt: staleBefore } } } })
    .limit(50)
    .lean();
  for (const call of stale) {
    let current = call;
    for (const p of call.participants.filter((x) => x.state === 'joined' && new Date(x.lastSeenAt) < staleBefore)) {
      current = current.isGroup
        ? await leave(current, p.userId, 'connection_lost')
        : await finish(current, current.status === 'ringing' ? 'cancelled' : 'completed');
      if (!current || current.status === 'ended') break;
    }
  }

  for (let i = 0; i < 50; i++) {
    const at = new Date();
    const due = await CallReminder.findOneAndUpdate(
      { status: 'pending', remindAt: { $lte: at }, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: at } }] },
      { $set: { lockedUntil: new Date(at.getTime() + 60 * 1000) } },
      { sort: { remindAt: 1 }, new: true }
    ).lean();
    if (!due) break;
    await sendReminder(due);
  }
};

let sweepTimer = null;
let sweeping = false;
export const startCallSweeper = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await runCallSweep();
    } catch (error) {
      logger.warn('Call sweep failed:', error.message);
    } finally {
      sweeping = false;
    }
  }, env.calls.sweepMs);
  sweepTimer.unref();
};
