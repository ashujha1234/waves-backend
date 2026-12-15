import { auditReq } from '../middlewares/adminAudit.js';
import { Card } from '../models/card.model.js';
import { Organisation } from '../models/organisation.model.js';
import { Profile } from '../models/profile.model.js';
import { WorkEmail } from '../models/workEmail.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { cardSettings } from '../utils/consoleSettings.js';
import { domainsOfPage, listedMatch, loadOrgs, lookalikeOf, pageOf, rootOf } from '../utils/organisations.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * AD-12 Organisations — the console's company pages. A page is still made from
 * Work email badges (BE-13): nobody creates or claims one. Here the team sees
 * every domain people verified, and can rename a page, merge two domains of one
 * company, block a domain (no codes, no page, badges off) and unblock it.
 *
 * Row id = the page's domain. Status:
 *   Active  — enough people listed on the page (Settings → orgThreshold), the
 *             same rule the app's company page uses
 *   Pending — fewer
 *   Blocked — by the team (manual), a lookalike (when Settings → lookalikes =
 *             blocked) or a free-mail provider (Settings → free-mail list)
 * Lookalikes are flagged (tab=flagged) when the setting is "flagged".
 *
 * `verifiedPeople` = accounts with an in-date work email at the domain;
 * `listedPeople` = those shown on the app's page (public Company / Professional
 * card, listing not switched off). The work address itself is never shown.
 */

const TABS = ['active', 'pending', 'blocked', 'flagged'];
const STATUS_OF_TAB = { active: 'Active', pending: 'Pending', blocked: 'Blocked' };

const mostCommon = (values) => {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

const cleanDomain = (raw) => String(raw ?? '').trim().toLowerCase().replace(/^@/, '').replace(/^www\./, '');

/** Every page, built from work emails, listed cards, the team's rows and the free-mail list. */
const buildDirectory = async () => {
  const now = new Date();
  const settings = await cardSettings();
  const orgs = await loadOrgs();
  const [emails, listed] = await Promise.all([
    WorkEmail.aggregate([
      { $group: { _id: '$domain', users: { $addToSet: { $cond: [{ $gt: ['$expiresAt', now] }, '$userId', null] } }, first: { $min: '$verifiedAt' } } },
    ]),
    Card.aggregate([
      { $match: { ...listedMatch(now), 'badge.domain': { $exists: true } } },
      { $group: { _id: '$badge.domain', users: { $addToSet: '$userId' }, companies: { $push: '$work.company' }, industries: { $push: '$work.industry' }, cities: { $push: '$city' } } },
    ]),
  ]);

  const pages = new Map();
  const pageFor = (domain) => {
    const page = pageOf(domain, settings, orgs);
    if (!pages.has(page)) pages.set(page, { domain: page, domains: new Set([page]), verified: new Set(), listed: new Set(), companies: [], industries: [], cities: [], first: null });
    const p = pages.get(page);
    p.domains.add(domain);
    return p;
  };
  for (const e of emails) {
    const p = pageFor(e._id);
    for (const u of e.users) if (u) p.verified.add(u);
    if (e.first && (!p.first || e.first < p.first)) p.first = e.first;
  }
  for (const c of listed) {
    const p = pageFor(c._id);
    for (const u of c.users) p.listed.add(u);
    p.companies.push(...c.companies);
    p.industries.push(...c.industries);
    p.cities.push(...c.cities);
  }
  for (const [domain, o] of orgs) {
    const p = pageFor(domain);
    p.first ??= o.createdAt;
  }

  const threshold = settings.orgThreshold;
  const liveDomains = [...pages.values()].filter((p) => p.listed.size >= threshold && !orgs.get(p.domain)?.blocked).map((p) => p.domain);
  const freeMail = settings.freeMailDomains;
  const rows = [];
  for (const p of pages.values()) {
    const org = orgs.get(p.domain);
    const like = settings.lookalikes === 'allowed' || org?.lookalikeOk ? null : lookalikeOf(p.domain, [...freeMail, ...liveDomains.filter((d) => d !== p.domain)]);
    let status = p.listed.size >= threshold ? 'Active' : 'Pending';
    let blockKind = null;
    if (freeMail.has(p.domain)) [status, blockKind] = ['Blocked', 'free-mail'];
    else if (org?.blocked) [status, blockKind] = ['Blocked', 'manual'];
    else if (like && settings.lookalikes === 'blocked') [status, blockKind] = ['Blocked', 'lookalike'];
    const others = [...p.domains].filter((d) => d !== p.domain);
    rows.push({
      id: p.domain,
      name: org?.name || mostCommon(p.companies) || p.domain,
      nameSetByTeam: Boolean(org?.name),
      domain: p.domain,
      description:
        blockKind === 'free-mail'
          ? 'Free mail provider'
          : blockKind === 'lookalike'
            ? `Lookalike of ${like}`
            : blockKind === 'manual'
              ? org.blocked.reason || 'Blocked by the chum team'
              : [mostCommon(p.industries), mostCommon(p.cities)].filter(Boolean).join(' · ') || null,
      verifiedPeople: p.verified.size,
      listedPeople: p.listed.size,
      status,
      blockKind,
      lookalikeOf: like,
      flagged: Boolean(like) && status !== 'Blocked',
      mergedDomains: others.filter((d) => orgs.get(d)?.mergedInto || rootOf(d, settings) !== d),
      created: p.first,
      blocked: org?.blocked ? { at: org.blocked.at, by: org.blocked.by, reason: org.blocked.reason, heldBadges: org.heldBadges?.length ?? 0 } : null,
    });
  }
  // Free-mail providers nobody verified with still show on the Blocked tab.
  for (const d of freeMail) {
    if (pages.has(d)) continue;
    rows.push({ id: d, name: d, nameSetByTeam: false, domain: d, description: 'Free mail provider', verifiedPeople: 0, listedPeople: 0, status: 'Blocked', blockKind: 'free-mail', lookalikeOf: null, flagged: false, mergedDomains: [], created: null, blocked: null });
  }
  return { rows, settings, orgs, threshold };
};

/** GET /admin/organisations/stats */
export const organisationStats = asyncHandler(async (req, res) => {
  const { rows, threshold, settings } = await buildDirectory();
  const count = (f) => rows.filter(f).length;
  const verified = await WorkEmail.distinct('userId', { expiresAt: { $gt: new Date() } });
  res.status(200).json({
    success: true,
    data: {
      active: count((r) => r.status === 'Active'),
      pending: count((r) => r.status === 'Pending'),
      blocked: count((r) => r.status === 'Blocked'),
      flagged: count((r) => r.flagged),
      freeMail: count((r) => r.blockKind === 'free-mail'),
      verifiedPeople: verified.length,
      claimedByCompany: 0,
      threshold,
      rules: { subdomainsCount: settings.subdomainsCount, lookalikes: settings.lookalikes, recheckMonths: settings.recheckMonths },
    },
  });
});

/** GET /admin/organisations?tab=active|pending|blocked|flagged&q=&page&limit */
export const listOrganisations = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'active');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const q = String(req.query.q ?? '').trim().toLowerCase();
  const { rows, threshold } = await buildDirectory();
  const shown = rows
    .filter((r) => (tab === 'flagged' ? r.flagged : r.status === STATUS_OF_TAB[tab]))
    .filter((r) => !q || [r.name, r.domain, r.description ?? ''].some((f) => f.toLowerCase().includes(q)))
    .sort((a, b) => (tab === 'blocked' ? (b.blocked?.at ?? b.created ?? 0) - (a.blocked?.at ?? a.created ?? 0) || a.domain.localeCompare(b.domain) : b.verifiedPeople - a.verifiedPeople || a.domain.localeCompare(b.domain)));
  res.status(200).json({
    success: true,
    data: shown.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total: shown.length, totalPages: Math.max(1, Math.ceil(shown.length / limit)), tab, threshold },
  });
});

const findRow = async (raw) => {
  const domain = cleanDomain(raw);
  const dir = await buildDirectory();
  const page = pageOf(domain, dir.settings, dir.orgs);
  const row = dir.rows.find((r) => r.domain === page) ?? dir.rows.find((r) => r.domain === domain);
  if (!row) throw new ApiError(404, 'No company page for that domain', { domain }, 'ORG_NOT_FOUND');
  return { ...dir, row, requested: domain };
};

/** GET /admin/organisations/:domain — the page, its people and rules. A merged domain answers with its page. */
export const getOrganisation = asyncHandler(async (req, res) => {
  const { row, settings, orgs, requested } = await findRow(req.params.domain);
  const domains = row.blockKind === 'free-mail' ? [row.domain] : await domainsOfPage(row.domain, settings, orgs);
  const now = new Date();
  const emails = await WorkEmail.find({ domain: { $in: domains }, expiresAt: { $gt: now } }).sort({ verifiedAt: 1 }).lean();
  const userIds = [...new Set(emails.map((e) => e.userId))];
  const [profiles, cards] = await Promise.all([
    Profile.find({ userId: { $in: userIds } }).select('userId fullName displayName username avatarKey').lean(),
    Card.find({ userId: { $in: userIds }, 'badge.domain': { $in: domains }, status: 'published' }).sort({ isPrimary: -1, publishedAt: -1 }).select('userId slug role kind isActive reach listOnCompanyPage badge').lean(),
  ]);
  const profileOf = new Map(profiles.map((p) => [p.userId, p]));
  const listedIds = new Set(
    (await Card.find({ ...listedMatch(now), 'badge.domain': { $in: domains }, userId: { $in: userIds } }).select('userId').lean()).map((c) => c.userId)
  );
  const cardOf = new Map();
  for (const c of cards) if (!cardOf.has(c.userId)) cardOf.set(c.userId, c);
  const seen = new Set();
  const people = [];
  for (const e of emails) {
    if (seen.has(e.userId)) continue;
    seen.add(e.userId);
    const p = profileOf.get(e.userId);
    const c = cardOf.get(e.userId);
    people.push({
      userId: e.userId,
      name: p?.displayName || p?.fullName || null,
      username: p?.username ?? null,
      avatarUrl: buildPublicUrl(p?.avatarKey),
      role: c?.role ?? null,
      since: e.verifiedAt,
      domain: e.domain,
      cardSlug: c?.slug ?? null,
      listed: listedIds.has(e.userId),
    });
  }
  const org = orgs.get(row.domain);
  const manual = row.blockKind === 'manual';
  res.status(200).json({
    success: true,
    data: {
      ...row,
      ...(requested !== row.domain ? { requestedDomain: requested } : {}),
      domains,
      people,
      rules: {
        threshold: settings.orgThreshold,
        reached: row.listedPeople >= settings.orgThreshold,
        subdomainsCount: settings.subdomainsCount,
        lookalikes: settings.lookalikes,
        lookalikeAllowedByTeam: Boolean(org?.lookalikeOk),
        recheckMonths: settings.recheckMonths,
      },
      claimed: false,
      actions: {
        rename: row.blockKind !== 'free-mail',
        merge: row.status !== 'Blocked',
        block: row.status !== 'Blocked',
        unblock: manual || row.blockKind === 'lookalike' || row.flagged,
        // Free mail is changed in Settings (owner): DELETE /auth/admin/settings/free-mail/:domain
        removeFromFreeMail: row.blockKind === 'free-mail',
      },
    },
  });
});

// --- actions -------------------------------------------------------------------------

const audit = (req, res, row, entry) => {
  auditReq(req, { target: { type: 'organisation', id: row.domain, label: `${row.name} · ${row.domain}` }, service: 'user-service', ...entry });
  res.locals.audited = true;
};

const reasonOf = (req) => {
  const v = String(req.body?.reason ?? '').trim();
  if (v.length < 3 || v.length > 300) throw new ApiError(400, 'Give a reason', { reason: '3 to 300 characters' }, 'VALIDATION_FAILED');
  return v;
};

const fresh = async (domain) => (await findRow(domain)).row;

/** POST /admin/organisations/:domain/rename { name } — '' or null = back to the name on the cards. */
export const renameOrganisation = asyncHandler(async (req, res) => {
  const { row } = await findRow(req.params.domain);
  if (row.blockKind === 'free-mail') throw new ApiError(409, 'A free-mail provider has no company page', undefined, 'FREE_MAIL');
  const raw = req.body?.name;
  const name = raw === null || raw === undefined ? '' : String(raw).trim();
  if (name && (name.length < 2 || name.length > 80)) throw new ApiError(400, 'Name must be 2 to 80 characters', undefined, 'VALIDATION_FAILED');
  if ((name || null) === ((row.nameSetByTeam && row.name) || null)) throw new ApiError(409, 'That is already the name', undefined, 'NO_CHANGE');
  await Organisation.updateOne({ domain: row.domain }, { $set: { name: name || null, nameSetBy: name ? String(req.user.id) : null } }, { upsert: true });
  const after = await fresh(row.domain);
  audit(req, res, after, { action: 'organisation.renamed', summary: name ? `Renamed company page ${row.name} → ${name}` : `Company page name back to ${after.name}`, tone: 'neutral', category: 'other', reversible: true, meta: { from: row.name, to: after.name } });
  res.status(200).json({ success: true, message: 'Name saved. The app shows it on the company page.', data: after });
});

/** POST /admin/organisations/:domain/merge { into } — this domain counts toward `into`'s page from now on. */
export const mergeOrganisation = asyncHandler(async (req, res) => {
  const { row, settings, orgs } = await findRow(req.params.domain);
  const intoRaw = cleanDomain(req.body?.into);
  if (!intoRaw) throw new ApiError(400, 'Pick the page to merge into', { into: 'a domain' }, 'VALIDATION_FAILED');
  const into = pageOf(intoRaw, settings, orgs);
  if (into === row.domain) throw new ApiError(409, 'That is the same page', undefined, 'SAME_PAGE');
  if (row.status === 'Blocked') throw new ApiError(409, 'Unblock this domain first', undefined, 'BLOCKED');
  const { row: target } = await findRow(into);
  if (target.status === 'Blocked') throw new ApiError(409, `${target.domain} is blocked`, undefined, 'TARGET_BLOCKED');
  await Organisation.updateOne({ domain: row.domain }, { $set: { mergedInto: target.domain, mergedAt: new Date(), mergedBy: String(req.user.id) } }, { upsert: true });
  const after = await fresh(target.domain);
  audit(req, res, after, { action: 'organisation.merged', summary: `Merged ${row.name} (${row.domain}) into ${target.name}`, tone: 'neutral', category: 'other', reversible: false, meta: { from: row.domain, into: target.domain, people: row.verifiedPeople } });
  res.status(200).json({ success: true, message: `${row.domain} now counts toward ${target.name}.`, data: after });
});

/**
 * POST /admin/organisations/:domain/block { reason } — no codes for this
 * domain (or, with subdomains counting, its subdomains), no company page, and
 * the badge comes off every card that shows it (kept, so unblock puts it back).
 * The cards and their typed company stay.
 */
export const blockOrganisation = asyncHandler(async (req, res) => {
  const reason = reasonOf(req);
  const { row, settings, orgs } = await findRow(req.params.domain);
  if (row.status === 'Blocked') throw new ApiError(409, 'Already blocked', { blockKind: row.blockKind }, 'ALREADY_BLOCKED');
  const domains = await domainsOfPage(row.domain, settings, orgs);
  const cards = await Card.find({ 'badge.domain': { $in: domains } }).select('_id userId badge').lean();
  await Organisation.updateOne(
    { domain: row.domain },
    { $set: { blocked: { at: new Date(), by: String(req.user.id), reason }, heldBadges: cards.map((c) => ({ cardId: c._id, userId: c.userId, badge: c.badge })) } },
    { upsert: true }
  );
  if (cards.length) await Card.updateMany({ _id: { $in: cards.map((c) => c._id) } }, { $set: { badge: null } });
  const after = await fresh(row.domain);
  audit(req, res, after, { action: 'organisation.blocked', summary: `Blocked ${row.domain}${cards.length ? ` · badge off ${cards.length} card(s)` : ''}`, tone: 'danger', category: 'enforcement', reversible: true, reason, meta: { domains, badgesOff: cards.length } });
  res.status(200).json({ success: true, message: `${row.domain} blocked. ${cards.length} card(s) now show Self-declared.`, data: { ...after, badgesOff: cards.length } });
});

/**
 * POST /admin/organisations/:domain/unblock — a team block ends and the badges
 * come back on cards that still have none, while the owner still holds the
 * address in date. A lookalike is marked checked (allowed from now on).
 */
export const unblockOrganisation = asyncHandler(async (req, res) => {
  const { row } = await findRow(req.params.domain);
  if (row.blockKind === 'free-mail') throw new ApiError(409, 'Remove it from the free-mail list in Settings', undefined, 'FREE_MAIL');
  if (row.blockKind !== 'manual' && row.blockKind !== 'lookalike' && !row.flagged) throw new ApiError(409, 'This domain is not blocked', undefined, 'NOT_BLOCKED');
  const org = await Organisation.findOne({ domain: row.domain }).lean();
  let restored = 0;
  if (row.blockKind === 'manual') {
    const now = new Date();
    for (const h of org?.heldBadges ?? []) {
      const email = await WorkEmail.findOne({ email: h.badge?.email, userId: h.userId, expiresAt: { $gt: now } }).lean();
      if (!email) continue;
      const r = await Card.updateOne(
        { _id: h.cardId, userId: h.userId, badge: null },
        { $set: { badge: { type: 'work_email', email: email.email, domain: email.domain, verifiedAt: email.verifiedAt, expiresAt: email.expiresAt } } }
      );
      restored += r.modifiedCount;
    }
    await Organisation.updateOne({ domain: row.domain }, { $set: { blocked: null, heldBadges: [] } });
  } else {
    await Organisation.updateOne({ domain: row.domain }, { $set: { lookalikeOk: true } }, { upsert: true });
  }
  const after = await fresh(row.domain);
  audit(req, res, after, {
    action: 'organisation.unblocked',
    summary: row.blockKind === 'manual' ? `Unblocked ${row.domain}${restored ? ` · badge back on ${restored} card(s)` : ''}` : `Allowed lookalike ${row.domain}`,
    tone: 'success',
    category: 'enforcement',
    reversible: true,
    meta: { restored, kind: row.blockKind ?? 'lookalike' },
  });
  res.status(200).json({ success: true, message: row.blockKind === 'manual' ? `${row.domain} unblocked. Badge back on ${restored} card(s).` : `${row.domain} allowed.`, data: { ...after, badgesBack: restored } });
});
