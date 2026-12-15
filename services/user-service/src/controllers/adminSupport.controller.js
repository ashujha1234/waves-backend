import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { auditReq } from '../middlewares/adminAudit.js';
import { AccountModeration, hostingSuspendedNow } from '../models/moderation.model.js';
import { Profile } from '../models/profile.model.js';
import { REPORT_CATEGORIES, SUPPORT_TOPICS, SupportTicket } from '../models/support.model.js';
import {
  getAuthAccount,
  getSupportChatStats,
  getSupportThread,
  getUserPayments,
  sendSupportMessage,
  setSupportChatStatus,
} from '../services/adminUsers.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl, buildSignedUrl } from '../utils/storage.js';

/**
 * AD-14 Support — the console's ticket queue. One list for all three ways a
 * user reaches support (SupportTicket): Chat with support (kind chat; the
 * messages live in the user's support chat in chat-service), Email us (kind
 * email) and Report a problem (kind report, now also "Report" on someone's
 * profile with `reportedUserId`).
 *
 * Status in the console: Open (open, in_progress) · Waiting on user
 * (waiting_on_user) · Solved (resolved, closed).
 *
 * A reply always reaches the user in their Help & support chat, signed "Chum
 * Support" (with "About SP-…" for an Email / Report ticket); a chat ticket
 * moves through chat-service so the user sees the same lines and pushes as
 * from the app's agent inbox. Which admin wrote stays in the console.
 */

const TABS = { open: ['open', 'in_progress'], waiting: ['waiting_on_user'], solved: ['resolved', 'closed'] };
const CONSOLE_STATUS = { open: 'Open', in_progress: 'Open', waiting_on_user: 'Waiting on user', resolved: 'Solved', closed: 'Solved' };
const CHANNEL_LABEL = { chat: 'Chat', email: 'Email', report: 'Report a problem' };
const PRIORITIES = ['high', 'medium', 'low'];
const OVERDUE_MS = 4 * 3_600_000;
const DAY = 86_400_000;

const topicLabel = new Map(SUPPORT_TOPICS.map((t) => [t.key, t.label]));
const categoryLabel = new Map(REPORT_CATEGORIES.map((c) => [c.key, c.label]));

/** The team's choice, else: money and people first, "something else" last. */
const priorityOf = (t) => {
  if (t.console?.priority) return t.console.priority;
  if (t.reportedUserId || ['payment_refund', 'behaviour'].includes(t.category) || ['refunds_cancellations', 'payments'].includes(t.topic)) return 'high';
  if (t.category === 'other' || t.topic === 'other') return 'low';
  return 'medium';
};

const subjectOf = (t) => {
  const first = String(t.message ?? '').split('\n')[0].trim();
  return first.length > 90 ? `${first.slice(0, 87)}…` : first || (topicLabel.get(t.topic) ?? categoryLabel.get(t.category) ?? 'Support');
};

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const peopleOf = async (ids) => {
  const rows = await Profile.find({ userId: { $in: [...new Set(ids.filter(Boolean))] } }).select('userId displayName fullName username avatarKey status').lean();
  return new Map(rows.map((p) => [p.userId, { userId: p.userId, name: p.displayName || p.fullName || null, username: p.username ?? null, avatarUrl: buildPublicUrl(p.avatarKey), status: p.status ?? 'active' }]));
};

/** Console admins by id (name from auth-service), for "Assigned". */
const adminsOf = async (ids) => {
  const out = new Map();
  await Promise.all(
    [...new Set(ids.filter(Boolean))].map(async (id) => {
      const r = await getAuthAccount(id);
      out.set(id, { id, name: r.ok ? r.data?.name ?? r.data?.email ?? null : null, adminRole: r.ok ? r.data?.adminRole ?? null : null });
    })
  );
  return out;
};

const rowOf = (t, { people, admins }) => ({
  id: t.ref,
  ticketId: String(t._id),
  ref: t.ref,
  user: people.get(t.userId) ?? { userId: t.userId, name: null, username: null },
  subject: subjectOf(t),
  about: t.kind === 'email' ? topicLabel.get(t.topic) ?? null : categoryLabel.get(t.category) ?? (t.kind === 'chat' ? 'Chat' : null),
  channel: t.kind,
  channelLabel: CHANNEL_LABEL[t.kind],
  priority: priorityOf(t),
  priorityByTeam: Boolean(t.console?.priority),
  status: CONSOLE_STATUS[t.status],
  statusRaw: t.status,
  assignee: t.console?.assigneeId ? admins.get(t.console.assigneeId) ?? { id: t.console.assigneeId, name: null } : null,
  escalated: Boolean(t.console?.escalatedAt),
  reportedUser: t.reportedUserId ? people.get(t.reportedUserId) ?? { userId: t.reportedUserId } : null,
  hotspotId: t.hotspotId ?? null,
  attachments: t.attachments?.length ?? 0,
  rating: t.rating?.stars ?? null,
  overdue: TABS.open.includes(t.status) && !t.console?.firstReplyAt && Date.now() - new Date(t.createdAt) > OVERDUE_MS,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

// --- list + stats ----------------------------------------------------------------------

/**
 * GET /admin/tickets?tab=open|waiting|solved|all&channel=chat|email|report&priority=&assignee=me|none|<id>
 *   &escalated=true&reported=true&q=&sort=updated|oldest&page&limit
 */
export const listTickets = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'open');
  if (!['open', 'waiting', 'solved', 'all'].includes(tab)) throw new ApiError(400, 'tab must be open, waiting, solved or all', undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const filter = tab === 'all' ? {} : { status: { $in: TABS[tab] } };
  if (req.query.channel) filter.kind = String(req.query.channel);
  if (req.query.escalated === 'true') filter['console.escalatedAt'] = { $ne: null };
  if (req.query.reported === 'true') filter.reportedUserId = { $ne: null };
  const assignee = req.query.assignee ? String(req.query.assignee) : null;
  if (assignee === 'me') filter['console.assigneeId'] = String(req.user.id);
  else if (assignee === 'none') filter['console.assigneeId'] = { $in: [null, undefined] };
  else if (assignee) filter['console.assigneeId'] = assignee;
  const q = String(req.query.q ?? '').trim();
  if (q) {
    if (/^[a-z]{2,4}-\d+$/i.test(q)) filter.ref = q.toUpperCase();
    else {
      const rx = new RegExp(escape(q), 'i');
      const who = await Profile.find({ $or: [{ username: rx }, { fullName: rx }, { displayName: rx }] }).select('userId').limit(500).lean();
      filter.$or = [{ message: rx }, { userId: { $in: who.map((p) => p.userId) } }, { reportedUserId: { $in: who.map((p) => p.userId) } }];
    }
  }
  let rows = await SupportTicket.find(filter).sort({ updatedAt: -1 }).limit(3000).lean();
  const priority = req.query.priority ? String(req.query.priority) : null;
  if (priority) rows = rows.filter((t) => priorityOf(t) === priority);
  if (req.query.sort === 'oldest') rows.sort((a, b) => a.createdAt - b.createdAt);
  const total = rows.length;
  const pageRows = rows.slice((page - 1) * limit, page * limit);
  const [people, admins] = await Promise.all([
    peopleOf(pageRows.flatMap((t) => [t.userId, t.reportedUserId])),
    adminsOf(pageRows.map((t) => t.console?.assigneeId)),
  ]);
  res.status(200).json({
    success: true,
    data: pageRows.map((t) => rowOf(t, { people, admins })),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), tab },
  });
});

/** GET /admin/tickets/stats — tiles and tab counts. */
export const ticketStats = asyncHandler(async (req, res) => {
  const now = Date.now();
  const weekAgo = new Date(now - 7 * DAY);
  const twoWeeksAgo = new Date(now - 14 * DAY);
  const [open, waiting, solved, openRows, solvedThisWeek, solvedLastWeek, emailReplies, ratings, chatStats] = await Promise.all([
    SupportTicket.countDocuments({ status: { $in: TABS.open } }),
    SupportTicket.countDocuments({ status: { $in: TABS.waiting } }),
    SupportTicket.countDocuments({ status: { $in: TABS.solved } }),
    SupportTicket.find({ status: { $in: TABS.open } }).select('createdAt console kind category topic reportedUserId').lean(),
    SupportTicket.countDocuments({ status: { $in: TABS.solved }, resolvedAt: { $gte: weekAgo } }),
    SupportTicket.countDocuments({ status: { $in: TABS.solved }, resolvedAt: { $gte: twoWeeksAgo, $lt: weekAgo } }),
    SupportTicket.find({ kind: { $ne: 'chat' }, createdAt: { $gte: weekAgo }, 'console.firstReplyAt': { $ne: null } }).select('createdAt console.firstReplyAt').lean(),
    SupportTicket.find({ 'rating.at': { $gte: new Date(now - 30 * DAY) } }).select('rating').lean(),
    getSupportChatStats(weekAgo.toISOString()),
  ]);
  // First reply: chat (from the chat) and Email / Report (from the console), median, this week.
  const waits = emailReplies.map((t) => (new Date(t.console.firstReplyAt) - new Date(t.createdAt)) / 60_000);
  const chat = chatStats.ok ? chatStats.data : null;
  let firstReply = null;
  if (waits.length || chat?.firstReplyMinutesMedian != null) {
    const all = [...waits.sort((a, b) => a - b)];
    // Weight the chat median by how many chat tickets were answered.
    for (let i = 0; i < (chat?.answered ?? 0); i++) all.push(chat.firstReplyMinutesMedian);
    all.sort((a, b) => a - b);
    firstReply = Math.round(all[Math.floor(all.length / 2)]);
  }
  const stars = ratings.map((t) => t.rating?.stars).filter(Number.isFinite);
  res.status(200).json({
    success: true,
    data: {
      open,
      waiting,
      solved,
      overdue: openRows.filter((t) => !t.console?.firstReplyAt && now - new Date(t.createdAt) > OVERDUE_MS).length,
      unassigned: openRows.filter((t) => !t.console?.assigneeId).length,
      highPriority: openRows.filter((t) => priorityOf(t) === 'high').length,
      escalated: openRows.filter((t) => t.console?.escalatedAt).length,
      solvedThisWeek,
      solvedLastWeek,
      solvedChangePercent: solvedLastWeek ? Math.round(((solvedThisWeek - solvedLastWeek) / solvedLastWeek) * 100) : null,
      firstReplyMinutes: firstReply,
      satisfaction: stars.length ? Math.round((stars.reduce((a, b) => a + b, 0) / stars.length) * 10) / 10 : null,
      ratings: stars.length,
      supportOnline: chat?.online ?? null,
      hours: chat?.hours ?? null,
      chatStatsAvailable: Boolean(chat),
    },
  });
});

// --- one ticket ------------------------------------------------------------------------

const loadTicket = async (raw) => {
  const key = String(raw ?? '');
  const t = mongoose.isValidObjectId(key) ? await SupportTicket.findById(key) : await SupportTicket.findOne({ ref: key.toUpperCase() });
  if (!t) throw new ApiError(404, 'Ticket not found', undefined, 'TICKET_NOT_FOUND');
  return t;
};

/** This chat ticket is the one its chat is on now (older chat tickets are history). */
const liveChat = async (t) => {
  if (t.kind !== 'chat' || !t.conversationId) return null;
  const r = await getSupportThread(t.conversationId, { since: new Date().toISOString() });
  if (!r.ok) throw new ApiError(502, 'Support chat could not be reached. Try again.', undefined, 'CHAT_UNAVAILABLE');
  return r.data.support?.ticketRef === t.ref ? r.data : null;
};

const threadOf = async (t, admins) => {
  const notes = (t.console?.thread ?? []).map((m) => ({ id: String(m._id), from: m.from === 'note' ? 'note' : m.from, authorId: m.authorId ?? null, text: m.text, at: m.at }));
  let messages = [];
  let chatAvailable = true;
  let chatCurrent = false;
  if (t.kind === 'chat' && t.conversationId) {
    const until = TABS.solved.includes(t.status) && t.resolvedAt ? new Date(new Date(t.resolvedAt).getTime() + 60_000).toISOString() : undefined;
    const r = await getSupportThread(t.conversationId, { since: new Date(new Date(t.createdAt).getTime() - 60_000).toISOString(), until });
    chatAvailable = r.ok;
    chatCurrent = r.ok && r.data.support?.ticketRef === t.ref;
    messages = r.ok ? r.data.messages : [];
  } else {
    messages = [
      {
        id: 'first',
        from: 'user',
        authorId: t.userId,
        text: t.message,
        kind: 'text',
        attachments: (t.attachments ?? []).map((f, i) => ({ index: i, mimeType: f.mimeType, url: buildSignedUrl(f.key, `${env.apiPrefix}/support/tickets/${t._id}/attachments/${i}`) })),
        at: t.createdAt,
      },
    ];
  }
  const all = [...messages, ...notes].sort((a, b) => new Date(a.at) - new Date(b.at));
  for (const m of all) if (m.authorId && admins.has(m.authorId)) m.author = admins.get(m.authorId).name;
  return { messages: all, chatAvailable, chatCurrent };
};

const actionsOf = (t, chatCurrent) => ({
  reply: t.kind !== 'chat' || chatCurrent,
  markOpen: !TABS.open.includes(t.status) && (t.kind !== 'chat' || chatCurrent),
  markWaiting: t.status !== 'waiting_on_user' && (t.kind !== 'chat' || chatCurrent),
  markSolved: !TABS.solved.includes(t.status),
  escalate: !t.console?.escalatedAt,
});

/** GET /admin/tickets/:ref — the ticket, its thread, the user and what they paid. */
export const getTicketAdmin = asyncHandler(async (req, res) => {
  const t = (await loadTicket(req.params.ref)).toObject();
  const adminIds = [t.console?.assigneeId, ...(t.console?.thread ?? []).map((m) => m.authorId)];
  const [people, standing, reportedStanding, others, payments, account] = await Promise.all([
    peopleOf([t.userId, t.reportedUserId]),
    AccountModeration.findOne({ userId: t.userId }).lean(),
    t.reportedUserId ? AccountModeration.findOne({ userId: t.reportedUserId }).lean() : null,
    SupportTicket.find({ userId: t.userId, _id: { $ne: t._id } }).sort({ createdAt: -1 }).limit(5).select('ref kind status message createdAt').lean(),
    t.hotspotId || ['refunds_cancellations', 'payments'].includes(t.topic) || t.category === 'payment_refund' ? getUserPayments(t.userId, t.hotspotId) : null,
    getAuthAccount(t.userId),
  ]);
  const firstPass = await threadOf(t, new Map());
  const admins = await adminsOf([...adminIds, ...firstPass.messages.map((m) => (m.from === 'agent' ? m.authorId : null))]);
  for (const m of firstPass.messages) if (m.authorId && admins.has(m.authorId)) m.author = admins.get(m.authorId).name;
  const standingOf = (s) => ({ strikes: s?.strikes ?? 0, hostingSuspended: hostingSuspendedNow(s), banned: Boolean(s?.banned), cardsSuspended: Boolean(s?.cardsSuspended) });
  res.status(200).json({
    success: true,
    data: {
      ...rowOf(t, { people, admins }),
      message: t.message,
      topic: t.topic,
      category: t.category,
      device: t.device ?? null,
      replyTo: t.replyTo ?? null,
      replyToSource: t.replyToSource,
      conversationId: t.conversationId ?? null,
      statusHistory: t.statusHistory ?? [],
      resolvedAt: t.resolvedAt ?? null,
      ratingDetail: t.rating ?? null,
      thread: firstPass.messages,
      chatAvailable: firstPass.chatAvailable,
      userContext: {
        ...(people.get(t.userId) ?? { userId: t.userId }),
        email: account.ok ? account.data?.email ?? null : null,
        memberSince: account.ok ? account.data?.createdAt ?? null : null,
        standing: standingOf(standing),
        otherTickets: others.map((o) => ({ ref: o.ref, channel: o.kind, status: CONSOLE_STATUS[o.status], subject: subjectOf(o), createdAt: o.createdAt })),
      },
      reportedUserContext: t.reportedUserId ? { ...(people.get(t.reportedUserId) ?? { userId: t.reportedUserId }), standing: standingOf(reportedStanding) } : null,
      payments: payments ? (payments.ok ? payments.data : null) : [],
      paymentsAvailable: payments ? payments.ok : true,
      escalation: t.console?.escalatedAt ? { at: t.console.escalatedAt, by: admins.get(t.console.escalatedBy) ?? { id: t.console.escalatedBy } } : null,
      chatIsCurrentTicket: t.kind === 'chat' ? firstPass.chatCurrent : null,
      actions: actionsOf(t, firstPass.chatCurrent),
    },
  });
});

// --- actions -----------------------------------------------------------------------------

const audit = (req, res, t, entry) => {
  auditReq(req, { category: 'support', target: { type: 'support_ticket', id: t.ref, label: `${t.ref} · ${subjectOf(t)}` }, service: 'user-service', ...entry });
  res.locals.audited = true;
};

/**
 * Changes a ticket with one atomic update (chat-service also writes chat
 * tickets' status, so a load-and-save here could clash with it).
 *   set    { 'console.x': v }   push  one console.thread entry
 *   status new status (skipped for a chat ticket whose chat moved it)
 */
const apply = async (t, { set = {}, push = null, status = null, by = null }) => {
  await SupportTicket.updateOne({ _id: t._id, console: null }, { $set: { console: { thread: [] } } });
  const update = { $set: { ...set } };
  if (push) update.$push = { 'console.thread': { ...push, at: new Date() } };
  if (status && status !== t.status) {
    update.$set.status = status;
    update.$set.resolvedAt = TABS.solved.includes(status) ? new Date() : null;
    update.$push = { ...(update.$push ?? {}), statusHistory: { from: t.status, to: status, by: String(by), at: new Date() } };
  }
  await SupportTicket.updateOne({ _id: t._id }, update);
};

const fresh = async (t, statusNow = null) => {
  const plain = await SupportTicket.findById(t._id).lean();
  if (statusNow) plain.status = statusNow;
  const [people, admins] = await Promise.all([peopleOf([plain.userId, plain.reportedUserId]), adminsOf([plain.console?.assigneeId])]);
  return rowOf(plain, { people, admins });
};

const STATUS_IN = { open: 'in_progress', waiting_on_user: 'waiting_on_user', waiting: 'waiting_on_user', solved: 'resolved' };

/**
 * POST /admin/tickets/:ref/reply { text, status = waiting_on_user | open }
 * The user gets it in their Help & support chat. Unassigned: it becomes yours.
 */
export const replyTicket = asyncHandler(async (req, res) => {
  const text = String(req.body?.text ?? '').trim();
  if (!text || text.length > 2000) throw new ApiError(400, 'Write a reply (up to 2000 characters)', undefined, 'VALIDATION_FAILED');
  const next = STATUS_IN[String(req.body?.status ?? 'waiting_on_user')];
  if (!next || next === 'resolved') throw new ApiError(400, 'status after a reply: waiting_on_user or open', undefined, 'VALIDATION_FAILED');
  const t = (await loadTicket(req.params.ref)).toObject();
  const adminId = String(req.user.id);
  const chatNow = await liveChat(t);
  if (t.kind === 'chat' && !chatNow) throw new ApiError(409, 'This chat ticket is closed. A new message from the user opens a new one.', undefined, 'TICKET_CLOSED');

  const sent = await sendSupportMessage(t.userId, adminId, t.kind === 'chat' ? text : `About ${t.ref}: ${text}`);
  if (!sent.ok) throw new ApiError(502, 'The reply could not be sent. Try again.', undefined, 'CHAT_UNAVAILABLE');

  const set = {};
  if (!t.console?.firstReplyAt) set['console.firstReplyAt'] = new Date();
  if (!t.console?.assigneeId) Object.assign(set, { 'console.assigneeId': adminId, 'console.assignedAt': new Date() });
  if (chatNow) {
    // The chat moves the ticket (and tells the user "waiting for your reply").
    const r = await setSupportChatStatus(t.conversationId, next, adminId);
    if (!r.ok && r.status !== 409) throw new ApiError(502, 'Reply sent, but the status did not change. Try again.', undefined, 'CHAT_UNAVAILABLE');
    await apply(t, { set });
  } else {
    await apply(t, { set, push: { from: 'agent', authorId: adminId, text }, status: next, by: adminId });
  }
  audit(req, res, t, { action: 'support.replied', summary: `Replied on ${t.ref}`, tone: 'neutral', reversible: false, meta: { channel: t.kind, status: next } });
  res.status(200).json({ success: true, message: 'Reply sent. The user sees it in Help & support.', data: await fresh(t, next) });
});

/** POST /admin/tickets/:ref/status { status: open | waiting_on_user | solved } */
export const setTicketStatusAdmin = asyncHandler(async (req, res) => {
  const next = STATUS_IN[String(req.body?.status ?? '')];
  if (!next) throw new ApiError(400, 'status must be open, waiting_on_user or solved', undefined, 'VALIDATION_FAILED');
  const t = (await loadTicket(req.params.ref)).toObject();
  if (TABS[next === 'in_progress' ? 'open' : next === 'resolved' ? 'solved' : 'waiting'].includes(t.status)) {
    throw new ApiError(409, `The ticket is already ${CONSOLE_STATUS[t.status]}`, undefined, 'NO_CHANGE');
  }
  const adminId = String(req.user.id);
  const chatNow = await liveChat(t);
  if (t.kind === 'chat' && !chatNow && next !== 'resolved') {
    throw new ApiError(409, 'This chat has moved on to a newer ticket. Only Solved is possible here.', undefined, 'TICKET_CLOSED');
  }
  if (chatNow) {
    const r = await setSupportChatStatus(t.conversationId, next, adminId);
    if (!r.ok) throw new ApiError(r.status === 409 ? 409 : 502, r.status === 409 ? 'The chat cannot move like that now' : 'Support chat could not be reached. Try again.', undefined, r.status === 409 ? 'SUPPORT_NO_TICKET' : 'CHAT_UNAVAILABLE');
  } else {
    const line = next === 'resolved' ? 'Marked solved' : next === 'in_progress' ? 'Moved to Open' : 'Moved to Waiting on user';
    await apply(t, { push: { from: 'system', authorId: adminId, text: line }, status: next, by: adminId });
  }
  audit(req, res, t, { action: 'support.status_changed', summary: `${t.ref} → ${CONSOLE_STATUS[next]}`, tone: next === 'resolved' ? 'success' : 'neutral', reversible: true, meta: { to: next } });
  res.status(200).json({ success: true, data: await fresh(t, next) });
});

/** POST /admin/tickets/:ref/assign { assigneeId? } — no body = me; null = nobody. */
export const assignTicket = asyncHandler(async (req, res) => {
  const t = (await loadTicket(req.params.ref)).toObject();
  const wanted = req.body && 'assigneeId' in req.body ? req.body.assigneeId : String(req.user.id);
  if (wanted !== null) {
    const a = await getAuthAccount(String(wanted));
    if (!a.ok || a.data?.role !== 'admin' || !['owner', 'safety_lead', 'moderator', 'support'].includes(a.data?.adminRole)) {
      throw new ApiError(400, 'Assign to someone on the support team', { assigneeId: 'Not a console admin with Support tickets' }, 'NOT_SUPPORT_ADMIN');
    }
  }
  await apply(t, { set: { 'console.assigneeId': wanted === null ? null : String(wanted), 'console.assignedAt': wanted === null ? null : new Date() } });
  const row = await fresh(t);
  audit(req, res, t, { action: 'support.assigned', summary: wanted === null ? `Unassigned ${t.ref}` : `Assigned ${t.ref} to ${row.assignee?.name ?? 'an admin'}`, tone: 'neutral', reversible: true });
  res.status(200).json({ success: true, data: row });
});

/** POST /admin/tickets/:ref/priority { priority: high | medium | low | null } (null = automatic). */
export const setPriority = asyncHandler(async (req, res) => {
  const p = req.body?.priority ?? null;
  if (p !== null && !PRIORITIES.includes(p)) throw new ApiError(400, 'priority must be high, medium, low or null', undefined, 'VALIDATION_FAILED');
  const t = (await loadTicket(req.params.ref)).toObject();
  await apply(t, { set: { 'console.priority': p } });
  audit(req, res, t, { action: 'support.priority_set', summary: `${t.ref} priority ${p ?? 'automatic'}`, tone: 'neutral', reversible: true });
  res.status(200).json({ success: true, data: await fresh(t) });
});

/** POST /admin/tickets/:ref/note { text } — only the team sees it. */
export const addNote = asyncHandler(async (req, res) => {
  const text = String(req.body?.text ?? '').trim();
  if (!text || text.length > 2000) throw new ApiError(400, 'Write a note (up to 2000 characters)', undefined, 'VALIDATION_FAILED');
  const t = (await loadTicket(req.params.ref)).toObject();
  await apply(t, { push: { from: 'note', authorId: String(req.user.id), text } });
  audit(req, res, t, { action: 'support.note_added', summary: `Note on ${t.ref}`, tone: 'neutral', reversible: false });
  res.status(201).json({ success: true, data: await fresh(t) });
});

/** POST /admin/tickets/:ref/escalate { note? } — hand to the payments team (Payments page). */
export const escalateTicket = asyncHandler(async (req, res) => {
  const t = (await loadTicket(req.params.ref)).toObject();
  if (t.console?.escalatedAt) throw new ApiError(409, 'Already escalated to payments', undefined, 'ALREADY_ESCALATED');
  const note = String(req.body?.note ?? '').trim().slice(0, 500);
  await apply(t, {
    set: { 'console.escalatedAt': new Date(), 'console.escalatedBy': String(req.user.id) },
    push: { from: 'system', authorId: String(req.user.id), text: `Escalated to the payments team${note ? `: ${note}` : ''}` },
  });
  audit(req, res, t, { action: 'support.escalated', summary: `Escalated ${t.ref} to payments`, tone: 'warning', category: 'refunds', reversible: false, reason: note || null });
  res.status(200).json({ success: true, message: 'Escalated. The payments team sees it under escalated tickets.', data: await fresh(t) });
});

export const _test = { priorityOf, env };
