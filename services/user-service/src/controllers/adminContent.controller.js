import { auditReq } from '../middlewares/adminAudit.js';
import { AccountModeration, hostingSuspendedNow } from '../models/moderation.model.js';
import { Profile } from '../models/profile.model.js';
import { getAuthAccount } from '../services/adminUsers.client.js';
import { assignCardCase, decideCardCase, getCardCase, listCardCases } from '../services/contentCards.js';
import { chatContent, feedContent } from '../services/contentSources.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { CASE_DECISIONS } from '../utils/contentCase.js';
import { buildPublicUrl } from '../utils/storage.js';
import { addStrike } from './adminUsers.controller.js';

/**
 * AD-8 Content — every reported post, comment, chat and card in one queue
 * (the console's Content page). Hotspot reports keep their own Reports page.
 *
 * The reports stay where the app writes them: feed-service (posts, comments),
 * chat-service (a person in a 1:1, a group) and user-service (cards). This
 * reads all three, so one source being down shows the rest with
 * `unavailable: ['chat']` instead of failing the page.
 *
 * Case ids say where a case lives: post-<id>, comment-<id>,
 * chat-<conversationId>-<userId>, group-<conversationId>, card-<slug>.
 */

export const CONTENT_TYPES = ['post', 'comment', 'story', 'chat', 'card'];
const STATUSES = ['open', 'in_review', 'removed', 'resolved', 'dismissed'];
const OPEN = new Set(['open', 'in_review']);
const MAX_LIST = 3000;

const REASON_LABELS = {
  spam: 'Spam',
  harassment: 'Harassment',
  nudity: 'Nudity',
  violence: 'Violence',
  hate_speech: 'Hate speech',
  misinformation: 'Misinformation',
  inappropriate_content: 'Inappropriate',
  impersonation: 'Fake identity',
  offensive: 'Offensive',
  other: 'Something else',
  something_else: 'Something else',
};
const reasonLabel = (type, code) => (type === 'card' && code === 'spam' ? 'Spam or scam' : REASON_LABELS[code] ?? code ?? null);

// Severity from what was reported; three or more reports raise it one step.
const HIGH = new Set(['harassment', 'hate_speech', 'violence', 'nudity', 'impersonation']);
const LOW = new Set(['spam', 'other', 'something_else']);
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
const severityOf = (c) => {
  const codes = c.reasons?.length ? c.reasons : [c.reason];
  let level = codes.some((r) => HIGH.has(r)) ? 'high' : codes.every((r) => LOW.has(r)) ? 'low' : 'medium';
  if (c.reports >= 3) level = level === 'low' ? 'medium' : 'high';
  return level;
};

const nounOf = (c) =>
  c.type === 'chat' ? (c.chatKind === 'group' ? 'group' : 'chat messages') : c.type === 'card' ? 'card' : c.type;

// --- sources ---------------------------------------------------------------------

const sourceOf = (id) => {
  const prefix = String(id ?? '').split('-')[0];
  if (prefix === 'post' || prefix === 'comment') return { name: 'feed', remote: feedContent };
  if (prefix === 'chat' || prefix === 'group') return { name: 'chat', remote: chatContent };
  if (prefix === 'card') return { name: 'cards', remote: null };
  throw new ApiError(404, 'Report not found', undefined, 'CASE_NOT_FOUND');
};

/** A remote answer turned into data, or the source's own error. */
const unwrap = (r) => {
  if (r.ok) return r.data;
  if (r.status === null || r.status === undefined || r.status >= 500) {
    throw new ApiError(503, 'That part of chum is not answering. Try again in a minute.', undefined, 'SOURCE_UNAVAILABLE');
  }
  const code = r.data?.code ?? (r.status === 404 ? 'CASE_NOT_FOUND' : undefined);
  throw new ApiError(r.status, r.message ?? 'Request failed', undefined, code);
};

const loadAll = async (closedDays) => {
  const [feed, chat, cards] = await Promise.all([
    feedContent.list(closedDays),
    chatContent.list(closedDays),
    listCardCases({ closedDays }).then(
      (cases) => ({ ok: true, data: { cases } }),
      () => ({ ok: false })
    ),
  ]);
  const unavailable = [];
  const cases = [];
  for (const [name, r] of [['feed', feed], ['chat', chat], ['cards', cards]]) {
    if (r.ok) cases.push(...(r.data?.cases ?? []));
    else unavailable.push(name);
  }
  return { cases, unavailable };
};

// --- people ----------------------------------------------------------------------

const loadPeople = async (ids) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  if (!unique.length) return new Map();
  const rows = await Profile.find({ userId: { $in: unique } }).select('userId displayName fullName username avatarKey status').lean();
  return new Map(
    rows.map((p) => [
      p.userId,
      { userId: p.userId, name: p.displayName || p.fullName || null, username: p.username ?? null, avatarUrl: buildPublicUrl(p.avatarKey), status: p.status ?? 'active' },
    ])
  );
};
const personOf = (people, id) => (id ? (people.get(String(id)) ?? { userId: String(id), name: null, username: null, avatarUrl: null }) : null);

const loadAdmins = async (ids) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))].slice(0, 30);
  const rows = await Promise.all(unique.map((id) => getAuthAccount(id)));
  return new Map(unique.map((id, i) => [id, rows[i].ok ? (rows[i].data?.name ?? rows[i].data?.email ?? null) : null]));
};
const adminOf = (admins, id) => (id ? { id: String(id), name: admins.get(String(id)) ?? null } : null);

// --- the row the console shows ------------------------------------------------------

const clip = (s, n = 80) => {
  const line = String(s ?? '').trim().split('\n')[0];
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};
const handle = (p) => (p?.username ? `@${p.username}` : (p?.name ?? 'unknown'));

const titleOf = (c, author) => {
  if (c.type === 'post') return !c.exists ? 'Deleted post' : clip(c.body) || (c.mediaType === 'video' ? 'Video post' : 'Photo post');
  if (c.type === 'comment') return !c.exists ? 'Deleted comment' : `“${clip(c.body, 70)}”`;
  if (c.type === 'chat') {
    if (c.chatKind === 'group') return c.groupTitle || 'Group chat';
    return c.body ? `“${clip(c.body, 70)}”` : `Chat with ${author?.name ?? handle(author)}`;
  }
  if (c.type === 'card') {
    const who = c.name || author?.name;
    if (c.cardTitle && who) return `${who} · ${c.cardTitle}`;
    return who ? `${who}'s card` : 'Card';
  }
  return 'Content';
};

const subtitleOf = (c, author, recipient) => {
  if (c.type === 'chat') {
    if (c.chatKind === 'group') return `Group${c.memberCount ? ` · ${c.memberCount} members` : ''}`;
    return `Chat · to ${recipient?.name ?? handle(recipient)}`;
  }
  return `${c.type[0].toUpperCase()}${c.type.slice(1)} · ${handle(author)}`;
};

const actionsOf = (c) => {
  const open = OPEN.has(c.status);
  return {
    remove: open && Boolean(c.canRemove),
    warn: open && Boolean(c.authorId),
    dismiss: open,
    assign: open,
    reopen: !open,
  };
};

const rowOf = (c, people, admins) => {
  const author = personOf(people, c.authorId);
  const recipient = c.type === 'chat' && c.chatKind !== 'group' ? personOf(people, c.recipientIds?.[0]) : null;
  const last = c.lastReportedAt ? new Date(c.lastReportedAt) : null;
  return {
    id: c.id,
    type: c.type,
    ...(c.type === 'chat' ? { chatKind: c.chatKind } : {}),
    title: titleOf(c, author),
    subtitle: subtitleOf(c, author, recipient),
    body: c.body ?? null,
    thumbnailUrl: c.thumbnailUrl ?? null,
    author,
    recipient,
    reason: c.reason,
    reasonLabel: reasonLabel(c.type, c.reason),
    reasons: (c.reasons ?? []).map((code) => ({ code, label: reasonLabel(c.type, code) })),
    reports: c.reports,
    totalReports: c.totalReports,
    status: c.status,
    severity: severityOf(c),
    assignee: adminOf(admins, c.assigneeId),
    firstReportedAt: c.firstReportedAt,
    lastReportedAt: c.lastReportedAt,
    ageHours: last ? Math.max(0, Math.floor((Date.now() - last.getTime()) / 3_600_000)) : null,
    decision: c.decision ?? null,
    decidedAt: c.decidedAt ?? null,
    decidedBy: c.decidedBy && c.decidedBy !== 'system' ? adminOf(admins, c.decidedBy) : null,
    note: c.note ?? null,
    exists: c.exists !== false,
    removed: Boolean(c.removed),
    actions: actionsOf(c),
  };
};

const decorate = async (cases) => {
  const people = await loadPeople(cases.flatMap((c) => [c.authorId, ...(c.recipientIds ?? [])]));
  const admins = await loadAdmins(cases.flatMap((c) => [c.assigneeId, c.decidedBy]));
  return cases.map((c) => rowOf(c, people, admins));
};

// --- list ------------------------------------------------------------------------

const statusFilter = (raw) => {
  const want = String(raw ?? 'all');
  if (want === 'all') return null;
  if (want === 'closed') return new Set(['removed', 'resolved', 'dismissed']);
  const list = want.split(',').map((s) => s.trim()).filter((s) => STATUSES.includes(s));
  if (!list.length) throw new ApiError(400, `status must be all, closed or one of ${STATUSES.join(', ')}`, undefined, 'VALIDATION_FAILED');
  return new Set(list);
};

/**
 * GET /admin/content?type=all|post|comment|story|chat|card&status=all|open|in_review|closed|…
 *   &reason=<code or label>&severity=high|medium|low&assignee=me|unassigned|<adminId>&q=
 *   &sort=priority|newest&closedDays=90&page&limit
 * The type counts (`counts`) follow every filter except type, like the tabs.
 */
export const listContent = asyncHandler(async (req, res) => {
  const type = String(req.query.type ?? 'all');
  if (type !== 'all' && !CONTENT_TYPES.includes(type)) {
    throw new ApiError(400, `type must be all or one of ${CONTENT_TYPES.join(', ')}`, undefined, 'VALIDATION_FAILED');
  }
  const statuses = statusFilter(req.query.status);
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const { cases, unavailable } = await loadAll(req.query.closedDays ?? 90);
  let rows = await decorate(cases.slice(0, MAX_LIST));

  const reason = req.query.reason ? String(req.query.reason).toLowerCase() : null;
  const severity = req.query.severity ? String(req.query.severity) : null;
  const assignee = req.query.assignee ? String(req.query.assignee) : null;
  const q = String(req.query.q ?? '').trim().toLowerCase();

  const hasReason = (r) => r.reasons.some((x) => x.code === reason || x.label?.toLowerCase() === reason) || r.reason === reason;
  // Everything but the reason filter, so the Reason dropdown keeps every choice
  // while one reason is picked.
  rows = rows.filter((r) => {
    if (statuses && !statuses.has(r.status)) return false;
    if (severity && r.severity !== severity) return false;
    if (assignee === 'me' && r.assignee?.id !== String(req.user.id)) return false;
    if (assignee === 'unassigned' && r.assignee) return false;
    if (assignee && assignee !== 'me' && assignee !== 'unassigned' && r.assignee?.id !== assignee) return false;
    if (q) {
      const hay = [r.title, r.body, r.author?.name, r.author?.username, r.recipient?.name, r.recipient?.username, r.reasonLabel, r.id]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // One entry per code (the same code can carry different labels across sources;
  // the first label seen wins), so each dropdown value is unique.
  const reasonsByCode = new Map();
  for (const x of rows.flatMap((r) => r.reasons)) if (!reasonsByCode.has(x.code ?? x.label)) reasonsByCode.set(x.code ?? x.label, x);
  const reasons = [...reasonsByCode.values()].sort((a, b) => a.label.localeCompare(b.label));
  if (reason) rows = rows.filter(hasReason);

  const counts = { all: rows.length, ...Object.fromEntries(CONTENT_TYPES.map((t) => [t, rows.filter((r) => r.type === t).length])) };
  if (type !== 'all') rows = rows.filter((r) => r.type === type);

  const newest = (a, b) => new Date(b.lastReportedAt ?? 0) - new Date(a.lastReportedAt ?? 0);
  rows.sort(
    req.query.sort === 'newest'
      ? newest
      : (a, b) =>
          Number(OPEN.has(b.status)) - Number(OPEN.has(a.status)) ||
          (OPEN.has(a.status) ? SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] : 0) ||
          newest(a, b)
  );

  const total = rows.length;
  res.status(200).json({
    success: true,
    data: rows.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), counts, reasons, unavailable },
  });
});

/** GET /admin/content/stats — the page header and the sidebar badge. */
export const contentStats = asyncHandler(async (req, res) => {
  const { cases, unavailable } = await loadAll(30);
  const open = cases.filter((c) => OPEN.has(c.status));
  const week = Date.now() - 7 * 86_400_000;
  const oldest = open.reduce((min, c) => Math.min(min, new Date(c.firstReportedAt ?? Date.now()).getTime()), Date.now());
  res.status(200).json({
    success: true,
    data: {
      open: open.length,
      unassigned: open.filter((c) => c.status === 'open').length,
      inReview: open.filter((c) => c.status === 'in_review').length,
      highSeverityOpen: open.filter((c) => severityOf(c) === 'high').length,
      openByType: Object.fromEntries(CONTENT_TYPES.map((t) => [t, open.filter((c) => c.type === t).length])),
      oldestOpenHours: open.length ? Math.floor((Date.now() - oldest) / 3_600_000) : null,
      removedLast7Days: cases.filter((c) => c.status === 'removed' && new Date(c.decidedAt ?? 0).getTime() >= week).length,
      decidedLast7Days: cases.filter((c) => !OPEN.has(c.status) && new Date(c.decidedAt ?? 0).getTime() >= week).length,
      unavailable,
    },
  });
});

// --- one case ----------------------------------------------------------------------

const fetchCase = async (id) => {
  const src = sourceOf(id);
  return src.remote ? unwrap(await src.remote.get(id)) : getCardCase(id);
};

/**
 * GET /admin/content/:id — the row, the content itself (`preview`), every report
 * with its reporter, and the author's standing (strikes, hosting, ban).
 */
export const getContent = asyncHandler(async (req, res) => {
  const found = await fetchCase(req.params.id);
  const c = found.case;
  const senderIds = (found.preview?.messages ?? []).map((m) => m.senderId);
  const people = await loadPeople([c.authorId, ...(c.recipientIds ?? []), ...found.reports.map((r) => r.reporterId), ...senderIds]);
  const admins = await loadAdmins([c.assigneeId, c.decidedBy]);
  const standing = c.authorId ? await AccountModeration.findOne({ userId: String(c.authorId) }).lean() : null;

  const preview = found.preview
    ? {
        ...found.preview,
        ...(found.preview.messages
          ? { messages: found.preview.messages.map((m) => ({ ...m, sender: personOf(people, m.senderId) })) }
          : {}),
      }
    : null;

  res.status(200).json({
    success: true,
    data: {
      ...rowOf(c, people, admins),
      preview,
      reportDetails: found.reports.map((r) => ({
        id: r.id,
        reporter: personOf(people, r.reporterId),
        reason: r.reason,
        reasonLabel: reasonLabel(c.type, r.reason),
        said: r.note ?? null,
        status: r.status,
        decision: r.decision,
        createdAt: r.createdAt,
      })),
      authorStanding: c.authorId
        ? { strikes: standing?.strikes ?? 0, hostingSuspended: hostingSuspendedNow(standing), banned: Boolean(standing?.banned) }
        : null,
    },
  });
});

const auditTarget = (row) => ({ type: 'content', id: row.id, label: `${row.title} · ${handle(row.author)}`.slice(0, 300) });

/**
 * POST /admin/content/:id/assign { assigneeId? } — no body = assign to me;
 * { assigneeId: null } = unassign. Open cases only.
 */
export const assignContent = asyncHandler(async (req, res) => {
  const id = req.params.id;
  const assigneeId = req.body && Object.hasOwn(req.body, 'assigneeId') ? (req.body.assigneeId ? String(req.body.assigneeId) : null) : String(req.user.id);
  const src = sourceOf(id);
  const out = src.remote ? unwrap(await src.remote.assign(id, assigneeId)) : await assignCardCase(id, assigneeId);
  const [row] = await decorate([out.case]);
  auditReq(req, {
    action: assigneeId ? 'content.assigned' : 'content.unassigned',
    summary: assigneeId ? (assigneeId === String(req.user.id) ? 'Assigned content report to self' : `Assigned content report to ${row.assignee?.name ?? assigneeId}`) : 'Unassigned content report',
    tone: 'system',
    category: 'moderation',
    reversible: true,
    target: auditTarget(row),
    service: 'user-service',
  });
  res.locals.audited = true;
  res.status(200).json({ success: true, data: row });
});

/**
 * POST /admin/content/:id/decision { decision: remove|warn|dismiss|reopen, note? }
 *   remove   takes the post / comment / card down and closes its reports
 *            (a chat cannot be removed: warn or dismiss)
 *   warn     keeps it, closes the reports, and adds a strike to the author
 *            (account_warning notification; the 3-strike rule applies)
 *   dismiss  keeps it, closes the reports
 *   reopen   puts the last decision's reports back to open; a removal is
 *            undone (a removed team card cannot come back). A strike stays.
 */
export const decideContent = asyncHandler(async (req, res) => {
  const id = req.params.id;
  const decision = String(req.body?.decision ?? '');
  if (!CASE_DECISIONS.includes(decision)) {
    throw new ApiError(400, `decision must be one of ${CASE_DECISIONS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  }
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  const adminId = String(req.user.id);

  // The reason text the author sees on a removed card, and the strike's reason.
  const before = await fetchCase(id);
  const label = reasonLabel(before.case.type, before.case.reason) ?? 'reports';
  const src = sourceOf(id);
  const body = { decision, adminId, note, removeReason: note || `Removed after reports: ${label}` };
  const out = src.remote ? unwrap(await src.remote.decide(id, body)) : await decideCardCase(id, body);

  let strike = null;
  if (decision === 'warn' && out.authorId) {
    const noun = nounOf(before.case);
    strike = await addStrike({
      userId: String(out.authorId),
      title: `Warning for ${noun === 'chat messages' ? noun : `a ${noun}`}`,
      reason: [label, note].filter(Boolean).join(' · '),
      by: { id: adminId, adminRole: req.user.adminRole ?? null },
      meta: { contentId: id },
      preview: `A warning from the chum team about your ${noun}: ${label}.`,
    });
  }

  const [row] = await decorate([out.case]);
  const noun = nounOf(before.case);
  const summary = {
    remove: `Removed ${noun} · ${label}`,
    warn: `Warned author of ${noun} · strike ${strike?.strikes ?? '—'}`,
    dismiss: `Dismissed ${noun} report`,
    reopen: `Reopened ${noun} report${out.restored ? ' and restored it' : ''}`,
  }[decision];
  auditReq(req, {
    action: { remove: 'content.removed', warn: 'content.warned', dismiss: 'content.dismissed', reopen: 'content.reopened' }[decision],
    summary,
    tone: decision === 'remove' ? 'danger' : decision === 'warn' ? 'warning' : 'neutral',
    category: decision === 'warn' ? 'enforcement' : 'moderation',
    reversible: decision !== 'warn',
    reason: note ?? label,
    target: auditTarget(row),
    meta: { decision, restored: out.restored || undefined, strikes: strike?.strikes, autoSuspended: strike?.autoSuspended ?? undefined },
    service: 'user-service',
  });
  res.locals.audited = true;

  const message = {
    remove: `${noun[0].toUpperCase()}${noun.slice(1)} removed.`,
    warn: `Warning sent. The author now has ${strike?.strikes ?? '?'} strike${strike?.strikes === 1 ? '' : 's'}.${strike?.autoSuspended ? ' Hosting paused automatically.' : ''}`,
    dismiss: 'Report dismissed.',
    reopen: !out.restored
      ? 'Report reopened.'
      : out.outcome === 'archived'
        ? 'Report reopened. The card is back in the owner’s Archived.'
        : 'Report reopened and the content is back.',
  }[decision];
  res.status(200).json({ success: true, message, data: { ...row, strike, restored: Boolean(out.restored), ...(out.outcome ? { outcome: out.outcome, archivedBecause: out.archivedBecause ?? null } : {}) } });
});
