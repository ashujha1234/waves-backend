import mongoose from 'mongoose';

import { Conversation } from '../models/conversation.model.js';
import { Member } from '../models/member.model.js';
import { Message } from '../models/message.model.js';
import { SupportAgent } from '../models/supportAgent.model.js';
import { GENERAL_TOPIC_NAME, Topic } from '../models/topic.model.js';
import { emitToUsers } from '../socket/index.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';
import { publicUrl } from '../utils/storage.js';
import { partsIn, zonedToUtc } from '../utils/zonedTime.js';
import { conversationUpdated } from './events.js';
import { toMessageView } from './messages.js';
import { CHAT_NOTIFICATION_TYPES, notify } from './notification.client.js';
import { createChatTicket, getProfiles, listUserTickets, updateChatTicket } from './userService.client.js';

/**
 * Chat with support (25 Oct 2026).
 *
 * One `support` conversation per user, between the user and the support team
 * (accounts with role admin). It rides on everything chat already does —
 * messages, photos, ticks, typing, push — and adds a ticket lifecycle:
 *
 *   new → open (first message: an SP- ticket in user-service)
 *       → in_progress (support replied) ⇄ waiting_on_user (support asked)
 *       → resolved (support closed it; the user can rate, and for 7 days
 *         can press "Reopen") → closed (7 days after resolved).
 *       A message after resolved or closed starts a NEW ticket in the same
 *       thread — a new question never lands on the old ticket by accident.
 *
 * Live when support hours are on (9am–9pm, Asia/Kolkata) AND an agent is
 * Available; otherwise the user sees Away and a one-line "we'll reply by
 * 9:30 AM" notice, and the message simply waits — the same thread either way.
 * Messages from support show as "Chum Support", never the agent's own name.
 */

export const SUPPORT_NAME = process.env.SUPPORT_NAME || 'Chum Support';
/**
 * The one sender id every console reply uses, so no admin's own user id ever
 * reaches the app (senderId, replies, inbox preview, "seen by", pushes). Which
 * admin wrote it is kept on the message as supportAuthorId (console only).
 * 24 hex like a user id, and no account has it.
 */
export const SUPPORT_SENDER_ID = process.env.SUPPORT_SENDER_ID || 'c0ffee000000000000000000';
/** App agent inbox switched off (console only): stop seating app agents in new chats. */
const agentAppOn = () => process.env.SUPPORT_AGENT_APP !== 'false';
const TZ = process.env.SUPPORT_TZ || 'Asia/Kolkata';
const OPEN_HOUR = Number(process.env.SUPPORT_OPEN_HOUR || 9);
const CLOSE_HOUR = Number(process.env.SUPPORT_CLOSE_HOUR || 21);

const DAY = 24 * 60 * 60 * 1000;
const REOPEN_WINDOW_MS = 7 * DAY;
const WAITING_REMINDER_MS = 48 * 60 * 60 * 1000;
const WAITING_AUTO_RESOLVE_MS = 7 * DAY;
const AWAY_NOTICE_GAP_MS = 6 * 60 * 60 * 1000;

/** "Pick one to start" — label shown, ticket topic stored. */
export const SUPPORT_CHIPS = [
  { label: 'Refund not received', topic: 'refunds_cancellations' },
  { label: 'Payment failed', topic: 'payments' },
  { label: 'Report a hotspot', topic: 'hotspots' },
  { label: 'Account access', topic: 'account' },
  { label: 'Something else', topic: 'other' },
];

const OPEN_STATES = ['open', 'in_progress', 'waiting_on_user'];

// --- hours and availability ---------------------------------------------------

export const hoursState = (now = new Date()) => {
  const p = partsIn(now, TZ);
  const open = p.hour >= OPEN_HOUR && p.hour < CLOSE_HOUR;
  let nextOpenAt = null;
  if (!open) {
    let opening = zonedToUtc({ year: p.year, month: p.month, day: p.day, hour: OPEN_HOUR, minute: 0 }, TZ);
    if (opening <= now) opening = new Date(opening.getTime() + DAY);
    nextOpenAt = opening;
  }
  return {
    open,
    nextOpenAt,
    hours: { open: `${String(OPEN_HOUR).padStart(2, '0')}:00`, close: `${String(CLOSE_HOUR).padStart(2, '0')}:00`, timeZone: TZ },
  };
};

const agentsAvailable = async () => Boolean(await SupportAgent.exists({ available: true }));

export const onlineState = async (now = new Date()) => {
  const hours = hoursState(now);
  const available = hours.open && (await agentsAvailable());
  return { ...hours, online: available };
};

const supportCard = () => ({ userId: null, displayName: SUPPORT_NAME, avatarUrl: null, hidden: false, role: 'support' });

/** Replace agents' own names with "Chum Support" on a sender map (role admin seats). */
export const maskAgents = (senders) => {
  for (const [id, card] of senders) {
    if (card?.role === 'admin') senders.set(id, { ...supportCard(), userId: id });
  }
  return senders;
};

// --- the thread ----------------------------------------------------------------

const generalTopicId = async (conversationId) =>
  (await Topic.findOne({ conversationId, isGeneral: true }).select('_id').lean())?._id;

const memberIdsOf = async (conversationId) =>
  (await Member.find({ conversationId, leftAt: null }).select('userId').lean()).map((m) => m.userId);

/** A grey line in the thread ("Ticket SP-2291 opened", "Resolved"…). */
const systemLine = async (conversationId, type, data = {}, at = null) => {
  const topicId = await generalTopicId(conversationId);
  const message = (
    await Message.create({
      conversationId,
      topicId,
      senderId: null,
      kind: 'system',
      text: '',
      system: { type, data },
      // "Joined" sits just above the reply that caused it.
      ...(at ? { createdAt: at, updatedAt: at } : {}),
    })
  ).toObject();
  const ids = await memberIdsOf(conversationId);
  emitToUsers(ids, 'message.new', { conversationId: String(conversationId), message: toMessageView(message, null) });
  return message;
};

const agentIds = async () => (await SupportAgent.find().select('userId').lean()).map((a) => a.userId);

/** Seats for every agent that does not have one yet (agents read and write as members). */
const seatAgents = async (conversationIds, ids) => {
  if (!agentAppOn()) return;
  const rows = [];
  for (const conversationId of conversationIds) {
    for (const userId of ids) rows.push({ conversationId, userId, kind: 'support', role: 'admin' });
  }
  if (!rows.length) return;
  try {
    await Member.insertMany(rows, { ordered: false });
  } catch (error) {
    // Seats that already exist: the unique index refuses them, the rest go in.
    if (error?.code !== 11000 && !error?.writeErrors) throw error;
  }
};

/** The user's support chat, created on first open with a greeting. */
export const openForUser = async (userId) => {
  let conversation = await Conversation.findOne({ kind: 'support', 'support.userId': String(userId) }).lean();
  if (!conversation) {
    try {
      const created = await Conversation.create({
        kind: 'support',
        title: SUPPORT_NAME,
        createdBy: String(userId),
        memberCount: 1,
        support: { userId: String(userId), status: 'new' },
      });
      const agents = await agentIds();
      await Promise.all([
        Topic.create({ conversationId: created._id, name: GENERAL_TOPIC_NAME, isGeneral: true, order: 0, createdBy: String(userId) }),
        Member.create({ conversationId: created._id, userId: String(userId), kind: 'support', role: 'member' }),
      ]);
      await seatAgents([created._id], agents);
      await Conversation.updateOne({ _id: created._id }, { $set: { memberCount: 1 + agents.length } });
      await systemLine(created._id, 'support_greeting', { name: SUPPORT_NAME });
    } catch (error) {
      if (error?.code !== 11000) throw error; // a second tap made it first
    }
    conversation = await Conversation.findOne({ kind: 'support', 'support.userId': String(userId) }).lean();
  }
  return conversation;
};

const replyEta = (state) =>
  state.online
    ? 'usually replies in a few minutes'
    : state.nextOpenAt
      ? `back at ${String(OPEN_HOUR).padStart(2, '0')}:00`
      : 'will reply soon';

/** What the Help & support row and the chat header print. */
export const statusView = async (conversation, viewerId) => {
  const state = await onlineState();
  const s = conversation?.support ?? null;
  const member = conversation ? await Member.findOne({ conversationId: conversation._id, userId: String(viewerId) }).lean() : null;
  const canRate = Boolean(s && ['resolved', 'closed'].includes(s.status) && s.ticketRef && s.rating?.ticketRef !== s.ticketRef);
  return {
    name: SUPPORT_NAME,
    online: state.online,
    replyEta: replyEta(state),
    hours: state.hours,
    nextOpenAt: state.nextOpenAt,
    chips: SUPPORT_CHIPS.map((c) => c.label),
    conversationId: conversation ? String(conversation._id) : null,
    unread: member?.unreadCount ?? 0,
    ticket: s?.ticketRef ? { ref: s.ticketRef, status: s.status, openedAt: s.ticketOpenedAt, resolvedAt: s.resolvedAt } : null,
    status: s?.status ?? 'new',
    canRate,
    // "Reopen SP-…" button: only for a resolved ticket, within 7 days.
    canReopen: Boolean(
      s && s.status === 'resolved' && s.ticketRef && s.resolvedAt && Date.now() - new Date(s.resolvedAt) <= REOPEN_WINDOW_MS
    ),
    rating: s?.rating ?? null,
  };
};

// --- status changes ------------------------------------------------------------

const STATUS_LINES = {
  waiting_on_user: 'support_waiting',
  resolved: 'support_resolved',
  closed: 'support_closed',
};

const setStatus = async (conversation, to, by, { line = true, extra = {} } = {}) => {
  const now = new Date();
  const set = { 'support.status': to, ...extra };
  if (to === 'waiting_on_user') Object.assign(set, { 'support.waitingSince': now, 'support.reminderSentAt': null });
  if (to === 'resolved') Object.assign(set, { 'support.resolvedAt': now, 'support.waitingSince': null });
  if (to === 'closed') set['support.closedAt'] = now;
  if (to === 'in_progress') Object.assign(set, { 'support.waitingSince': null, 'support.resolvedAt': null });
  await Conversation.updateOne({ _id: conversation._id }, { $set: set });
  if (conversation.support?.ticketRef) updateChatTicket(conversation.support.ticketRef, { status: to === 'new' ? 'open' : to, by });
  if (line && STATUS_LINES[to]) await systemLine(conversation._id, STATUS_LINES[to], { ref: conversation.support?.ticketRef ?? null });
  const ids = await memberIdsOf(conversation._id);
  emitToUsers(ids, 'support.updated', { conversationId: String(conversation._id), status: to });
  conversationUpdated(ids, conversation._id, 'support');
};

const topicFromText = (text) => SUPPORT_CHIPS.find((c) => c.label.toLowerCase() === String(text ?? '').trim().toLowerCase())?.topic;

/**
 * Called by sendMessage after a message lands in a support chat. Moves the
 * ticket along: a user's message opens / reopens it; support's first reply
 * marks it in progress. Never throws into the send — the message is already
 * saved and delivered.
 */
export const afterSupportMessage = async ({ conversationId, message, viewerId }) => {
  try {
    const conversation = await Conversation.findById(conversationId).lean();
    if (!conversation?.support) return;
    const s = conversation.support;
    const now = new Date();
    const isUser = String(viewerId) === String(s.userId);

    if (isUser) {
      // A message after the ticket was resolved is a new issue: a new ticket in
      // the same thread. Going back to the old one is the explicit "Reopen"
      // button (POST /chat/support/reopen), never a side effect of typing.
      // Claim the "new ticket" slot atomically: only the request that still
      // sees the state we read wins. Parallel first messages lose the claim
      // and are treated as follow-ups, so a burst opens exactly one ticket.
      // An open chat with no ref is either mid-claim (fresh ticketOpenedAt) or
      // a ticket that failed to create earlier (retry after 30s).
      const openedAt = s.ticketOpenedAt ? new Date(s.ticketOpenedAt) : null;
      const claimInFlight = s.status === 'open' && openedAt && now - openedAt < 30_000;
      const wantsNewTicket = ['new', 'resolved', 'closed'].includes(s.status) || (!s.ticketRef && !claimInFlight);
      const claimed = wantsNewTicket
        ? await Conversation.findOneAndUpdate(
            {
              _id: conversationId,
              'support.status': s.status,
              'support.ticketRef': s.ticketRef ?? null,
              'support.ticketOpenedAt': s.ticketOpenedAt ?? null,
            },
            { $set: { 'support.status': 'open', 'support.ticketRef': null, 'support.ticketOpenedAt': now } },
            { new: true, projection: { _id: 1 } }
          ).lean()
        : null;
      if (claimed) {
        if (s.ticketRef && s.status === 'resolved') updateChatTicket(s.ticketRef, { status: 'closed', by: 'system' });
        let ticket = null;
        try {
          ticket = await createChatTicket({
            userId: s.userId,
            conversationId: String(conversationId),
            message: message.text || '[attachment]',
            topic: topicFromText(message.text),
          });
        } catch (error) {
          logger.warn('Support ticket not created:', error.message);
        }
        await Conversation.updateOne(
          { _id: conversationId },
          {
            $set: {
              'support.status': 'open',
              'support.ticketRef': ticket?.ref ?? null,
              'support.ticketId': ticket?.id ?? null,
              'support.ticketOpenedAt': now,
              'support.firstResponseAt': null,
              'support.waitingSince': null,
              'support.reminderSentAt': null,
              'support.resolvedAt': null,
              'support.closedAt': null,
              'support.lastUserMessageAt': now,
            },
          }
        );
        if (ticket?.ref) await systemLine(conversationId, 'support_ticket_opened', { ref: ticket.ref });
        const ids = await memberIdsOf(conversationId);
        emitToUsers(ids, 'support.updated', { conversationId: String(conversationId), status: 'open', ticketRef: ticket?.ref ?? null });
      } else {
        await Conversation.updateOne({ _id: conversationId }, { $set: { 'support.lastUserMessageAt': now } });
        if (s.status === 'waiting_on_user') {
          await setStatus(conversation, 'in_progress', viewerId, { line: false });
        }
      }

      const state = await onlineState(now);
      const lastNotice = s.awayNoticeAt ? new Date(s.awayNoticeAt) : null;
      if (!state.online && (!lastNotice || now - lastNotice > AWAY_NOTICE_GAP_MS)) {
        await Conversation.updateOne({ _id: conversationId }, { $set: { 'support.awayNoticeAt': now } });
        await systemLine(conversationId, 'support_away', {
          name: SUPPORT_NAME,
          nextOpenAt: state.nextOpenAt,
          hours: state.hours,
        });
      }
      return;
    }

    // Support replied.
    const set = { 'support.lastAgentMessageAt': now };
    if (!s.firstResponseAt) set['support.firstResponseAt'] = now;
    await Conversation.updateOne({ _id: conversationId }, { $set: set });
    if (!s.firstResponseAt && OPEN_STATES.includes(s.status)) {
      const before = message.createdAt ? new Date(new Date(message.createdAt).getTime() - 1) : null;
      await systemLine(conversationId, 'support_joined', { name: SUPPORT_NAME }, before);
    }
    if (s.status === 'open' || s.status === 'new') await setStatus(conversation, 'in_progress', viewerId, { line: false });
  } catch (error) {
    logger.warn('Support bookkeeping failed:', error.message);
  }
};

// --- the user's side -------------------------------------------------------------

/** The user's "Reopen SP-…" button: the resolved ticket goes back to in progress. */
export const reopenSupport = async ({ userId }) => {
  const conversation = await Conversation.findOne({ kind: 'support', 'support.userId': String(userId) }).lean();
  const s = conversation?.support;
  if (!s || s.status !== 'resolved' || !s.ticketRef) {
    throw new ApiError(409, 'There is no resolved ticket to reopen', undefined, 'SUPPORT_NOT_RESOLVED');
  }
  if (!s.resolvedAt || Date.now() - new Date(s.resolvedAt) > REOPEN_WINDOW_MS) {
    throw new ApiError(409, 'This ticket is too old to reopen. Start a new one instead.', undefined, 'SUPPORT_REOPEN_EXPIRED');
  }
  await setStatus(conversation, 'in_progress', userId, { line: false });
  await systemLine(conversation._id, 'support_reopened', { ref: s.ticketRef });
  return Conversation.findById(conversation._id).lean();
};

export const rateSupport = async ({ userId, stars, comment }) => {
  const conversation = await Conversation.findOne({ kind: 'support', 'support.userId': String(userId) }).lean();
  const s = conversation?.support;
  if (!s || !['resolved', 'closed'].includes(s.status) || !s.ticketRef) {
    throw new ApiError(409, 'There is no resolved chat to rate', undefined, 'SUPPORT_NOT_RESOLVED');
  }
  // One rating per ticket — enforced here, not only by the app's canRate.
  if (s.rating?.ticketRef === s.ticketRef) {
    throw new ApiError(409, 'You already rated this chat', { stars: s.rating.stars }, 'SUPPORT_ALREADY_RATED');
  }
  const rating = { stars, comment: comment ?? null, at: new Date(), ticketRef: s.ticketRef };
  await Conversation.updateOne({ _id: conversation._id }, { $set: { 'support.rating': rating } });
  updateChatTicket(s.ticketRef, { rating: { stars, comment } });
  await systemLine(conversation._id, 'support_rated', { stars, ref: s.ticketRef });
  return rating;
};

// --- the agent's side ------------------------------------------------------------

/** Every admin who opens the inbox becomes an agent with a seat in every support chat. */
export const ensureAgent = async (userId) => {
  const existing = await SupportAgent.findOne({ userId: String(userId) }).lean();
  if (!existing) await SupportAgent.create({ userId: String(userId), available: false });
  const all = await Conversation.find({ kind: 'support' }).select('_id').lean();
  const seated = new Set(
    (await Member.find({ userId: String(userId), kind: 'support' }).select('conversationId').lean()).map((m) => String(m.conversationId))
  );
  await seatAgents(
    all.filter((c) => !seated.has(String(c._id))).map((c) => c._id),
    [String(userId)]
  );
  return SupportAgent.findOne({ userId: String(userId) }).lean();
};

export const setAvailability = async (userId, available) => {
  await ensureAgent(userId);
  await SupportAgent.updateOne({ userId: String(userId) }, { $set: { available: Boolean(available) } });
  return SupportAgent.findOne({ userId: String(userId) }).lean();
};

const TABS = {
  new: { 'support.status': 'open', 'support.firstResponseAt': null },
  active: { 'support.status': { $in: ['open', 'in_progress'] } },
  waiting: { 'support.status': 'waiting_on_user' },
  resolved: { 'support.status': { $in: ['resolved', 'closed'] } },
  all: { 'support.status': { $ne: 'new' } },
};
export const INBOX_TABS = Object.keys(TABS);

export const agentInbox = async ({ agentId, token, tab = 'active', limit = 30, before }) => {
  await ensureAgent(agentId);
  const filter = { kind: 'support', ...TABS[tab] };
  if (before) filter.lastMessageAt = { $lt: new Date(before) };
  const [conversations, counts] = await Promise.all([
    Conversation.find(filter).sort({ lastMessageAt: -1, _id: -1 }).limit(limit + 1).lean(),
    Promise.all(INBOX_TABS.map(async (key) => [key, await Conversation.countDocuments({ kind: 'support', ...TABS[key] })])),
  ]);
  const page = conversations.slice(0, limit);
  const [members, profiles] = await Promise.all([
    Member.find({ userId: String(agentId), conversationId: { $in: page.map((c) => c._id) } }).lean(),
    getProfiles(token, page.map((c) => c.support.userId)),
  ]);
  const unread = new Map(members.map((m) => [String(m.conversationId), m.unreadCount ?? 0]));
  const rows = page.map((c) => {
    const p = profiles.get(String(c.support.userId));
    const s = c.support;
    const awaiting = s.lastUserMessageAt && (!s.lastAgentMessageAt || new Date(s.lastUserMessageAt) > new Date(s.lastAgentMessageAt));
    return {
      conversationId: String(c._id),
      user: {
        userId: s.userId,
        displayName: p?.displayName ?? p?.fullName ?? null,
        username: p?.username ?? null,
        avatarUrl: p?.avatarUrl ?? null,
      },
      ticket: { ref: s.ticketRef, status: s.status, openedAt: s.ticketOpenedAt, firstResponseAt: s.firstResponseAt },
      lastMessage: c.lastMessage ?? null,
      lastMessageAt: c.lastMessageAt,
      unread: unread.get(String(c._id)) ?? 0,
      awaitingReplySince: awaiting ? s.lastUserMessageAt : null,
      rating: s.rating ?? null,
    };
  });
  return {
    rows,
    counts: Object.fromEntries(counts),
    nextBefore: conversations.length > limit ? page[page.length - 1].lastMessageAt : null,
  };
};

const loadForAgent = async (conversationId) => {
  if (!mongoose.isValidObjectId(conversationId)) throw new ApiError(404, 'Conversation not found', undefined, 'NOT_FOUND');
  const conversation = await Conversation.findOne({ _id: conversationId, kind: 'support' }).lean();
  if (!conversation) throw new ApiError(404, 'Conversation not found', undefined, 'NOT_FOUND');
  return conversation;
};

export const AGENT_STATUSES = ['in_progress', 'waiting_on_user', 'resolved'];

export const agentSetStatus = async ({ agentId, conversationId, status }) => {
  await ensureAgent(agentId);
  const conversation = await loadForAgent(conversationId);
  if (!conversation.support.ticketRef || conversation.support.status === 'new') {
    throw new ApiError(409, 'This chat has no ticket yet', undefined, 'SUPPORT_NO_TICKET');
  }
  if (conversation.support.status !== status) await setStatus(conversation, status, agentId);
  const fresh = await Conversation.findById(conversation._id).lean();
  if (status === 'resolved' || status === 'waiting_on_user') {
    notify({
      userId: fresh.support.userId,
      type: CHAT_NOTIFICATION_TYPES.newMessage,
      actor: { userId: null, displayName: SUPPORT_NAME },
      subject: {
        kind: 'conversation',
        id: String(fresh._id),
        preview: status === 'resolved' ? `${SUPPORT_NAME} marked your chat as resolved` : `${SUPPORT_NAME} is waiting for your reply`,
      },
      deepLink: '/support/chat',
      groupKey: `chat:${fresh._id}`,
    });
  }
  return fresh.support;
};

export const agentContext = async ({ agentId, conversationId, token }) => {
  await ensureAgent(agentId);
  const conversation = await loadForAgent(conversationId);
  const userId = conversation.support.userId;
  const [profiles, tickets] = await Promise.all([
    getProfiles(token, [userId]),
    listUserTickets(userId).catch(() => []),
  ]);
  const p = profiles.get(String(userId)) ?? null;
  return {
    conversationId: String(conversation._id),
    support: conversation.support,
    user: p
      ? {
          userId,
          displayName: p.displayName ?? p.fullName ?? null,
          username: p.username ?? null,
          avatarUrl: p.avatarUrl ?? null,
          city: p.location?.city ?? null,
          identityVerified: p.identityVerified ?? null,
          memberSince: p.createdAt ?? null,
        }
      : { userId },
    tickets,
  };
};

// --- the sweeper -------------------------------------------------------------------

/**
 * Every 10 minutes: remind a user who has not answered support in 48 h,
 * resolve one silent for 7 days, close chats resolved 7 days ago.
 */
export const sweepSupport = async (now = new Date()) => {
  const remind = await Conversation.find({
    kind: 'support',
    'support.status': 'waiting_on_user',
    'support.reminderSentAt': null,
    'support.waitingSince': { $lte: new Date(now - WAITING_REMINDER_MS) },
  }).lean();
  for (const c of remind) {
    // eslint-disable-next-line no-await-in-loop -- a handful per sweep
    await Conversation.updateOne({ _id: c._id }, { $set: { 'support.reminderSentAt': now } });
    notify({
      userId: c.support.userId,
      type: CHAT_NOTIFICATION_TYPES.newMessage,
      actor: { userId: null, displayName: SUPPORT_NAME },
      subject: { kind: 'conversation', id: String(c._id), preview: `${SUPPORT_NAME} is still waiting for your reply` },
      deepLink: '/support/chat',
      groupKey: `chat:${c._id}`,
    });
  }

  const silent = await Conversation.find({
    kind: 'support',
    'support.status': 'waiting_on_user',
    'support.waitingSince': { $lte: new Date(now - WAITING_AUTO_RESOLVE_MS) },
  }).lean();
  // eslint-disable-next-line no-await-in-loop
  for (const c of silent) await setStatus(c, 'resolved', 'system');

  const stale = await Conversation.find({
    kind: 'support',
    'support.status': 'resolved',
    'support.resolvedAt': { $lte: new Date(now - REOPEN_WINDOW_MS) },
  }).lean();
  // eslint-disable-next-line no-await-in-loop
  for (const c of stale) await setStatus(c, 'closed', 'system');

  return { reminded: remind.length, autoResolved: silent.length, closed: stale.length };
};

let sweepTimer = null;
export const startSupportSweeper = () => {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => sweepSupport().catch((e) => logger.warn('Support sweep failed:', e.message)), 10 * 60 * 1000);
  sweepTimer.unref?.();
};

/**
 * AD-4: a console admin writes to a user (e.g. "Message host" on a hotspot).
 * The message lands in the user's own support chat, signed "Chum Support",
 * opening that chat if it never existed. Only the sending admin gets a seat
 * in this one chat (role admin, so the send is masked as support); they are
 * not made an inbox agent. The usual push / unread / ticket bookkeeping runs
 * through sendMessage.
 */
export const adminMessageToUser = async ({ userId, adminId, text, clientMessageId }) => {
  const conversation = await openForUser(userId);
  // One shared support seat, not the admin's own (their id would reach the app).
  await Member.updateOne(
    { conversationId: conversation._id, userId: SUPPORT_SENDER_ID },
    { $setOnInsert: { conversationId: conversation._id, userId: SUPPORT_SENDER_ID, kind: 'support', role: 'admin' } },
    { upsert: true }
  );
  await Conversation.updateOne(
    { _id: conversation._id },
    { $set: { memberCount: await Member.countDocuments({ conversationId: conversation._id, leftAt: null }) } }
  );
  const { sendMessage } = await import('./messages.js');
  const { view } = await sendMessage({
    conversationId: String(conversation._id),
    viewerId: SUPPORT_SENDER_ID,
    token: null,
    body: { text, clientMessageId },
    actor: { userId: SUPPORT_SENDER_ID, displayName: SUPPORT_NAME, username: null, avatarUrl: null },
    supportAuthorId: String(adminId),
  });
  return { conversationId: String(conversation._id), messageId: view?.id ?? view?._id ?? null };
};

// --- AD-14 console (support dashboard) ----------------------------------------------
// The console reads and moves a chat ticket without seating the admin in every
// support chat (ensureAgent is for the app's agent inbox only).

/**
 * One support chat's messages for the console: the user's, support's and the
 * system lines, oldest first. `since` / `until` cut it to one ticket's time.
 */
export const consoleThread = async ({ conversationId, since, until, limit = 200 }) => {
  const conversation = await loadForAgent(conversationId);
  const userId = String(conversation.support.userId);
  const createdAt = {};
  if (since) createdAt.$gte = new Date(since);
  if (until) createdAt.$lte = new Date(until);
  const rows = await Message.find({ conversationId: conversation._id, ...(since || until ? { createdAt } : {}) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(Math.min(Math.max(Number(limit) || 200, 1), 500))
    .lean();
  const messages = rows.reverse().map((m) => ({
    id: String(m._id),
    from: m.kind === 'system' ? 'system' : String(m.senderId) === userId ? 'user' : 'agent',
    // Which admin wrote it stays in the console (the user only sees "Chum Support").
    authorId: m.kind === 'system' || String(m.senderId) === userId ? null : (m.supportAuthorId ?? (m.senderId === SUPPORT_SENDER_ID ? null : m.senderId)),
    text: m.text ?? '',
    kind: m.kind,
    system: m.kind === 'system' ? m.system ?? null : null,
    // url / thumbnailUrl so the console can open what the user sent (same links the app gets).
    attachments: (m.attachments ?? []).map((a) => ({
      kind: a.kind,
      name: a.name ?? null,
      mimeType: a.mimeType,
      url: publicUrl(a.key),
      thumbnailUrl: publicUrl(a.thumbnailKey),
    })),
    at: m.createdAt,
  }));
  return { conversationId: String(conversation._id), userId, support: conversation.support, messages, truncated: rows.length >= limit };
};

/** Move a chat ticket from the console: same lines and pushes as the app's agent inbox. */
export const consoleSetStatus = async ({ adminId, conversationId, status }) => {
  if (!['in_progress', 'waiting_on_user', 'resolved'].includes(status)) {
    throw new ApiError(400, 'status must be in_progress, waiting_on_user or resolved', undefined, 'VALIDATION_FAILED');
  }
  const conversation = await loadForAgent(conversationId);
  if (!conversation.support.ticketRef || conversation.support.status === 'new') {
    throw new ApiError(409, 'This chat has no ticket yet', undefined, 'SUPPORT_NO_TICKET');
  }
  if (conversation.support.status !== status) await setStatus(conversation, status, adminId);
  const fresh = await Conversation.findById(conversation._id).lean();
  if (status === 'resolved' || status === 'waiting_on_user') {
    notify({
      userId: fresh.support.userId,
      type: CHAT_NOTIFICATION_TYPES.newMessage,
      actor: { userId: null, displayName: SUPPORT_NAME },
      subject: {
        kind: 'conversation',
        id: String(fresh._id),
        preview: status === 'resolved' ? `${SUPPORT_NAME} marked your chat as resolved` : `${SUPPORT_NAME} is waiting for your reply`,
      },
      deepLink: '/support/chat',
      groupKey: `chat:${fresh._id}`,
    });
  }
  return fresh.support;
};

/** First-reply times and ratings for the console tiles. since = start of the window. */
export const consoleSupportStats = async ({ since }) => {
  const from = since ? new Date(since) : new Date(Date.now() - 7 * 86_400_000);
  const rows = await Conversation.find({ kind: 'support', 'support.ticketOpenedAt': { $gte: from } })
    .select('support.ticketOpenedAt support.firstResponseAt support.rating support.status')
    .lean();
  const waits = rows
    .filter((c) => c.support.firstResponseAt)
    .map((c) => (new Date(c.support.firstResponseAt) - new Date(c.support.ticketOpenedAt)) / 60_000)
    .filter((m) => m >= 0)
    .sort((a, b) => a - b);
  const median = waits.length ? waits[Math.floor(waits.length / 2)] : null;
  const rated = await Conversation.find({ kind: 'support', 'support.rating.at': { $gte: from } }).select('support.rating').lean();
  const stars = rated.map((c) => c.support.rating?.stars).filter((s) => Number.isFinite(s));
  const online = await onlineState();
  return {
    since: from,
    ticketsOpened: rows.length,
    answered: waits.length,
    firstReplyMinutesMedian: median === null ? null : Math.round(median),
    ratings: stars.length,
    satisfaction: stars.length ? Math.round((stars.reduce((a, b) => a + b, 0) / stars.length) * 10) / 10 : null,
    online: online.online,
    hours: online.hours,
  };
};
