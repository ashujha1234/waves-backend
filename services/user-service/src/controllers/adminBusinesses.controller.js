import { auditReq } from '../middlewares/adminAudit.js';
import { BUSINESS_CHECK_VALID_MS, BusinessVerification } from '../models/businessVerification.model.js';
import { Card, businessVerified } from '../models/card.model.js';
import { Profile } from '../models/profile.model.js';
import { ACTIVE_TEAM_STATUSES, TeamMember } from '../models/teamMember.model.js';
import { getAuthAccount } from '../services/adminUsers.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * AD-10 Business verification — the console's Businesses page.
 *
 * One row per Business card (BE-6), not per request: the card's newest request
 * (superseded ones skipped) and its badge decide the tab.
 *   waiting       a request is pending, or the team asked for another public
 *                 page and the owner has not sent one yet
 *   approved      Verified business, more than 30 days before the yearly re-check
 *   rejected      the newest request was sent back ("We couldn't verify ...")
 *   recheck_due   the badge ends within 30 days (or has ended) and the owner
 *                 has not sent a re-check: the team can re-approve it from the
 *                 page it already checked, or remove the badge
 * A card whose business closed is left out (counts.closed).
 *
 * Nothing fetches the owner's page (Instagram / Maps / Justdial block robots,
 * and fetching user-given links from the server is unsafe), so name, phone and
 * activity are checked by eye: their checklist `ok` is null. "Not verified under
 * another owner" is checked here: the same page or phone on another owner's
 * verified card.
 *
 * The owner hears through the app's existing notifications:
 * card_business_verified and card_business_needs_changes (with the note).
 */

const DAY = 86_400_000;
const RECHECK_DUE_DAYS = 30;
const TABS = ['waiting', 'approved', 'rejected', 'recheck_due'];
const NEW_PAGE_NOTE = 'Please send a different public page where your business name and phone number can be seen.';

const refOf = (cardId) => `BV-${String(cardId).slice(-6).toUpperCase()}`;
const digits = (phone) => String(phone ?? '').replace(/\D/g, '').slice(-10);
const normLink = (link) =>
  String(link ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');

const siteOf = (link) => {
  const host = normLink(link).split('/')[0];
  if (/(^|\.)instagram\.com$/.test(host)) return { site: 'instagram', label: 'Instagram', audienceLabel: 'Followers', phoneLabel: 'Phone in bio' };
  if (/(^|\.)(maps\.google\.[a-z.]+|google\.[a-z.]+|goo\.gl|maps\.app\.goo\.gl|g\.page)$/.test(host)) return { site: 'google_maps', label: 'Google Maps', audienceLabel: 'Reviews', phoneLabel: 'Phone on page' };
  if (/(^|\.)justdial\.com$/.test(host)) return { site: 'justdial', label: 'Justdial', audienceLabel: 'Ratings', phoneLabel: 'Phone on page' };
  if (/(^|\.)facebook\.com$/.test(host)) return { site: 'facebook', label: 'Facebook', audienceLabel: 'Followers', phoneLabel: 'Phone on page' };
  return { site: 'other', label: host || 'Website', audienceLabel: 'Ratings', phoneLabel: 'Phone on page' };
};

const checkOf = (card) => (card.businessCheck?.toObject?.() ?? card.businessCheck ?? null);

// --- state ---------------------------------------------------------------------------

/** The tab and its facts for one Business card and its newest live request. */
const stateOf = (card, latest, now = Date.now()) => {
  const check = checkOf(card) ?? {};
  if (check.status === 'closed') return { status: 'closed' };
  const expiresAt = check.expiresAt ? new Date(check.expiresAt).getTime() : null;
  const hasBadge = Boolean(check.approvedName && expiresAt);
  const dueAt = hasBadge ? expiresAt - RECHECK_DUE_DAYS * DAY : null;

  if (latest?.status === 'pending') return { status: 'waiting', since: latest.createdAt, newPageRequested: false };
  if (latest?.status === 'needs_changes' && latest.console?.newPageRequestedAt) {
    return { status: 'waiting', since: latest.console.newPageRequestedAt, newPageRequested: true };
  }
  if (latest?.status === 'needs_changes') return { status: 'rejected', since: latest.reviewedAt ?? latest.updatedAt };
  if (hasBadge && check.approvedName === card.work?.company) {
    if (now >= dueAt) return { status: 'recheck_due', since: new Date(dueAt), dueAt: new Date(dueAt), expired: now >= expiresAt };
    return { status: 'approved', since: check.checkedAt };
  }
  return latest ? { status: 'rejected', since: latest.reviewedAt ?? latest.updatedAt } : { status: 'none' };
};

/** Live requests (not superseded / closed) per card, newest first. */
const latestByCard = async (cardIds) => {
  const rows = await BusinessVerification.find({ cardId: { $in: cardIds }, status: { $nin: ['superseded', 'closed'] } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const map = new Map();
  for (const r of rows) {
    const k = String(r.cardId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
};

/** Other owners' verified cards on the same public page or phone. */
const duplicatesFor = async (items) => {
  const links = [...new Set(items.map((i) => normLink(i.request?.link)).filter(Boolean))];
  const phones = [...new Set(items.map((i) => digits(i.request?.phone)).filter((p) => p.length >= 8))];
  if (!links.length && !phones.length) return new Map();
  const approved = await BusinessVerification.find({ status: 'approved' }).select('cardId userId link phone businessName').lean();
  const hits = approved.filter((a) => links.includes(normLink(a.link)) || phones.includes(digits(a.phone)));
  if (!hits.length) return new Map();
  const cards = await Card.find({ _id: { $in: hits.map((h) => h.cardId) } });
  const live = new Map(cards.filter((c) => businessVerified(c)).map((c) => [String(c._id), c]));
  const out = new Map();
  for (const i of items) {
    const mine = hits.filter(
      (h) =>
        h.userId !== i.card.userId &&
        live.has(String(h.cardId)) &&
        ((i.request?.link && normLink(h.link) === normLink(i.request.link)) || (digits(i.request?.phone).length >= 8 && digits(h.phone) === digits(i.request.phone)))
    );
    if (mine.length) {
      out.set(String(i.card._id), [...new Map(mine.map((h) => [String(h.cardId), { cardId: String(h.cardId), userId: h.userId, businessName: h.businessName, samePage: normLink(h.link) === normLink(i.request.link), samePhone: digits(h.phone) === digits(i.request.phone) }])).values()]);
    }
  }
  return out;
};

const loadContext = async (cards) => {
  const ids = cards.map((c) => c._id);
  const [requests, profiles, teams] = await Promise.all([
    latestByCard(ids),
    Profile.find({ userId: { $in: [...new Set(cards.map((c) => c.userId))] } }).select('userId fullName displayName username avatarKey').lean(),
    TeamMember.aggregate([{ $match: { businessCardId: { $in: ids }, status: { $in: ACTIVE_TEAM_STATUSES } } }, { $group: { _id: '$businessCardId', n: { $sum: 1 } } }]),
  ]);
  const items = cards.map((card) => {
    const live = requests.get(String(card._id)) ?? [];
    // The page and phone to show: the newest live request, else the last approved one.
    return { card, latest: live[0] ?? null, request: live[0] ?? null, history: live };
  });
  const reviewerIds = [...new Set(items.map((i) => i.latest?.reviewedBy).filter(Boolean))].slice(0, 30);
  const reviewerRows = await Promise.all(reviewerIds.map((id) => getAuthAccount(id)));
  return {
    items,
    people: new Map(profiles.map((p) => [p.userId, p])),
    team: new Map(teams.map((t) => [String(t._id), t.n])),
    duplicates: await duplicatesFor(items),
    reviewers: new Map(reviewerIds.map((id, i) => [id, reviewerRows[i].ok ? (reviewerRows[i].data?.name ?? reviewerRows[i].data?.email ?? null) : null])),
  };
};

const rowOf = (item, ctx) => {
  const { card, latest, request } = item;
  const state = stateOf(card, latest);
  const p = ctx.people.get(card.userId);
  const ownerName = p?.fullName || p?.displayName || null;
  const teamCount = ctx.team.get(String(card._id)) ?? 0;
  const check = checkOf(card) ?? {};
  const name = request?.businessName ?? card.work?.company ?? card.title;
  const dupes = ctx.duplicates.get(String(card._id)) ?? [];
  const site = siteOf(request?.link);
  const sinceMs = state.since ? new Date(state.since).getTime() : null;
  const submittedAt = latest && !latest.console?.byConsole ? latest.createdAt : null;
  const first = ownerName?.split(' ')[0] ?? 'the owner';
  const flags = [];
  if (dupes.length) flags.push({ key: 'verified_elsewhere', label: 'Verified under another owner' });
  if (state.newPageRequested) flags.push({ key: 'new_page_asked', label: 'Asked for another page' });
  if (latest?.reason === 'rename' && state.status === 'waiting') flags.push({ key: 'rename', label: 'New name' });
  if (latest?.reason === 'recheck' && state.status === 'waiting') flags.push({ key: 'recheck', label: 'Yearly re-check' });
  if (state.expired) flags.push({ key: 'expired', label: 'Badge expired' });
  if (!card.isActive) flags.push({ key: 'card_off', label: 'Card is off' });
  if (state.status === 'waiting' && !state.newPageRequested && sinceMs && Date.now() - sinceMs >= DAY) flags.push({ key: 'over_24h', label: 'Over 24h' });
  return {
    id: String(card._id),
    ref: refOf(card._id),
    name,
    category: card.work?.industry ?? card.work?.profession ?? card.categoryLabel ?? null,
    area: card.city ?? null,
    photoUrl: buildPublicUrl(card.photoKey),
    owner: { userId: card.userId, name: ownerName, username: p?.username ?? null, avatarUrl: buildPublicUrl(p?.avatarKey) },
    publicPage: request?.link ?? null,
    site: site.site,
    siteLabel: site.label,
    phone: request?.phone ?? null,
    status: state.status,
    newPageRequested: Boolean(state.newPageRequested),
    reason: latest?.reason ?? null,
    submittedAt,
    waitingHours: sinceMs ? Math.max(0, Math.floor((Date.now() - sinceMs) / 3_600_000)) : null,
    badge: {
      verified: businessVerified(card),
      approvedName: check.approvedName ?? null,
      checkedAt: check.checkedAt ?? null,
      expiresAt: check.expiresAt ?? null,
      recheckDueAt: state.dueAt ?? (check.expiresAt ? new Date(new Date(check.expiresAt).getTime() - RECHECK_DUE_DAYS * DAY) : null),
    },
    teamCount,
    unlocks: `Verified business badge on ${first}'s card${teamCount ? `, and ${name} cards for ${first}'s ${teamCount} team member${teamCount === 1 ? '' : 's'}` : ''}. Re-checked every 12 months.`,
    verifiedElsewhere: dupes,
    decidedAt: latest && latest.status !== 'pending' ? latest.reviewedAt : null,
    reviewedBy: latest?.reviewedBy ? { id: latest.reviewedBy, name: ctx.reviewers.get(latest.reviewedBy) ?? null } : null,
    rejectionReason: state.status === 'rejected' || state.newPageRequested ? (latest?.note ?? null) : null,
    flags,
    actions: {
      approve: state.status === 'waiting' || state.status === 'recheck_due',
      reject: state.status === 'waiting',
      removeBadge: state.status === 'approved' || state.status === 'recheck_due',
      askForNewPage: (state.status === 'waiting' && !state.newPageRequested && latest?.status === 'pending') || state.status === 'recheck_due',
      undo: Boolean(latest?.console && latest.status !== 'pending'),
    },
  };
};

const businessCards = () => Card.find({ kind: 'business', 'businessCheck.status': { $nin: [null, 'none'] } });

// --- list + stats -------------------------------------------------------------------

/**
 * GET /admin/businesses?tab=waiting|approved|rejected|recheck_due&q=&site=&flag=&page&limit
 * Waiting and recheck_due: longest waiting first. Approved / rejected: newest decision first.
 */
export const listBusinesses = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'waiting');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const q = String(req.query.q ?? '').trim().toLowerCase();
  const site = req.query.site ? String(req.query.site) : null;
  const flag = req.query.flag ? String(req.query.flag) : null;

  const ctx = await loadContext(await businessCards());
  let rows = ctx.items.map((i) => rowOf(i, ctx));
  const closed = rows.filter((r) => r.status === 'closed').length;
  rows = rows.filter(
    (r) =>
      TABS.includes(r.status) &&
      (!q || [r.name, r.owner.name, r.owner.username, r.ref, r.publicPage, r.phone, r.area].filter(Boolean).join(' ').toLowerCase().includes(q)) &&
      (!site || r.site === site) &&
      (!flag || r.flags.some((f) => f.key === flag))
  );
  const counts = { ...Object.fromEntries(TABS.map((t) => [t, rows.filter((r) => r.status === t).length])), closed };
  rows = rows.filter((r) => r.status === tab);
  rows.sort((a, b) => (tab === 'waiting' || tab === 'recheck_due' ? (b.waitingHours ?? 0) - (a.waitingHours ?? 0) : new Date(b.decidedAt ?? 0) - new Date(a.decidedAt ?? 0)));
  res.status(200).json({
    success: true,
    data: rows.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / limit)), counts, tab },
  });
});

/** GET /admin/businesses/stats */
export const businessStats = asyncHandler(async (req, res) => {
  const cards = await businessCards();
  const latest = await latestByCard(cards.map((c) => c._id));
  const states = cards.map((c) => ({ card: c, latest: latest.get(String(c._id))?.[0] ?? null, ...stateOf(c, latest.get(String(c._id))?.[0] ?? null) }));
  const week = Date.now() - 7 * DAY;
  const decided = await BusinessVerification.find({ reviewedAt: { $gte: new Date(week) }, status: { $in: ['approved', 'needs_changes'] } }).select('status').lean();
  res.status(200).json({
    success: true,
    data: {
      waiting: states.filter((s) => s.status === 'waiting').length,
      waitingForOwner: states.filter((s) => s.status === 'waiting' && s.newPageRequested).length,
      overdue: states.filter((s) => s.status === 'waiting' && !s.newPageRequested && Date.now() - new Date(s.since).getTime() >= DAY).length,
      verified: cards.filter((c) => businessVerified(c)).length,
      recheckDue: states.filter((s) => s.status === 'recheck_due').length,
      expired: states.filter((s) => s.status === 'recheck_due' && s.expired).length,
      rejected: states.filter((s) => s.status === 'rejected').length,
      closed: states.filter((s) => s.status === 'closed').length,
      approvedLast7Days: decided.filter((d) => d.status === 'approved').length,
      rejectedLast7Days: decided.filter((d) => d.status === 'needs_changes').length,
      recheckDueDays: RECHECK_DUE_DAYS,
    },
  });
});

// --- one business ---------------------------------------------------------------------

const loadOne = async (id) => {
  const card = await Card.findById(id).catch(() => null);
  if (!card || card.kind !== 'business') throw new ApiError(404, 'Business not found', undefined, 'BUSINESS_NOT_FOUND');
  const ctx = await loadContext([card]);
  const item = ctx.items[0];
  if (!item.latest && !checkOf(card)?.approvedName) throw new ApiError(404, 'Business not found', undefined, 'BUSINESS_NOT_FOUND');
  return { card, item, ctx, row: rowOf(item, ctx) };
};

/**
 * GET /admin/businesses/:id — :id is the Business card's id. The row, the checklist
 * and every request on this card (history).
 */
export const getBusiness = asyncHandler(async (req, res) => {
  const { card, row } = await loadOne(req.params.id);
  const all = await BusinessVerification.find({ cardId: card._id }).sort({ createdAt: -1 }).lean();
  const site = siteOf(row.publicPage);
  res.status(200).json({
    success: true,
    data: {
      ...row,
      page: { url: row.publicPage, site: site.site, siteLabel: site.label, audienceLabel: site.audienceLabel, phoneLabel: site.phoneLabel, checkedAutomatically: false },
      checklist: [
        { key: 'name', label: 'Business name matches the page', ok: null, hint: `Look for "${row.name}" on the page` },
        { key: 'phone', label: `Phone number appears on the page`, ok: null, hint: row.phone ? `Look for ${row.phone} (${site.phoneLabel.toLowerCase()})` : 'No phone given' },
        { key: 'active', label: 'Page looks active (posts or reviews in the last 90 days)', ok: null, hint: 'Check the latest posts or reviews' },
        { key: 'unique', label: 'Not already verified under another owner', ok: row.verifiedElsewhere.length === 0, hint: row.verifiedElsewhere.length ? `Same ${row.verifiedElsewhere[0].samePage ? 'page' : 'phone'} as "${row.verifiedElsewhere[0].businessName}"` : null },
      ],
      card: { id: String(card._id), title: card.title, company: card.work?.company ?? null, isActive: card.isActive, status: card.status },
      history: all.map((r) => ({
        id: String(r._id),
        reason: r.reason,
        status: r.status,
        businessName: r.businessName,
        phone: r.phone,
        link: r.link,
        note: r.note,
        byTeam: Boolean(r.console?.byConsole),
        newPageRequested: Boolean(r.console?.newPageRequestedAt),
        createdAt: r.createdAt,
        reviewedAt: r.reviewedAt,
      })),
    },
  });
});

const audit = (req, res, row, entry) => {
  auditReq(req, {
    category: 'verification',
    target: { type: 'business', id: row.id, label: `${row.name} · ${row.owner.name ?? row.owner.username ?? row.owner.userId}` },
    caseId: row.ref,
    service: 'user-service',
    ...entry,
  });
  res.locals.audited = true;
};

const reply = async (req, res, message, auditEntry) => {
  const { row } = await loadOne(req.params.id);
  audit(req, res, row, auditEntry);
  res.status(200).json({ success: true, message, data: row });
};

const notifyVerified = (card, name) =>
  notify({
    userId: card.userId,
    type: 'card_business_verified',
    subject: { kind: 'card', id: String(card._id), preview: `${name} is now a Verified business.` },
    deepLink: `/card-studio/${card._id}`,
  });

const notifyNeedsChanges = (card, name, note) =>
  notify({
    userId: card.userId,
    type: 'card_business_needs_changes',
    subject: { kind: 'card', id: String(card._id), preview: `We couldn't verify ${name}: ${note}`.slice(0, 160) },
    deepLink: `/card-studio/${card._id}`,
  });

/** The request a console decision on a due re-check is written to (the owner sent nothing). */
const consoleRequest = (card, from, extra) =>
  BusinessVerification.create({
    cardId: card._id,
    userId: card.userId,
    businessName: card.work?.company ?? from.businessName,
    phone: from.phone,
    link: from.link,
    reason: 'recheck',
    recheckReminder: from.recheckReminder ?? true,
    ...extra,
  });

const readNote = (req, field, { required }) => {
  const v = String(req.body?.[field] ?? '').trim();
  if (required && (v.length < 3 || v.length > 500)) throw new ApiError(400, 'Give a reason the owner can act on', { [field]: '3 to 500 characters' }, 'VALIDATION_FAILED');
  return v ? v.slice(0, 500) : null;
};

/**
 * POST /admin/businesses/:id/approve — Waiting: approve the owner's request.
 * Re-check due: re-approve from the page already on file (badge +12 months).
 */
export const approveBusiness = asyncHandler(async (req, res) => {
  const { card, item, row } = await loadOne(req.params.id);
  if (!row.actions.approve) throw new ApiError(409, `This business is ${row.status}`, { status: row.status }, 'NOT_WAITING');
  const before = checkOf(card);
  const now = new Date();
  const recheck = row.status === 'recheck_due';
  let request;
  if (recheck) {
    request = await consoleRequest(card, item.latest ?? { phone: row.phone, link: row.publicPage, businessName: row.name }, {
      status: 'approved',
      reviewedAt: now,
      reviewedBy: String(req.user.id),
      console: { byConsole: true, kind: 'reapprove', cardCheckBefore: before },
    });
  } else {
    request = await BusinessVerification.findById(item.latest._id);
    request.status = 'approved';
    request.note = null;
    request.reviewedAt = now;
    request.reviewedBy = String(req.user.id);
    request.console = { byConsole: false, kind: 'approve', newPageRequestedAt: null, cardCheckBefore: before };
    await request.save();
  }
  card.businessCheck = { status: 'approved', approvedName: request.businessName, checkedAt: now, expiresAt: new Date(now.getTime() + BUSINESS_CHECK_VALID_MS) };
  if (!card.work?.company) card.work = { ...(card.work?.toObject?.() ?? {}), company: request.businessName };
  await card.save();
  notifyVerified(card, request.businessName);
  await reply(req, res, recheck ? 'Re-approved for another 12 months.' : 'Business approved.', {
    action: recheck ? 'business.reapproved' : 'business.approved',
    summary: recheck ? 'Re-approved business (yearly re-check)' : 'Approved business',
    tone: 'success',
    reversible: true,
  });
});

/** POST /admin/businesses/:id/reject { reason } — the owner is told why and can send again. A badge still in date stays. */
export const rejectBusiness = asyncHandler(async (req, res) => {
  const reason = readNote(req, 'reason', { required: true });
  const { card, item, row } = await loadOne(req.params.id);
  if (!row.actions.reject) throw new ApiError(409, `This business is ${row.status}`, { status: row.status }, 'NOT_WAITING');
  const before = checkOf(card);
  const request = await BusinessVerification.findById(item.latest._id);
  request.status = 'needs_changes';
  request.note = reason;
  request.reviewedAt = new Date();
  request.reviewedBy = String(req.user.id);
  request.console = { byConsole: false, kind: 'reject', newPageRequestedAt: null, cardCheckBefore: before };
  await request.save();
  card.businessCheck = { ...(before ?? {}), status: 'needs_changes' };
  await card.save();
  notifyNeedsChanges(card, request.businessName, reason);
  await reply(req, res, 'Business sent back. The owner is told why.', { action: 'business.rejected', summary: 'Rejected business (asked for changes)', tone: 'danger', reversible: true, reason });
});

/**
 * POST /admin/businesses/:id/remove-badge { reason } — Approved or re-check due:
 * the badge goes now and the owner is told why (they can send it again).
 */
export const removeBusinessBadge = asyncHandler(async (req, res) => {
  const reason = readNote(req, 'reason', { required: true });
  const { card, item, row } = await loadOne(req.params.id);
  if (!row.actions.removeBadge) throw new ApiError(409, `This business is ${row.status}`, { status: row.status }, 'NOT_VERIFIED');
  const before = checkOf(card);
  const now = new Date();
  await consoleRequest(card, item.latest ?? { phone: row.phone, link: row.publicPage, businessName: row.name }, {
    status: 'needs_changes',
    note: reason,
    reviewedAt: now,
    reviewedBy: String(req.user.id),
    console: { byConsole: true, kind: 'remove_badge', cardCheckBefore: before },
  });
  card.businessCheck = { status: 'needs_changes', approvedName: null, checkedAt: null, expiresAt: null };
  await card.save();
  notifyNeedsChanges(card, row.name, reason);
  await reply(req, res, 'Badge removed. The owner is told why.', { action: 'business.badge_removed', summary: 'Removed Verified business badge', tone: 'danger', reversible: true, reason });
});

/**
 * POST /admin/businesses/:id/request-page { note? } — "Ask for another page".
 * The owner gets card_business_needs_changes with the note; the console keeps it
 * in Waiting until they send a new page. On a due re-check the badge stays
 * until it ends.
 */
export const requestNewPage = asyncHandler(async (req, res) => {
  const extra = readNote(req, 'note', { required: false });
  const { card, item, row } = await loadOne(req.params.id);
  if (!row.actions.askForNewPage) {
    throw new ApiError(409, row.newPageRequested ? 'Another page was already asked for' : `This business is ${row.status}`, { status: row.status }, row.newPageRequested ? 'ALREADY_REQUESTED' : 'NOT_WAITING');
  }
  const before = checkOf(card);
  const note = extra ? `${NEW_PAGE_NOTE} ${extra}`.slice(0, 500) : NEW_PAGE_NOTE;
  const now = new Date();
  if (row.status === 'recheck_due') {
    await consoleRequest(card, item.latest ?? { phone: row.phone, link: row.publicPage, businessName: row.name }, {
      status: 'needs_changes',
      note,
      reviewedAt: now,
      reviewedBy: String(req.user.id),
      console: { byConsole: true, kind: 'new_page', newPageRequestedAt: now, cardCheckBefore: before },
    });
  } else {
    const request = await BusinessVerification.findById(item.latest._id);
    request.status = 'needs_changes';
    request.note = note;
    request.reviewedAt = now;
    request.reviewedBy = String(req.user.id);
    request.console = { byConsole: false, kind: 'new_page', newPageRequestedAt: now, cardCheckBefore: before };
    await request.save();
  }
  card.businessCheck = { ...(before ?? {}), status: 'needs_changes' };
  await card.save();
  notifyNeedsChanges(card, row.name, note);
  await reply(req, res, 'Asked for another page. It stays in Waiting until the owner sends one.', { action: 'business.page_requested', summary: 'Asked for another public page', tone: 'warning', reversible: true, reason: extra ?? undefined });
});

/**
 * POST /admin/businesses/:id/undo — undoes the last console decision on this card,
 * if the owner has not sent anything since: the card's badge goes back to what it
 * was, the owner's request goes back to pending (a row the team made is deleted).
 * The owner is not notified.
 */
export const undoBusiness = asyncHandler(async (req, res) => {
  const { card, item, row } = await loadOne(req.params.id);
  const last = item.latest;
  if (!last || !last.console || last.status === 'pending') {
    throw new ApiError(409, 'Nothing to undo: the last step was not a console decision, or the owner has sent something since', undefined, 'NOTHING_TO_UNDO');
  }
  if (last.console.byConsole) {
    await BusinessVerification.deleteOne({ _id: last._id });
  } else {
    await BusinessVerification.updateOne(
      { _id: last._id },
      { $set: { status: 'pending', note: null, reviewedAt: null, reviewedBy: null, console: null } }
    );
  }
  const before = last.console.cardCheckBefore;
  card.businessCheck = before ?? { status: last.console.byConsole ? 'approved' : 'pending', approvedName: null, checkedAt: null, expiresAt: null };
  if (!last.console.byConsole) card.businessCheck.status = 'pending';
  await card.save();
  await reply(req, res, 'Undone.', { action: 'business.undone', summary: `Undid business decision (${last.console.kind ?? last.status})`, tone: 'neutral', reversible: true, meta: { was: row.status } });
});
