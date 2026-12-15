import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { Conversation } from '../models/conversation.model.js';
import { Scheduled } from '../models/scheduled.model.js';
import { emitToUser } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { isReadOnly } from '../utils/readOnly.js';
import { anchorOf, isValidTimeZone, nextOccurrence } from '../utils/zonedTime.js';
import { requireMember, resolveTopic, sendMessage } from './messages.js';
import { getProfiles, getRelationship } from './userService.client.js';

/**
 * Slice 7: scheduled and repeating messages.
 *
 * Limits (14 Oct decision #16): 10 active per person per chat, of which at
 * most 5 repeating; 50 active per person in all. Text only. Times: after now,
 * at most 365 days ahead (schedule_message_sheet.dart:181, 217). A repeat
 * keeps its local time (and weekday) in the sender's IANA timezone.
 *
 * The worker sends each one as an ordinary message from its sender. When that
 * send is refused — the sender left, was blocked, the chat went read-only, the
 * topic closed — the schedule is cancelled with that code as the reason and
 * the sender is told (`scheduled.cancelled`). Stop repeating = the next one
 * still goes, then it is done (13 Oct audit).
 */

export const MAX_PER_CHAT = 10;
export const MAX_REPEATING_PER_CHAT = 5;
export const MAX_PER_PERSON = 50;
const MAX_DAYS_AHEAD = 365;

const notFound = () => new ApiError(404, 'Scheduled message not found', undefined, 'SCHEDULED_NOT_FOUND');

export const toScheduledView = (s) => ({
  id: String(s._id),
  conversationId: String(s.conversationId),
  topicId: String(s.topicId),
  text: s.text,
  sendAt: s.sendAt,
  timezone: s.timezone,
  repeat: s.repeat,
  status: s.status,
  cancelReason: s.cancelReason ?? null,
  sentCount: s.sentCount ?? 0,
  lastSentAt: s.lastSentAt ?? null,
  lastMessageId: s.lastMessageId ? String(s.lastMessageId) : null,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

const tell = (s, event, extra = {}) => emitToUser(s.senderId, event, { conversationId: String(s.conversationId), scheduled: toScheduledView(s), ...extra });

const checkTime = (sendAt, timezone) => {
  if (!isValidTimeZone(timezone)) {
    throw new ApiError(400, 'Validation failed', { timezone: 'an IANA timezone such as Asia/Kolkata' }, 'VALIDATION_FAILED');
  }
  const at = new Date(sendAt);
  if (at <= new Date()) throw new ApiError(400, 'Pick a time in the future', { sendAt: 'in the past' }, 'SEND_TIME_PAST');
  if (at > new Date(Date.now() + MAX_DAYS_AHEAD * 24 * 3600 * 1000)) {
    throw new ApiError(400, `Pick a time within ${MAX_DAYS_AHEAD} days`, { sendAt: 'too far ahead' }, 'SEND_TIME_TOO_FAR');
  }
  return at;
};

/** The rules a send would face, checked now so a doomed schedule is refused at once. */
const assertMaySchedule = async (member, topic) => {
  const conversation = await Conversation.findById(member.conversationId).lean();
  if (!conversation || conversation.status !== 'active') {
    throw new ApiError(404, 'Conversation not found', undefined, 'CONVERSATION_NOT_FOUND');
  }
  if (isReadOnly(conversation)) throw new ApiError(403, 'This chat is read-only', undefined, 'READ_ONLY');
  if (topic.closed) throw new ApiError(403, 'This topic is closed', undefined, 'TOPIC_CLOSED');
  if (member.requestState !== 'accepted') {
    throw new ApiError(403, 'Not until the request is accepted', undefined, 'REQUEST_NOT_ACCEPTED');
  }
  if (conversation.kind === 'direct' && member.peerId) {
    if ((await getRelationship(member.userId, member.peerId)).blocked) {
      throw new ApiError(403, 'You cannot message this person', undefined, 'BLOCKED');
    }
  }
};

const limitError = (scope, max) =>
  new ApiError(
    409,
    scope === 'repeat'
      ? `You can have up to ${max} repeating messages in this chat`
      : scope === 'chat'
        ? `You can have up to ${max} scheduled messages in this chat. Cancel one to schedule another.`
        : `You can have up to ${max} scheduled messages in all`,
    { scope, max },
    'SCHEDULE_LIMIT'
  );

/** Refuses one more active (or one more repeating) for this person, here and in all. */
const assertWithinLimits = async ({ senderId, conversationId, addingRepeat, exceptId = null }) => {
  const mine = { senderId: String(senderId), status: 'active', ...(exceptId ? { _id: { $ne: exceptId } } : {}) };
  const [inChat, repeating, total] = await Promise.all([
    Scheduled.countDocuments({ ...mine, conversationId }),
    Scheduled.countDocuments({ ...mine, conversationId, repeat: { $ne: 'none' } }),
    Scheduled.countDocuments(mine),
  ]);
  if (!exceptId && inChat >= MAX_PER_CHAT) throw limitError('chat', MAX_PER_CHAT);
  if (addingRepeat && repeating >= MAX_REPEATING_PER_CHAT) throw limitError('repeat', MAX_REPEATING_PER_CHAT);
  if (!exceptId && total >= MAX_PER_PERSON) throw limitError('person', MAX_PER_PERSON);
};

/**
 * The count above and the insert are two steps, so several creates at once
 * can all pass it. After the insert: if this one is past a limit among the
 * sender's active ones (oldest first), it is removed again and refused.
 */
const assertStillWithinLimits = async (row) => {
  const rank = async (filter) => {
    const ids = (await Scheduled.find({ senderId: row.senderId, status: 'active', ...filter }).sort({ createdAt: 1, _id: 1 }).select('_id').lean()).map((r) => String(r._id));
    return ids.indexOf(String(row._id));
  };
  let over = null;
  if ((await rank({ conversationId: row.conversationId })) >= MAX_PER_CHAT) over = limitError('chat', MAX_PER_CHAT);
  else if (row.repeat !== 'none' && (await rank({ conversationId: row.conversationId, repeat: { $ne: 'none' } })) >= MAX_REPEATING_PER_CHAT) {
    over = limitError('repeat', MAX_REPEATING_PER_CHAT);
  } else if ((await rank({})) >= MAX_PER_PERSON) over = limitError('person', MAX_PER_PERSON);
  if (over) {
    await Scheduled.deleteOne({ _id: row._id });
    throw over;
  }
};

export const createScheduled = async ({ conversationId, viewerId, token, body }) => {
  const member = await requireMember(conversationId, viewerId);
  if (body.clientScheduleId) {
    const existing = await Scheduled.findOne({ senderId: String(viewerId), clientScheduleId: body.clientScheduleId }).lean();
    if (existing) return { view: toScheduledView(existing), created: false };
  }
  const topic = await resolveTopic(conversationId, body.topicId);
  await assertMaySchedule(member, topic);
  const sendAt = checkTime(body.sendAt, body.timezone);
  await assertWithinLimits({ senderId: viewerId, conversationId: member.conversationId, addingRepeat: body.repeat !== 'none' });

  const profile = (await getProfiles(token, [viewerId])).get(String(viewerId));
  const row = await Scheduled.create({
    conversationId: member.conversationId,
    topicId: topic._id,
    senderId: String(viewerId),
    text: body.text,
    sendAt,
    timezone: body.timezone,
    repeat: body.repeat,
    ...anchorOf(sendAt, body.timezone),
    sender: { displayName: profile?.displayName ?? null, username: profile?.username ?? null, avatarUrl: profile?.avatarUrl ?? null },
    clientScheduleId: body.clientScheduleId,
  });
  await assertStillWithinLimits(row);
  tell(row.toObject(), 'scheduled.created');
  return { view: toScheduledView(row.toObject()), created: true };
};

/** My active scheduled messages in this chat, soonest first, with the limits for the counter. */
export const listScheduled = async ({ conversationId, viewerId }) => {
  const member = await requireMember(conversationId, viewerId);
  const rows = await Scheduled.find({ conversationId: member.conversationId, senderId: String(viewerId), status: 'active' })
    .sort({ sendAt: 1 })
    .lean();
  return {
    scheduled: rows.map(toScheduledView),
    counts: { active: rows.length, repeating: rows.filter((r) => r.repeat !== 'none').length },
    limits: { perChat: MAX_PER_CHAT, repeatingPerChat: MAX_REPEATING_PER_CHAT, perPerson: MAX_PER_PERSON },
  };
};

const loadMine = async (conversationId, scheduledId, viewerId) => {
  const member = await requireMember(conversationId, viewerId);
  if (!mongoose.isValidObjectId(scheduledId)) throw notFound();
  const row = await Scheduled.findOne({ _id: scheduledId, conversationId: member.conversationId, senderId: String(viewerId) }).lean();
  if (!row) throw notFound();
  if (row.status !== 'active') throw new ApiError(409, 'Already sent or cancelled', { status: row.status }, 'SCHEDULED_NOT_ACTIVE');
  return { row, member };
};

/** Edit text, time, timezone or repeat. Only what has not been sent changes. */
export const updateScheduled = async ({ conversationId, scheduledId, viewerId, body }) => {
  const { row } = await loadMine(conversationId, scheduledId, viewerId);
  const set = {};
  if (body.text !== undefined) set.text = body.text;
  const timezone = body.timezone ?? row.timezone;
  if (body.sendAt !== undefined || body.timezone !== undefined) {
    const sendAt = body.sendAt !== undefined ? checkTime(body.sendAt, timezone) : checkTime(row.sendAt, timezone);
    Object.assign(set, { sendAt, timezone, ...anchorOf(sendAt, timezone) });
  }
  if (body.repeat !== undefined) {
    if (body.repeat !== 'none' && row.repeat === 'none') {
      await assertWithinLimits({ senderId: viewerId, conversationId: row.conversationId, addingRepeat: true, exceptId: row._id });
    }
    set.repeat = body.repeat;
    if (!set.localTime) Object.assign(set, anchorOf(row.sendAt, timezone));
  }
  const updated = await Scheduled.findOneAndUpdate({ _id: row._id, status: 'active' }, { $set: set }, { new: true }).lean();
  if (!updated) throw new ApiError(409, 'Already sent or cancelled', undefined, 'SCHEDULED_NOT_ACTIVE');
  tell(updated, 'scheduled.updated');
  return toScheduledView(updated);
};

/** "Stop repeating": the next one still goes, then it is done. */
export const stopRepeating = async ({ conversationId, scheduledId, viewerId }) => {
  const { row } = await loadMine(conversationId, scheduledId, viewerId);
  if (row.repeat === 'none') return toScheduledView(row);
  const updated = await Scheduled.findOneAndUpdate({ _id: row._id, status: 'active' }, { $set: { repeat: 'none' } }, { new: true }).lean();
  tell(updated, 'scheduled.updated');
  return toScheduledView(updated);
};

export const cancelScheduled = async ({ conversationId, scheduledId, viewerId }) => {
  const { row } = await loadMine(conversationId, scheduledId, viewerId);
  const updated = await Scheduled.findOneAndUpdate(
    { _id: row._id, status: 'active' },
    { $set: { status: 'cancelled', cancelReason: 'CANCELLED', lockedUntil: null } },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(409, 'Already sent or cancelled', undefined, 'SCHEDULED_NOT_ACTIVE');
  tell(updated, 'scheduled.cancelled', { reason: 'CANCELLED' });
  return toScheduledView(updated);
};

// --- the worker ---------------------------------------------------------------

/** Sends one due schedule. Refused sends cancel it; outages retry in two minutes. */
const sendDue = async (job) => {
  const now = new Date();
  try {
    const { view } = await sendMessage({
      conversationId: String(job.conversationId),
      viewerId: job.senderId,
      token: null,
      // One key per occurrence: a send that raced a crash is not sent twice.
      body: { text: job.text, topicId: String(job.topicId), clientMessageId: `sched:${job._id}:${job.sentCount}` },
      actor: { userId: job.senderId, ...job.sender },
    });
    const next = job.repeat === 'none' ? null : nextOccurrence({ localTime: job.localTime, weekday: job.weekday, repeat: job.repeat, tz: job.timezone, after: now });
    const updated = await Scheduled.findOneAndUpdate(
      { _id: job._id },
      {
        $set: { lastSentAt: now, lastMessageId: view.id, lockedUntil: null, ...(next ? { sendAt: next } : { status: 'done' }) },
        $inc: { sentCount: 1 },
      },
      { new: true }
    ).lean();
    tell(updated, 'scheduled.sent', { messageId: view.id });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode >= 400 && error.statusCode < 500) {
      const reason = error.code ?? 'REFUSED';
      const updated = await Scheduled.findOneAndUpdate(
        { _id: job._id },
        { $set: { status: 'cancelled', cancelReason: reason, lockedUntil: null } },
        { new: true }
      ).lean();
      tell(updated, 'scheduled.cancelled', { reason });
      return;
    }
    logger.warn(`Scheduled ${job._id} failed, retrying later:`, error.message);
    await Scheduled.updateOne({ _id: job._id }, { $set: { lockedUntil: new Date(Date.now() + 2 * 60 * 1000) } });
  }
};

/** One pass: claims and sends what is due (late ones too, once). */
export const runDueScheduled = async () => {
  let sent = 0;
  for (; sent < 100; sent++) {
    const now = new Date();
    const job = await Scheduled.findOneAndUpdate(
      { status: 'active', sendAt: { $lte: now }, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { lockedUntil: new Date(now.getTime() + 60 * 1000) } },
      { sort: { sendAt: 1 }, new: true }
    ).lean();
    if (!job) break;
    await sendDue(job);
  }
  return sent;
};

let timer = null;
let running = false;
export const startScheduler = () => {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runDueScheduled();
    } catch (error) {
      logger.warn('Scheduler pass failed:', error.message);
    } finally {
      running = false;
    }
  }, env.chat.schedulerTickMs);
  timer.unref();
};
