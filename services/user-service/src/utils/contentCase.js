import { ApiError } from './ApiError.js';

/**
 * AD-8 Content queue: the rules for one reported thing (a "case") built from
 * the reports on it.
 *
 * The SAME file is in feed-service, chat-service and user-service
 * (src/utils/contentCase.js). Change it in one place, copy it to all.
 *
 * A case is every report on one target (a post, a comment, a person in a chat,
 * a group, a card). Each report row keeps its own status the way the app's
 * report APIs already use it ('open' plus the service's own closed values), and
 * the console's part is in `report.console`:
 *   { assigneeId, assignedAt, decision: removed|warned|dismissed, decidedBy, decidedAt, note }
 *
 * Case status:
 *   open       some report is open and nobody is on it
 *   in_review  some report is open and a team member took it
 *   removed / resolved (warned) / dismissed   the last decision, once none is open
 *
 * One decision closes every open report on the target together and stamps them
 * all with the same decidedAt: that group is the "round" a reopen puts back.
 */

export const CASE_DECISIONS = ['remove', 'warn', 'dismiss', 'reopen'];
export const DECISION_RECORD = { remove: 'removed', warn: 'warned', dismiss: 'dismissed' };

const time = (d) => (d ? new Date(d).getTime() : 0);
const closedAt = (r) => r.console?.decidedAt ?? r.reviewedAt ?? r.updatedAt ?? r.createdAt;

/** Reports opened or closed in the last `closedDays` days, plus every open one. */
export const caseWindow = (closedDays = 90) => {
  const days = Math.min(Math.max(Number.parseInt(closedDays, 10) || 90, 1), 365);
  return { $or: [{ status: 'open' }, { updatedAt: { $gte: new Date(Date.now() - days * 86_400_000) } }] };
};

const topReason = (reports) => {
  const counts = new Map();
  for (const r of reports) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/**
 * The state of one case. `legacy(report)` names the decision of a report a
 * reviewer closed before the console existed (no `console.decision`):
 * 'removed' | 'warned' | 'dismissed'.
 */
export const caseState = (reports, legacy) => {
  const open = reports.filter((r) => r.status === 'open');
  const created = reports.map((r) => time(r.createdAt));
  const base = {
    totalReports: reports.length,
    firstReportedAt: created.length ? new Date(Math.min(...created)) : null,
    lastReportedAt: created.length ? new Date(Math.max(...created)) : null,
  };

  if (open.length) {
    const taken = open.find((r) => r.console?.assigneeId);
    return {
      ...base,
      status: taken ? 'in_review' : 'open',
      assigneeId: taken?.console.assigneeId ?? null,
      assignedAt: taken?.console.assignedAt ?? null,
      decision: null,
      decidedBy: null,
      decidedAt: null,
      note: null,
      round: open,
      reports: open.length,
      reason: topReason(open),
      reasons: [...new Set(open.map((r) => r.reason))],
      reporterIds: [...new Set(open.map((r) => String(r.reporterId)))],
    };
  }

  const closed = [...reports].sort((a, b) => time(closedAt(b)) - time(closedAt(a)));
  const latest = closed[0];
  const stamped = latest?.console?.decidedAt;
  const round = stamped ? closed.filter((r) => time(r.console?.decidedAt) === time(stamped)) : closed;
  const decision = latest?.console?.decision ?? (latest ? legacy(latest) : 'dismissed');
  return {
    ...base,
    status: decision === 'removed' ? 'removed' : decision === 'dismissed' ? 'dismissed' : 'resolved',
    assigneeId: latest?.console?.assigneeId ?? null,
    assignedAt: latest?.console?.assignedAt ?? null,
    decision,
    decidedBy: latest?.console?.decidedBy ?? latest?.reviewedBy ?? null,
    decidedAt: latest ? closedAt(latest) : null,
    note: latest?.console?.note ?? latest?.reviewNote ?? null,
    round,
    reports: round.length,
    reason: topReason(round),
    reasons: [...new Set(round.map((r) => r.reason))],
    reporterIds: [...new Set(round.map((r) => String(r.reporterId)))],
  };
};

/** The case fields every source returns (no `round`: that is report rows). */
export const publicState = ({ round, ...state }) => state;

/**
 * May this decision be made now? Throws the console's error codes.
 * `canRemove`: the target can be taken down (it exists, is not down already,
 * and this kind of target has a takedown at all).
 */
export const checkDecision = (state, decision, { canRemove }) => {
  if (!CASE_DECISIONS.includes(decision)) {
    throw new ApiError(400, `decision must be one of ${CASE_DECISIONS.join(', ')}`, { code: 'VALIDATION_FAILED' }, 'VALIDATION_FAILED');
  }
  const isOpen = state.status === 'open' || state.status === 'in_review';
  if (decision === 'reopen') {
    if (isOpen) throw new ApiError(409, 'This report is already open', { code: 'CASE_OPEN' }, 'CASE_OPEN');
    return;
  }
  if (!isOpen) throw new ApiError(409, 'This report is closed. Reopen it first.', { code: 'CASE_CLOSED' }, 'CASE_CLOSED');
  if (decision === 'remove' && !canRemove) {
    throw new ApiError(409, 'This content cannot be removed from the console', { code: 'CANNOT_REMOVE' }, 'CANNOT_REMOVE');
  }
};

/** The `console` object a decision writes on every report of the round. */
export const decidedConsole = (state, decision, { adminId, note }) => ({
  assigneeId: state.assigneeId ?? null,
  assignedAt: state.assignedAt ?? null,
  decision: DECISION_RECORD[decision],
  decidedBy: adminId ? String(adminId) : null,
  decidedAt: new Date(),
  note: note ? String(note).slice(0, 500) : null,
});

export const notFound = () => new ApiError(404, 'Report not found', { code: 'CASE_NOT_FOUND' }, 'CASE_NOT_FOUND');

/** The `console` sub-document for the three report models. */
export const consoleFieldDefinition = {
  assigneeId: { type: String, default: null },
  assignedAt: { type: Date, default: null },
  decision: { type: String, enum: ['removed', 'warned', 'dismissed', null], default: null },
  decidedBy: { type: String, default: null },
  decidedAt: { type: Date, default: null },
  note: { type: String, trim: true, maxlength: 500, default: null },
};
