import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { auditReq } from '../middlewares/adminAudit.js';
import { Card, businessVerified, fieldVisibility } from '../models/card.model.js';
import { CardReport } from '../models/cardReport.model.js';
import { CardScan } from '../models/cardScan.model.js';
import { AccountModeration, ModerationEvent, hostingSuspendedNow } from '../models/moderation.model.js';
import { Profile } from '../models/profile.model.js';
import { SavedCard } from '../models/savedCard.model.js';
import { ACTIVE_TEAM_STATUSES, TeamMember } from '../models/teamMember.model.js';
import { decideCardCase, getCardCase } from '../services/contentCards.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';
import { addStrike } from './adminUsers.controller.js';
import { removeCardBySlug, restoreCardBySlug } from './cardReport.controller.js';

/**
 * AD-11 Cards — the console's Cards page: every published card and team card,
 * its badge, reach (views / scans / saves) and reports, and what the team can do
 * to one card or its owner.
 *
 * A row's id is the card's slug (own cards and team cards both have one).
 * Types: general, professional, company, business, business_team.
 * Badge: work_email (valid work-email check), verified_business, self_declared
 * (a Professional card, or a Company card without a valid work email), none.
 * Status: live, reported (open reports), hidden (taken down by the team),
 * off (archived by the owner / a team card that ended).
 *
 * Reports on a card are the Content queue's case `card-<slug>` (AD-8): keep,
 * assign and reopen go through /admin/content/:id. Here: hide (remove), unhide,
 * remove a claimed team / company name, and pause the owner's new cards.
 */

const TABS = ['all', 'general', 'professional', 'company', 'business', 'reported', 'hidden'];
const HIGH_REASONS = new Set(['impersonation', 'offensive']);
const DAY = 86_400_000;
const LIVE = { status: 'published', isActive: true, 'moderation.removedAt': { $in: [null, undefined] } };

const typeOf = (row) => (row.src === 'team' ? 'business_team' : ['personal', 'social'].includes(row.kind) ? 'general' : row.kind);
const TYPE_LABEL = { general: 'General', professional: 'Professional', company: 'Company', business: 'Business', business_team: 'Business team' };

const badgeOf = (card, now = Date.now()) => {
  if (card.badge?.type === 'work_email' && card.badge.expiresAt && new Date(card.badge.expiresAt).getTime() > now) return { kind: 'work_email', domain: card.badge.domain };
  if (card.kind === 'business' && businessVerified(card)) return { kind: 'verified_business' };
  if (card.kind === 'professional' || card.kind === 'company') return { kind: 'self_declared' };
  return { kind: 'none' };
};

const subtitleOf = (c) => {
  if (c.src === 'team') return [c.role, c.company].filter(Boolean).join(' · ') || null;
  if (c.kind === 'business') return [c.role ?? 'Owner', c.work?.company].filter(Boolean).join(' · ');
  if (c.kind === 'company' || c.kind === 'professional') return [c.role ?? c.work?.profession, c.work?.company].filter(Boolean).join(' · ') || null;
  return [c.general?.activity ?? c.general?.categoryLabel, c.role, c.general?.team].filter(Boolean).join(' · ') || null;
};

/** The thing a card claims beyond its owner: a club / team on a General card, a company on a Professional one. */
const claimOf = (c) => {
  if (c.src === 'team') return null;
  if ((c.kind === 'general' || c.kind === 'personal' || c.kind === 'social') && c.general?.team) return { field: 'team', value: c.general.team };
  if (c.kind === 'professional' && c.work?.company) return { field: 'company', value: c.work.company };
  return null;
};

// --- loading -------------------------------------------------------------------------

/** Own cards + team cards in one stream (team cards carry their business's name). */
const cardPipeline = (cardMatch, teamMatch) => [
  { $match: cardMatch },
  { $addFields: { src: 'card' } },
  {
    $unionWith: {
      coll: TeamMember.collection.name,
      pipeline: [
        { $match: teamMatch },
        { $lookup: { from: Card.collection.name, localField: 'businessCardId', foreignField: '_id', as: 'biz' } },
        {
          $project: {
            src: 'team',
            slug: 1,
            userId: '$memberUserId',
            ownerId: 1,
            name: 1,
            role: 1,
            status: 1,
            businessCardId: 1,
            company: { $arrayElemAt: ['$biz.work.company', 0] },
            bizPhotoKey: { $arrayElemAt: ['$biz.photoKey', 0] },
            publishedAt: { $ifNull: ['$joinedAt', '$createdAt'] },
            createdAt: 1,
          },
        },
      ],
    },
  },
];

const statusOf = (c, reportedSlugs) => {
  if (c.src === 'team') {
    if (c.status !== 'joined') return 'off';
  } else {
    if (c.moderation?.removedAt) return 'hidden';
    if (c.status !== 'published' || !c.isActive) return 'off';
  }
  return reportedSlugs.has(c.slug) ? 'reported' : 'live';
};

const openReportsBySlug = async (slugs) => {
  const rows = await CardReport.aggregate([
    { $match: { status: 'open', ...(slugs ? { slug: { $in: slugs } } : {}) } },
    { $group: { _id: '$slug', n: { $sum: 1 }, reasons: { $addToSet: '$reason' } } },
  ]);
  return new Map(rows.map((r) => [r._id, { reports: r.n, reasons: r.reasons, high: r.n >= 3 || r.reasons.some((x) => HIGH_REASONS.has(x)) }]));
};

const reachBySlug = async (slugs) => {
  if (!slugs.length) return new Map();
  const [scans, saves] = await Promise.all([
    CardScan.aggregate([{ $match: { slug: { $in: slugs } } }, { $group: { _id: '$slug', viewers: { $sum: 1 }, scans: { $sum: '$scans' } } }]),
    SavedCard.aggregate([{ $match: { slug: { $in: slugs } } }, { $group: { _id: '$slug', n: { $sum: 1 } } }]),
  ]);
  const out = new Map(slugs.map((s) => [s, { viewers: 0, scans: 0, saves: 0 }]));
  for (const r of scans) Object.assign(out.get(r._id) ?? {}, { viewers: r.viewers, scans: r.scans });
  for (const r of saves) if (out.has(r._id)) out.get(r._id).saves = r.n;
  return out;
};

const peopleOf = async (ids) => {
  const rows = await Profile.find({ userId: { $in: [...new Set(ids.filter(Boolean))] } }).select('userId fullName displayName username avatarKey').lean();
  return new Map(rows.map((p) => [p.userId, { userId: p.userId, name: p.displayName || p.fullName || null, username: p.username ?? null, avatarUrl: buildPublicUrl(p.avatarKey) }]));
};

const rowOf = (c, { people, reports, reach }) => {
  const type = typeOf(c);
  const owner = people.get(c.userId) ?? { userId: c.userId ?? null, name: null, username: null, avatarUrl: null };
  const rep = reports.get(c.slug) ?? null;
  const status = statusOf(c, new Set(reports.keys()));
  return {
    id: c.slug,
    cardId: c.src === 'card' ? String(c._id) : null,
    teamMemberId: c.src === 'team' ? String(c._id) : null,
    type,
    typeLabel: TYPE_LABEL[type],
    name: c.src === 'team' ? c.name : (c.name || owner.name || c.title),
    label: c.src === 'team' ? `${c.company ?? 'Team'} card` : `${c.title} card`,
    subtitle: subtitleOf(c),
    category: c.src === 'card' ? (c.general?.categoryLabel ?? c.work?.industry ?? null) : null,
    photoUrl: buildPublicUrl(c.src === 'team' ? c.bizPhotoKey : c.photoKey),
    owner,
    badge: c.src === 'team' ? { kind: 'verified_business' } : badgeOf(c),
    reach: reach.get(c.slug) ?? { viewers: 0, scans: 0, saves: 0 },
    status,
    report: rep ? { contentId: `card-${c.slug}`, reports: rep.reports, reasons: rep.reasons, severity: rep.high ? 'high' : 'medium' } : null,
    publishedAt: c.publishedAt ?? null,
    hidden: status === 'hidden' ? { at: c.moderation?.removedAt ?? c.endedAt ?? null, reason: c.moderation?.reason ?? null } : null,
  };
};

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// --- list + stats ----------------------------------------------------------------------

/**
 * GET /admin/cards?tab=all|general|professional|company|business|reported|hidden&q=&badge=&page&limit
 * Live and reported cards (and off ones only in tab=hidden? no: hidden = taken
 * down by the team). Newest published first.
 */
export const listCards = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'all');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const q = String(req.query.q ?? '').trim();
  const badge = req.query.badge ? String(req.query.badge) : null;

  // Search: card text, or the owner's name / username.
  let qCard = {};
  let qTeam = {};
  if (q) {
    const rx = new RegExp(escape(q), 'i');
    const owners = await Profile.find({ $or: [{ username: rx }, { fullName: rx }, { displayName: rx }] }).select('userId').limit(500).lean();
    const ownerIds = owners.map((p) => p.userId);
    qCard = { $or: [{ name: rx }, { title: rx }, { role: rx }, { 'work.company': rx }, { 'general.team': rx }, { 'general.activity': rx }, { slug: q }, { userId: { $in: ownerIds } }] };
    qTeam = { $or: [{ name: rx }, { role: rx }, { slug: q }, { memberUserId: { $in: ownerIds } }] };
  }

  const reports = await openReportsBySlug();
  const reportedSlugs = [...reports.keys()];
  const shown = { status: 'published', $or: [{ isActive: true }, { 'moderation.removedAt': { $ne: null } }] };
  const kindMatch = {
    all: {},
    general: { kind: { $in: ['general', 'personal', 'social'] } },
    professional: { kind: 'professional' },
    company: { kind: 'company' },
    business: { kind: 'business' },
    reported: { slug: { $in: reportedSlugs }, ...LIVE },
    hidden: { 'moderation.removedAt': { $ne: null } },
  }[tab];
  const teamTab = { all: { status: 'joined' }, business: { status: 'joined' }, reported: { status: 'joined', slug: { $in: reportedSlugs } } }[tab];
  const badgeMatch = badge === 'work_email' ? { 'badge.type': 'work_email', 'badge.expiresAt': { $gt: new Date() } } : badge === 'verified_business' ? { kind: 'business', 'businessCheck.status': 'approved' } : {};

  const cardMatch = { $and: [tab === 'hidden' ? {} : shown, kindMatch, qCard, badgeMatch] };
  const teamMatch = teamTab && (!badge || badge === 'verified_business') ? { $and: [teamTab, qTeam, { slug: { $type: 'string' } }] } : { _id: null };
  const [counted] = await Card.aggregate([...cardPipeline(cardMatch, teamMatch), { $count: 'n' }]);
  const rows = await Card.aggregate([...cardPipeline(cardMatch, teamMatch), { $sort: { publishedAt: -1, createdAt: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit }]);

  const [people, reach] = await Promise.all([peopleOf(rows.map((r) => r.userId)), reachBySlug(rows.map((r) => r.slug))]);
  const data = rows.map((c) => rowOf(c, { people, reports, reach }));
  res.status(200).json({ success: true, data, meta: { page, limit, total: counted?.n ?? 0, totalPages: Math.max(1, Math.ceil((counted?.n ?? 0) / limit)), tab } });
});

/** GET /admin/cards/stats — the four tiles and the tab counts. */
export const cardStats = asyncHandler(async (req, res) => {
  const now = new Date();
  const live = { status: 'published', isActive: true, 'moderation.removedAt': { $in: [null, undefined] } };
  const [total, thisWeek, workEmail, businesses, teamCards, hidden, byKind, reports] = await Promise.all([
    Card.countDocuments(live),
    Card.countDocuments({ ...live, publishedAt: { $gte: new Date(Date.now() - 7 * DAY) } }),
    Card.countDocuments({ ...live, 'badge.type': 'work_email', 'badge.expiresAt': { $gt: now } }),
    Card.find({ ...live, kind: 'business', 'businessCheck.status': { $in: ['approved', 'pending', 'needs_changes'] } }).select('kind businessCheck work').lean(),
    TeamMember.countDocuments({ status: 'joined' }),
    Card.countDocuments({ 'moderation.removedAt': { $ne: null } }),
    Card.aggregate([{ $match: live }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
    openReportsBySlug(),
  ]);
  const kinds = Object.fromEntries(byKind.map((k) => [k._id, k.n]));
  res.status(200).json({
    success: true,
    data: {
      total: total + teamCards,
      ownCards: total,
      thisWeek,
      workEmail,
      verifiedBusinesses: businesses.filter((c) => businessVerified(c)).length,
      teamCards,
      reported: reports.size,
      reportedHigh: [...reports.values()].filter((r) => r.high).length,
      hidden,
      byType: {
        general: (kinds.general ?? 0) + (kinds.personal ?? 0) + (kinds.social ?? 0),
        professional: kinds.professional ?? 0,
        company: kinds.company ?? 0,
        business: (kinds.business ?? 0) + teamCards,
      },
      cardsSuspendedUsers: await AccountModeration.countDocuments({ cardsSuspended: true }),
    },
  });
});

// --- one card ------------------------------------------------------------------------

const loadRow = async (slug) => {
  const [c] = await Card.aggregate(cardPipeline({ slug }, { slug, status: { $in: ACTIVE_TEAM_STATUSES.concat(['removed', 'left', 'closed', 'cancelled', 'declined']) } }));
  if (!c) throw new ApiError(404, 'Card not found', undefined, 'CARD_NOT_FOUND');
  const [people, reports, reach] = await Promise.all([peopleOf([c.userId, c.ownerId]), openReportsBySlug([slug]), reachBySlug([slug])]);
  return { c, people, row: rowOf(c, { people, reports, reach }) };
};

const actionsOf = (row, c, standing) => ({
  hide: row.status === 'live' || row.status === 'reported',
  unhide: row.status === 'hidden' && c.src === 'card',
  removeClaim: (row.status === 'live' || row.status === 'reported') && Boolean(claimOf(c)),
  suspendCards: Boolean(c.userId) && !standing?.cardsSuspended,
  allowCards: Boolean(standing?.cardsSuspended),
});

/**
 * GET /admin/cards/:slug — the card as people see it (every field, hidden ones
 * marked), the owner and their standing, reach, and the report case.
 */
export const getCardAdmin = asyncHandler(async (req, res) => {
  const { c, people, row } = await loadRow(req.params.slug);
  const standing = c.userId ? await AccountModeration.findOne({ userId: c.userId }).lean() : null;
  const [ownerCards, caseData] = await Promise.all([
    c.userId ? Card.countDocuments({ userId: c.userId, status: 'published', isActive: true }) : 0,
    CardReport.exists({ slug: c.slug }).then((x) => (x ? getCardCase(`card-${c.slug}`).catch(() => null) : null)),
  ]);
  const reporterPeople = caseData ? await peopleOf(caseData.reports.map((r) => r.reporterId)) : new Map();
  const claim = claimOf(c);
  res.status(200).json({
    success: true,
    data: {
      ...row,
      card:
        c.src === 'card'
          ? {
              kind: c.kind,
              title: c.title,
              name: c.name,
              role: c.role,
              headline: c.headline ?? null,
              bio: c.bio ?? null,
              city: c.city ?? null,
              general: c.general ?? null,
              work: c.work ?? null,
              fields: (c.fields ?? []).map((f) => ({ kind: f.kind, label: f.label, value: f.value, visibility: fieldVisibility(f) })),
              galleryUrls: (c.galleryKeys ?? []).map((k) => buildPublicUrl(k)),
              theme: c.theme ?? null,
              reach: c.reach ?? null,
              isPrimary: Boolean(c.isPrimary),
              isActive: Boolean(c.isActive),
              shareUrl: `${env.storage.publicBaseUrl}/c/${c.slug}`,
              workEmailBadge: c.badge ?? null,
              businessCheck: c.businessCheck ?? null,
              moderation: c.moderation ?? null,
            }
          : {
              kind: 'business_team',
              name: c.name,
              role: c.role,
              company: c.company,
              businessCardId: String(c.businessCardId),
              businessOwner: people.get(c.ownerId) ?? { userId: c.ownerId },
              status: c.status,
              shareUrl: `${env.storage.publicBaseUrl}/c/${c.slug}`,
            },
      claim,
      ownerStanding: c.userId
        ? {
            strikes: standing?.strikes ?? 0,
            hostingSuspended: hostingSuspendedNow(standing),
            banned: Boolean(standing?.banned),
            cardsSuspended: Boolean(standing?.cardsSuspended),
            cardsSince: standing?.cardsSince ?? null,
            cardsReason: standing?.cardsReason ?? null,
            liveCards: ownerCards,
          }
        : null,
      case: caseData
        ? {
            contentId: caseData.case.id,
            status: caseData.case.status,
            reports: caseData.case.reports,
            reason: caseData.case.reason,
            assigneeId: caseData.case.assigneeId,
            decision: caseData.case.decision,
            reportDetails: caseData.reports.map((r) => ({ ...r, reporter: reporterPeople.get(r.reporterId) ?? { userId: r.reporterId } })),
            seen: caseData.preview.seen,
          }
        : null,
      actions: actionsOf(row, c, standing),
    },
  });
});

const audit = (req, res, row, entry) => {
  auditReq(req, {
    category: entry.category ?? 'moderation',
    target: { type: 'card', id: row.id, label: `${row.name} · ${row.label}` },
    service: 'user-service',
    ...entry,
  });
  res.locals.audited = true;
};

const reasonOf = (req, { required = true } = {}) => {
  const v = String(req.body?.reason ?? '').trim();
  if (required && (v.length < 3 || v.length > 300)) throw new ApiError(400, 'Give a reason (the owner sees it)', { reason: '3 to 300 characters' }, 'VALIDATION_FAILED');
  return v.slice(0, 300) || null;
};

const by = (req) => ({ id: String(req.user.id), adminRole: req.user.adminRole ?? null });

/**
 * POST /admin/cards/:slug/hide { reason, strike = true } — take the card down.
 * The owner is told why (card_removed). With open reports they close as
 * "removed" (the Content case). strike: add a strike to the owner (account_warning).
 * A team card ends for that member and cannot be unhidden.
 */
export const hideCard = asyncHandler(async (req, res) => {
  const reason = reasonOf(req);
  const strike = req.body?.strike !== false;
  const { c, row } = await loadRow(req.params.slug);
  if (row.status !== 'live' && row.status !== 'reported') throw new ApiError(409, `This card is ${row.status}`, { status: row.status }, 'NOT_LIVE');
  if (row.status === 'reported') {
    await decideCardCase(`card-${c.slug}`, { decision: 'remove', adminId: String(req.user.id), note: reason, removeReason: reason });
  } else {
    await removeCardBySlug({ slug: c.slug, reason, reviewer: String(req.user.id) });
  }
  let strikeOut = null;
  if (strike && c.userId) {
    strikeOut = await addStrike({ userId: c.userId, title: 'Card hidden', reason, by: by(req), meta: { cardSlug: c.slug }, preview: null });
  }
  const after = await loadRow(c.slug);
  audit(req, res, after.row, { action: 'card.hidden', summary: `Hid card${strikeOut ? ` · strike ${strikeOut.strikes}` : ''}`, tone: 'danger', reversible: c.src === 'card', reason, meta: { strike: Boolean(strikeOut), autoSuspended: strikeOut?.autoSuspended ?? undefined } });
  res.status(200).json({ success: true, message: `Card hidden. The owner is told why.${strikeOut ? ` Strike ${strikeOut.strikes} added.` : ''}`, data: { ...after.row, strike: strikeOut } });
});

/**
 * POST /admin/cards/:slug/unhide — put an own card back the way it was (6 Dec):
 * live again if it was live, archived if it was archived, or archived when the
 * owner has no free slot / cards are paused. A strike stays.
 * Response data adds `outcome` ('live' | 'archived') and `archivedBecause`.
 */
const UNHIDE_MESSAGE = {
  live: 'Card is live again. The owner is told.',
  was_archived: 'Card is back in the owner’s Archived (it was archived before it was hidden).',
  no_slot: 'Card is back in the owner’s Archived: all their card slots are in use.',
  cards_suspended: 'Card is back in the owner’s Archived: cards are paused on this account.',
};
export const unhideCard = asyncHandler(async (req, res) => {
  const { c, row } = await loadRow(req.params.slug);
  if (row.status !== 'hidden' || c.src !== 'card') throw new ApiError(409, c.src === 'team' ? 'A removed team card cannot come back; the owner invites them again' : 'This card is not hidden', undefined, 'NOT_HIDDEN');
  const restored = await restoreCardBySlug(c.slug);
  const after = await loadRow(c.slug);
  const key = restored.outcome === 'live' ? 'live' : restored.archivedBecause;
  audit(req, res, after.row, {
    action: 'card.unhidden',
    summary: restored.outcome === 'live' ? 'Unhid card · live again' : `Unhid card · archived (${String(key).replace(/_/g, ' ')})`,
    tone: 'success',
    reversible: true,
    meta: { outcome: restored.outcome, archivedBecause: restored.archivedBecause },
  });
  res.status(200).json({
    success: true,
    message: UNHIDE_MESSAGE[key] ?? UNHIDE_MESSAGE.live,
    data: { ...after.row, outcome: restored.outcome, archivedBecause: restored.archivedBecause },
  });
});

/**
 * POST /admin/cards/:slug/remove-claim { reason, strike = true } — take the
 * club / team off a General card, or the company off a Professional card (a
 * Company card's company comes from its work email and a Business card's from
 * its check: those are not edited here). The owner gets a warning with the
 * reason; open reports close as "warned".
 */
export const removeCardClaim = asyncHandler(async (req, res) => {
  const reason = reasonOf(req);
  const strike = req.body?.strike !== false;
  const { c, row } = await loadRow(req.params.slug);
  const claim = claimOf(c);
  if (!claim || (row.status !== 'live' && row.status !== 'reported')) throw new ApiError(409, 'This card has no team or company name the team can remove', undefined, 'NO_CLAIM');
  const set = claim.field === 'team' ? { 'general.team': null } : { 'work.company': null };
  await Card.updateOne({ _id: c._id }, { $set: set });
  if (row.status === 'reported') {
    await decideCardCase(`card-${c.slug}`, { decision: 'warn', adminId: String(req.user.id), note: reason });
  }
  const preview = `The chum team removed "${claim.value}" from your ${c.title} card: ${reason}`.slice(0, 160);
  const strikeOut = strike
    ? await addStrike({ userId: c.userId, title: `Card edited (removed "${claim.value}")`, reason, by: by(req), meta: { cardSlug: c.slug, removed: claim }, preview })
    : (notify({ userId: c.userId, type: 'account_warning', subject: { preview }, deepLink: '/settings/account' }), null);
  const after = await loadRow(c.slug);
  audit(req, res, after.row, { action: 'card.claim_removed', summary: `Removed "${claim.value}" from card${strikeOut ? ` · strike ${strikeOut.strikes}` : ''}`, tone: 'warning', category: 'enforcement', reversible: false, reason, meta: { field: claim.field, value: claim.value } });
  res.status(200).json({ success: true, message: `Removed "${claim.value}" from the card. The owner is told.`, data: { ...after.row, strike: strikeOut } });
});

// --- owner: new cards paused ----------------------------------------------------------------

const ownerRow = async (userId) => {
  const p = await Profile.findOne({ userId }).select('userId fullName displayName username').lean();
  if (!p) throw new ApiError(404, 'User not found', undefined, 'USER_NOT_FOUND');
  return p;
};

/**
 * POST /admin/users/:userId/suspend-cards { reason } — no new card can go live
 * (publish, publish a draft, restore from archive: 403 CARDS_SUSPENDED). Cards
 * already live stay. The user gets account_warning with the reason.
 */
export const suspendCards = asyncHandler(async (req, res) => {
  const reason = reasonOf(req);
  const { userId } = req.params;
  const p = await ownerRow(userId);
  const current = await AccountModeration.findOne({ userId }).lean();
  if (current?.cardsSuspended) throw new ApiError(409, 'New cards are already paused for this user', undefined, 'ALREADY_SUSPENDED');
  await AccountModeration.updateOne({ userId }, { $set: { cardsSuspended: true, cardsSince: new Date(), cardsReason: reason } }, { upsert: true });
  await ModerationEvent.create({ userId, kind: 'cards_suspended', title: 'New cards paused', reason, by: by(req) });
  notify({ userId, type: 'account_warning', subject: { preview: `chum paused new cards on your account: ${reason}`.slice(0, 160) }, deepLink: '/settings/account' });
  auditReq(req, { action: 'user.cards_suspended', summary: 'Paused new cards', tone: 'warning', category: 'enforcement', reversible: true, reason, target: { type: 'user', id: userId, label: p.displayName || p.fullName || `@${p.username}` }, service: 'user-service' });
  res.locals.audited = true;
  res.status(200).json({ success: true, message: 'New cards paused. Cards already live stay.', data: { userId, cardsSuspended: true, reason } });
});

/** POST /admin/users/:userId/allow-cards — undo; the user gets account_restored. */
export const allowCards = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const p = await ownerRow(userId);
  const current = await AccountModeration.findOne({ userId }).lean();
  if (!current?.cardsSuspended) throw new ApiError(409, 'New cards are not paused for this user', undefined, 'NOT_SUSPENDED');
  await AccountModeration.updateOne({ userId }, { $set: { cardsSuspended: false, cardsSince: null, cardsReason: null } });
  await ModerationEvent.create({ userId, kind: 'cards_allowed', title: 'New cards allowed again', reason: null, by: by(req) });
  notify({ userId, type: 'account_restored', subject: { preview: 'You can publish new cards again.' }, deepLink: '/settings/account' });
  auditReq(req, { action: 'user.cards_allowed', summary: 'Allowed new cards again', tone: 'success', category: 'enforcement', reversible: true, target: { type: 'user', id: userId, label: p.displayName || p.fullName || `@${p.username}` }, service: 'user-service' });
  res.locals.audited = true;
  res.status(200).json({ success: true, message: 'New cards allowed again.', data: { userId, cardsSuspended: false } });
});

export const _test = { badgeOf, claimOf, mongoose };
