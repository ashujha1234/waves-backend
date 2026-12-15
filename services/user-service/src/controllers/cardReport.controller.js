import { CARD_ALLOWANCE, Card } from '../models/card.model.js';
import { AccountModeration } from '../models/moderation.model.js';
import { CardReport } from '../models/cardReport.model.js';
import { Profile } from '../models/profile.model.js';
import { TeamMember } from '../models/teamMember.model.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';
import { buildPublicUrl } from '../utils/storage.js';
import { ensurePrimary, readCardBySlug } from './card.controller.js';
import { snapshotOf } from './savedCard.controller.js';

/**
 * Report a card (BE-9), and the reviewer's side of it: a queue grouped by card,
 * the reports on one card, dismiss / action one report, take a card down and
 * put it back.
 */

/**
 * POST /cards/slug/:slug/report { reason, note? } — "Send report".
 * Only a card the reporter can open. Reporting the same card again answers 200
 * with the first report; nothing is added.
 */
export const reportCard = asyncHandler(async (req, res) => {
  const reporterId = req.user.id;
  const { slug } = req.params;

  const existing = await CardReport.findOne({ slug, reporterId });
  if (existing) {
    return res.status(200).json({ success: true, data: { id: existing.id, status: existing.status, alreadyReported: true } });
  }

  const found = await readCardBySlug(slug, reporterId, { count: false });
  if (!found) throw new ApiError(404, 'That card is not available');
  if (found.ref.ownerId === reporterId) throw new ApiError(409, 'This is your own card', undefined, 'OWN_CARD');

  let report;
  try {
    report = await CardReport.create({
      slug,
      cardId: found.ref.cardId,
      teamMemberId: found.ref.teamMemberId,
      ownerId: found.ref.ownerId,
      reporterId,
      reason: req.body.reason,
      note: req.body.note || null,
      snapshot: snapshotOf(found.data),
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    report = await CardReport.findOne({ slug, reporterId });
    return res.status(200).json({ success: true, data: { id: report.id, status: report.status, alreadyReported: true } });
  }
  res.status(201).json({ success: true, data: { id: report.id, status: report.status, alreadyReported: false } });
});

// --- Reviewer -------------------------------------------------------------------

/** What the reviewer sees of the card now (it may have changed since the reports). */
export const targetNow = async (slug) => {
  const card = await Card.findOne({ slug });
  if (card) {
    return {
      type: 'card',
      cardId: String(card._id),
      kind: card.kind,
      title: card.title,
      name: card.name,
      role: card.role,
      company: card.work?.company ?? null,
      photoUrl: buildPublicUrl(card.photoKey),
      isActive: card.isActive,
      status: card.status,
      removed: Boolean(card.moderation?.removedAt),
      moderation: card.moderation ?? null,
    };
  }
  const row = await TeamMember.findOne({ slug });
  if (row) {
    const business = await Card.findById(row.businessCardId).select('work title');
    return {
      type: 'team',
      teamMemberId: String(row._id),
      name: row.name,
      role: row.role,
      company: business?.work?.company ?? business?.title ?? null,
      status: row.status,
      removed: row.status !== 'joined',
    };
  }
  return { type: 'gone', removed: true };
};

const ownerOf = async (userId) => {
  const profile = await Profile.findOne({ userId }).select('userId fullName displayName username status').lean();
  return profile
    ? { userId, displayName: profile.displayName || profile.fullName || null, username: profile.username ?? null, status: profile.status ?? 'active' }
    : { userId };
};

/**
 * GET /admin/card-reports?status=open|actioned|dismissed|all — grouped by card,
 * so one card many people reported is one row. Busiest first.
 */
export const adminListCardReports = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const status = req.query.status || 'open';
  const match = status === 'all' ? {} : { status };

  const [rows, totalRows] = await Promise.all([
    CardReport.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$slug',
          reports: { $sum: 1 },
          reasons: { $addToSet: '$reason' },
          ownerId: { $first: '$ownerId' },
          firstReportedAt: { $min: '$createdAt' },
          lastReportedAt: { $max: '$createdAt' },
        },
      },
      { $sort: { reports: -1, lastReportedAt: -1 } },
      { $skip: (q.page - 1) * q.limit },
      { $limit: q.limit },
    ]),
    CardReport.aggregate([{ $match: match }, { $group: { _id: '$slug' } }, { $count: 'n' }]),
  ]);

  const data = await Promise.all(
    rows.map(async (row) => ({
      slug: row._id,
      reports: row.reports,
      reasons: row.reasons,
      firstReportedAt: row.firstReportedAt,
      lastReportedAt: row.lastReportedAt,
      owner: await ownerOf(row.ownerId),
      card: await targetNow(row._id),
    }))
  );
  res.status(200).json({ success: true, data, meta: pageMeta(q, totalRows[0]?.n ?? 0) });
});

/** GET /admin/card-reports/cards/:slug — the card now, and every report on it with what each reporter saw. */
export const adminGetCardReports = asyncHandler(async (req, res) => {
  const { slug } = req.params;
  const reports = await CardReport.find({ slug }).sort({ createdAt: -1 });
  if (!reports.length) throw new ApiError(404, 'No reports for that card');
  res.status(200).json({
    success: true,
    data: {
      slug,
      owner: await ownerOf(reports[0].ownerId),
      card: await targetNow(slug),
      reports: reports.map((report) => report.toJSON()),
    },
  });
});

/** PATCH /admin/card-reports/:id { status: actioned|dismissed, reviewNote? } */
export const adminReviewCardReport = asyncHandler(async (req, res) => {
  const report = await CardReport.findById(req.params.id).catch(() => null);
  if (!report) throw new ApiError(404, 'Report not found');
  report.status = req.body.status;
  report.reviewNote = req.body.reviewNote ?? null;
  report.reviewedBy = req.user.id;
  report.reviewedAt = new Date();
  await report.save();
  res.status(200).json({ success: true, data: report.toJSON() });
});

const closeOpenReports = (slug, reviewer, note) =>
  CardReport.updateMany(
    { slug, status: 'open' },
    { $set: { status: 'actioned', reviewedBy: reviewer, reviewedAt: new Date(), reviewNote: note } }
  );

/**
 * POST /admin/cards/:slug/remove { reason } — take a card down.
 *
 * An own card is switched off and locked: links and scans answer "unavailable"
 * like an archived card, the owner still sees it (with `moderation`) and cannot
 * switch it back on. A team card ends for that member. The owner is told why;
 * never who reported. Open reports on it are marked actioned.
 */
export const adminRemoveCard = asyncHandler(async (req, res) => {
  const data = await removeCardBySlug({ slug: req.params.slug, reason: req.body.reason, reviewer: req.user.id });
  res.status(200).json({ success: true, data });
});

/** Take a card down (adminRemoveCard, and the Content queue's "Remove card", AD-8). Throws ApiError. */
export const removeCardBySlug = async ({ slug, reason, reviewer }) => {
  const card = await Card.findOne({ slug });
  if (card) {
    if (card.moderation?.removedAt) throw new ApiError(409, 'That card is already removed', undefined, 'ALREADY_REMOVED');
    const wasPrimary = card.isPrimary;
    // Remember how it stood, so an undo can put it back live (restoreCardBySlug).
    const wasActive = card.status === 'published' && card.isActive === true && !card.archivedAt;
    card.moderation = { removedAt: new Date(), reason, by: reviewer, wasActive, wasPrimary: Boolean(wasPrimary) };
    card.isActive = false;
    card.isPrimary = false;
    card.archivedAt = card.archivedAt ?? new Date();
    await card.save();
    if (wasPrimary) await ensurePrimary(card.userId);
    await closeOpenReports(slug, reviewer, reason);
    notify({
      userId: card.userId,
      type: 'card_removed',
      subject: { kind: 'card', id: String(card._id), preview: `Your card "${card.title}" was removed: ${reason}`.slice(0, 160) },
      deepLink: `/card-studio/${card._id}`,
    });
    return { slug, type: 'card', removed: true, moderation: card.moderation };
  }

  const row = await TeamMember.findOne({ slug, status: 'joined' });
  if (!row) throw new ApiError(404, 'That card is not found, or already gone');
  row.status = 'removed';
  row.endedAt = new Date();
  await row.save();
  await closeOpenReports(slug, reviewer, reason);
  notify({
    userId: row.memberUserId,
    type: 'card_removed',
    subject: { kind: 'card', id: String(row._id), preview: `Your team card was removed: ${reason}`.slice(0, 160) },
    deepLink: '/cards',
  });
  return { slug, type: 'team', removed: true };
};

/**
 * POST /admin/cards/:slug/restore — undo a removal. A card that was live goes
 * live again at once (see restoreCardBySlug); it stays archived only when the
 * owner has no free slot or cards are paused on the account.
 * A team card cannot be brought back: the owner invites them again.
 */
export const adminRestoreCard = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await restoreCardBySlug(req.params.slug) });
});

/**
 * Was the card live when it was taken down? Removals from 6 Dec on record it;
 * for older ones, the removal set archivedAt at the same moment only if the
 * card had not been archived before.
 */
/** Same as card.controller's LIVE: what takes one of the CARD_ALLOWANCE slots. */
const LIVE_CARD = { isActive: true, status: { $ne: 'draft' } };

const wasLiveBeforeRemoval = (card) => {
  const m = card.moderation;
  if (typeof m?.wasActive === 'boolean') return m.wasActive;
  if (card.status !== 'published' || !card.archivedAt || !m?.removedAt) return false;
  return Math.abs(new Date(card.archivedAt) - new Date(m.removedAt)) < 5000;
};

/**
 * Undo a removal (adminRestoreCard, admin Unhide, and reopening a removed card
 * in the Content queue, AD-8). Throws ApiError.
 *
 * 6 Dec (user): the card goes back the way it was. Live before → live again
 * now, primary again if the owner has no other primary. It comes back
 * archived instead when it was archived before, when all CARD_ALLOWANCE slots
 * are in use, or when the team paused cards on the account (AD-11).
 * Returns `outcome` 'live' | 'archived' and, if archived, `archivedBecause`
 * 'was_archived' | 'no_slot' | 'cards_suspended'.
 */
export const restoreCardBySlug = async (slug) => {
  const card = await Card.findOne({ slug });
  if (!card) throw new ApiError(409, 'Only an own card can be restored; a team card is invited again', undefined, 'NOT_RESTORABLE');
  if (!card.moderation?.removedAt) throw new ApiError(409, 'That card is not removed', undefined, 'NOT_REMOVED');

  const wasLive = wasLiveBeforeRemoval(card);
  const wasPrimary = Boolean(card.moderation.wasPrimary);
  let archivedBecause = wasLive ? null : 'was_archived';
  if (wasLive) {
    const paused = await AccountModeration.exists({ userId: String(card.userId), cardsSuspended: true });
    if (paused) archivedBecause = 'cards_suspended';
    else {
      const live = await Card.countDocuments({ userId: card.userId, ...LIVE_CARD, _id: { $ne: card._id } });
      if (live >= CARD_ALLOWANCE) archivedBecause = 'no_slot';
    }
  }

  card.moderation = null;
  if (!archivedBecause) {
    card.isActive = true;
    card.archivedAt = null;
  }
  await card.save();
  if (!archivedBecause) {
    const otherPrimary = await Card.exists({ userId: card.userId, isPrimary: true, ...LIVE_CARD, _id: { $ne: card._id } });
    if (wasPrimary && !otherPrimary) await Card.updateOne({ _id: card._id }, { $set: { isPrimary: true } }).catch(() => {});
    else await ensurePrimary(card.userId);
  }

  const preview = !archivedBecause
    ? `Good news: your card "${card.title}" is back and visible again.`
    : archivedBecause === 'no_slot'
      ? `Your card "${card.title}" is back in Archived. All ${CARD_ALLOWANCE} cards are in use: archive one to share it again.`
      : `Your card "${card.title}" is back in Archived.`;
  notify({
    userId: card.userId,
    type: 'card_restored',
    subject: { kind: 'card', id: String(card._id), preview: preview.slice(0, 160) },
    deepLink: `/card-studio/${card._id}`,
  });
  return {
    slug: card.slug,
    type: 'card',
    removed: false,
    isActive: card.isActive,
    outcome: archivedBecause ? 'archived' : 'live',
    archivedBecause,
  };
};
