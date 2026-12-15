import { removeCardBySlug, restoreCardBySlug, targetNow } from '../controllers/cardReport.controller.js';
import { CardReport } from '../models/cardReport.model.js';
import { ApiError } from '../utils/ApiError.js';
import {
  caseState,
  caseWindow,
  checkDecision,
  decidedConsole,
  notFound,
  publicState,
} from '../utils/contentCase.js';

/**
 * AD-8 Content queue — reported cards (BE-9), user-service's own half. Same
 * contract as the feed-service and chat-service internal providers
 * (/internal/admin/content-cases), called in-process. Case id: `card-<slug>`.
 */

// A card report closed before the console existed.
const legacy = (removed) => (r) => (r.status === 'dismissed' ? 'dismissed' : removed ? 'removed' : 'warned');

const slugOf = (caseId) => {
  const m = /^card-(.{1,120})$/.exec(String(caseId ?? ''));
  if (!m) throw notFound();
  return m[1];
};

const caseOf = (slug, reports, now) => {
  const removed = Boolean(now?.removed);
  const state = caseState(reports, legacy(removed));
  // What the reporters saw (newest report's snapshot), else the card now.
  const seen = [...reports].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).find((r) => r.snapshot)?.snapshot ?? null;
  return {
    id: `card-${slug}`,
    type: 'card',
    targetId: slug,
    authorId: reports[0]?.ownerId ?? null,
    cardKind: now?.type === 'team' ? 'team' : (now?.kind ?? seen?.kind ?? null),
    cardTitle: now?.title ?? seen?.title ?? null,
    name: now?.name ?? seen?.name ?? null,
    role: now?.role ?? seen?.role ?? null,
    company: now?.company ?? seen?.company ?? null,
    body: [seen?.role ?? now?.role, seen?.company ?? now?.company].filter(Boolean).join(' · ') || null,
    thumbnailUrl: now?.photoUrl ?? seen?.photoUrl ?? null,
    exists: now?.type !== 'gone',
    removed,
    canRemove: now?.type !== 'gone' && !removed,
    ...publicState(state),
  };
};

export const listCardCases = async ({ closedDays } = {}) => {
  const slugs = await CardReport.distinct('slug', caseWindow(closedDays));
  if (!slugs.length) return [];
  const reports = await CardReport.find({ slug: { $in: slugs } }).lean();
  const bySlug = new Map();
  for (const r of reports) {
    if (!bySlug.has(r.slug)) bySlug.set(r.slug, []);
    bySlug.get(r.slug).push(r);
  }
  return Promise.all(slugs.map(async (slug) => caseOf(slug, bySlug.get(slug) ?? [], await targetNow(slug))));
};

const loadCase = async (caseId) => {
  const slug = slugOf(caseId);
  const reports = await CardReport.find({ slug }).lean();
  if (!reports.length) throw notFound();
  const now = await targetNow(slug);
  return { slug, reports, now, state: caseState(reports, legacy(Boolean(now?.removed))) };
};

export const getCardCase = async (caseId) => {
  const c = await loadCase(caseId);
  const sorted = [...c.reports].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return {
    case: caseOf(c.slug, c.reports, c.now),
    preview: {
      // What the newest reporter saw, and the card as it is now (the owner may have edited it).
      seen: sorted.find((r) => r.snapshot)?.snapshot ?? null,
      now: c.now,
    },
    reports: sorted.map((r) => ({
      id: String(r._id),
      reporterId: r.reporterId,
      reason: r.reason,
      note: r.note ?? null,
      status: r.status === 'open' ? 'open' : 'closed',
      decision: r.console?.decision ?? null,
      createdAt: r.createdAt,
    })),
  };
};

export const assignCardCase = async (caseId, assigneeId) => {
  const c = await loadCase(caseId);
  if (c.state.status !== 'open' && c.state.status !== 'in_review') {
    throw new ApiError(409, 'This report is closed. Reopen it first.', { code: 'CASE_CLOSED' }, 'CASE_CLOSED');
  }
  await CardReport.updateMany(
    { _id: { $in: c.state.round.map((r) => r._id) } },
    { $set: { console: assigneeId ? { assigneeId: String(assigneeId), assignedAt: new Date() } : null } }
  );
  const again = await loadCase(caseId);
  return { case: caseOf(again.slug, again.reports, again.now) };
};

/**
 * remove: the card is taken down like POST /admin/cards/:slug/remove (the owner
 * is told why). reopen after a removal puts an own card back the way it was
 * (live again if it was live, see restoreCardBySlug); a
 * team card cannot come back, so its reports reopen and the card stays gone.
 */
export const decideCardCase = async (caseId, { decision, adminId, note, removeReason }) => {
  const c = await loadCase(caseId);
  checkDecision(c.state, decision, { canRemove: c.now?.type !== 'gone' && !c.now?.removed });
  const roundIds = c.state.round.map((r) => r._id);
  let restored = false;
  let restoredAs = null;

  if (decision === 'reopen') {
    await CardReport.updateMany(
      { _id: { $in: roundIds } },
      { $set: { status: 'open', console: null, reviewedBy: null, reviewedAt: null, reviewNote: null } }
    );
    if (c.state.decision === 'removed' && c.now?.type === 'card' && c.now.removed) {
      const r = await restoreCardBySlug(c.slug);
      restored = true;
      restoredAs = { outcome: r?.outcome ?? null, archivedBecause: r?.archivedBecause ?? null };
    }
  } else {
    const stamp = decidedConsole(c.state, decision, { adminId, note });
    if (decision === 'remove') {
      await removeCardBySlug({ slug: c.slug, reason: removeReason, reviewer: adminId ? String(adminId) : null });
    }
    await CardReport.updateMany(
      { _id: { $in: roundIds } },
      {
        $set: {
          status: decision === 'dismiss' ? 'dismissed' : 'actioned',
          reviewedBy: adminId ? String(adminId) : null,
          reviewedAt: stamp.decidedAt,
          reviewNote: stamp.note,
          console: stamp,
        },
      }
    );
  }
  const again = await loadCase(caseId);
  return { case: caseOf(again.slug, again.reports, again.now), authorId: c.reports[0]?.ownerId ?? null, restored, ...(restoredAs ?? {}) };
};
