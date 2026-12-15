import mongoose from 'mongoose';

import { Conversation } from '../models/conversation.model.js';
import { Message } from '../models/message.model.js';
import { Report } from '../models/report.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  caseState,
  caseWindow,
  checkDecision,
  decidedConsole,
  notFound,
  publicState,
} from '../utils/contentCase.js';

/**
 * AD-8 Content queue — chat-service's half: a person reported from a 1:1 chat
 * or a message request, and a reported group. Called by user-service
 * (/admin/content), never by a client. Case ids:
 *   chat-<conversationId>-<reportedUserId>   a person in a 1:1
 *   group-<conversationId>                   a group
 *
 * The app reports a person or a group, not one message, so the console sees
 * the reported person's latest messages in that chat (or the group's latest
 * messages) as the evidence. There is no takedown here: the actions are warn
 * (user-service adds the strike) and dismiss.
 */

const MESSAGES_SHOWN = 20;

// A chat report closed before the console existed ('reviewed').
const legacy = (r) => (r.status === 'dismissed' ? 'dismissed' : 'warned');

const keyOf = (r) => (r.kind === 'group' ? `group-${r.conversationId}` : `chat-${r.conversationId}-${r.targetUserId}`);

const parseId = (caseId) => {
  const s = String(caseId ?? '');
  let m = /^group-([a-f0-9]{24})$/.exec(s);
  if (m) return { kind: 'group', conversationId: new mongoose.Types.ObjectId(m[1]), targetUserId: null };
  m = /^chat-([a-f0-9]{24})-([A-Za-z0-9_.:-]{1,64})$/.exec(s);
  if (m) return { kind: 'user', conversationId: new mongoose.Types.ObjectId(m[1]), targetUserId: m[2] };
  throw notFound();
};

const filterOf = ({ kind, conversationId, targetUserId }) =>
  kind === 'group' ? { kind, conversationId } : { kind, conversationId, targetUserId };

const lastMessageOf = async ({ kind, conversationId, targetUserId }) =>
  Message.findOne({ conversationId, ...(kind === 'user' ? { senderId: targetUserId } : {}), kind: { $ne: 'system' } })
    .sort({ createdAt: -1 })
    .select('kind text createdAt senderId')
    .lean();

const caseOf = (key, reports, conversation, lastMessage) => {
  const { kind, conversationId, targetUserId } = key;
  const state = caseState(reports, legacy);
  return {
    id: kind === 'group' ? `group-${conversationId}` : `chat-${conversationId}-${targetUserId}`,
    type: 'chat',
    chatKind: kind === 'group' ? 'group' : 'person',
    targetId: String(conversationId),
    authorId: kind === 'group' ? (conversation?.createdBy ?? null) : targetUserId,
    // The person who got the messages, for a 1:1: the reporter.
    recipientIds: kind === 'group' ? [] : state.reporterIds,
    groupTitle: kind === 'group' ? (conversation?.title ?? null) : null,
    memberCount: kind === 'group' ? (conversation?.memberCount ?? null) : null,
    body: lastMessage ? lastMessage.text || `[${lastMessage.kind}]` : null,
    lastMessageAt: lastMessage?.createdAt ?? null,
    details: reports.map((r) => r.details).filter(Boolean)[0] ?? null,
    exists: Boolean(conversation),
    removed: false,
    canRemove: false,
    ...publicState(state),
  };
};

/** GET /internal/admin/content-cases?closedDays=90 */
export const listContentCases = asyncHandler(async (req, res) => {
  const recent = await Report.find(caseWindow(req.query.closedDays)).select('kind conversationId targetUserId').lean();
  const keys = new Map();
  for (const r of recent) keys.set(keyOf(r), { kind: r.kind, conversationId: r.conversationId, targetUserId: r.targetUserId ?? null });
  if (!keys.size) return res.status(200).json({ success: true, data: { cases: [] } });

  const conversationIds = [...new Set([...keys.values()].map((k) => String(k.conversationId)))];
  const [reports, conversations] = await Promise.all([
    Report.find({ conversationId: { $in: conversationIds } }).lean(),
    Conversation.find({ _id: { $in: conversationIds } }).select('kind title memberCount createdBy').lean(),
  ]);
  const convo = new Map(conversations.map((c) => [String(c._id), c]));
  const byKey = new Map();
  for (const r of reports) {
    const k = keyOf(r);
    if (!keys.has(k)) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(r);
  }
  const cases = await Promise.all(
    [...keys.entries()].map(async ([k, key]) => caseOf(key, byKey.get(k) ?? [], convo.get(String(key.conversationId)), await lastMessageOf(key)))
  );
  res.status(200).json({ success: true, data: { cases } });
});

const loadCase = async (caseId) => {
  const key = parseId(caseId);
  const reports = await Report.find(filterOf(key)).lean();
  if (!reports.length) throw notFound();
  const conversation = await Conversation.findById(key.conversationId).lean();
  return { key, reports, conversation, state: caseState(reports, legacy) };
};

const rowOf = async (c) => caseOf(c.key, c.reports, c.conversation, await lastMessageOf(c.key));

/**
 * GET /internal/admin/content-cases/:caseId — the case, every report, and the
 * evidence: the reported person's latest messages in that 1:1, or the group's
 * latest messages.
 */
export const getContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  const { kind, conversationId, targetUserId } = c.key;
  const messages = await Message.find({
    conversationId,
    kind: { $ne: 'system' },
    ...(kind === 'user' ? { senderId: targetUserId } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(MESSAGES_SHOWN)
    .select('kind text senderId createdAt attachments forwarded')
    .lean();

  res.status(200).json({
    success: true,
    data: {
      case: await rowOf(c),
      preview: {
        chatKind: kind === 'group' ? 'group' : 'person',
        conversation: c.conversation
          ? {
              id: String(c.conversation._id),
              kind: c.conversation.kind,
              title: c.conversation.title ?? null,
              description: c.conversation.description ?? null,
              groupType: c.conversation.groupType ?? null,
              memberCount: c.conversation.memberCount ?? null,
              createdBy: c.conversation.createdBy ?? null,
              createdAt: c.conversation.createdAt ?? null,
            }
          : null,
        messagesShown: MESSAGES_SHOWN,
        messages: messages.map((m) => ({
          id: String(m._id),
          senderId: m.senderId,
          kind: m.kind,
          text: m.text || null,
          attachments: m.attachments?.length ?? 0,
          forwarded: Boolean(m.forwarded),
          createdAt: m.createdAt,
        })),
      },
      reports: c.reports
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map((r) => ({
          id: String(r._id),
          reporterId: r.reporterId,
          reason: r.reason,
          note: r.details ?? null,
          status: r.status === 'open' ? 'open' : 'closed',
          decision: r.console?.decision ?? null,
          createdAt: r.createdAt,
        })),
    },
  });
});

/** POST /internal/admin/content-cases/:caseId/assign { assigneeId | null } */
export const assignContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  if (c.state.status !== 'open' && c.state.status !== 'in_review') {
    throw new ApiError(409, 'This report is closed. Reopen it first.', { code: 'CASE_CLOSED' }, 'CASE_CLOSED');
  }
  const assigneeId = req.body?.assigneeId ? String(req.body.assigneeId) : null;
  await Report.updateMany(
    { _id: { $in: c.state.round.map((r) => r._id) } },
    { $set: { console: assigneeId ? { assigneeId, assignedAt: new Date() } : null } }
  );
  res.status(200).json({ success: true, data: { case: await rowOf(await loadCase(req.params.caseId)) } });
});

/** POST /internal/admin/content-cases/:caseId/decision { decision: warn|dismiss|reopen, adminId, note } */
export const decideContentCase = asyncHandler(async (req, res) => {
  const c = await loadCase(req.params.caseId);
  const { decision, adminId, note } = req.body ?? {};
  checkDecision(c.state, decision, { canRemove: false });
  const roundIds = c.state.round.map((r) => r._id);

  if (decision === 'reopen') {
    await Report.updateMany({ _id: { $in: roundIds } }, { $set: { status: 'open', console: null } });
  } else {
    await Report.updateMany(
      { _id: { $in: roundIds } },
      { $set: { status: decision === 'dismiss' ? 'dismissed' : 'reviewed', console: decidedConsole(c.state, decision, { adminId, note }) } }
    );
  }
  const row = await rowOf(await loadCase(req.params.caseId));
  res.status(200).json({ success: true, data: { case: row, authorId: row.authorId, restored: false } });
});
