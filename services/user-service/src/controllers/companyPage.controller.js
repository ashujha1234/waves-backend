import { Card } from '../models/card.model.js';
import { Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { blockedIdsFor } from '../utils/blocks.js';
import { cardSettings } from '../utils/consoleSettings.js';
import { domainsOfPage, listedMatch, loadOrgs, pageOf } from '../utils/organisations.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Company page (BE-13) — viewer_screens.dart CompanyPageScreen (CO-S) and the
 * "Zerodha on chum · 2 of 3 colleagues" tile on the work card.
 *
 * Nobody creates or claims it: it is the list of people with a valid Work
 * email badge (BE-5) at one domain. Who is on it:
 *
 * - a live Company or Professional card with an in-date badge for the domain
 * - `reach: 'everyone'` — a card kept to connections, nearby or link-only is
 *   not put in a directory anyone can open
 * - `listOnCompanyPage` not switched off by the owner
 * - owner account active; nobody the viewer has blocked or is blocked by
 * - one row per person (their primary / newest such card)
 *
 * The page goes live at `orgThreshold` people (console Settings, default 3;
 * `threshold` in the answer). Until then only the people on it can see who is
 * there; anyone else gets the count. The work email itself is never shown —
 * only the domain.
 *
 * AD-12 (console Organisations): a domain merged into another answers with
 * that page (`domain` = the page's domain, `requestedDomain` = asked); with
 * "Subdomains count" on, team.zerodha.com is zerodha.com's page; a blocked
 * domain answers 404 COMPANY_BLOCKED; the team can set the page's name.
 */
export const COMPANY_PAGE_THRESHOLD = 3;
const MAX_PEOPLE = 200;
const DOMAIN = /^(?=.{3,120}$)([a-z0-9-]+\.)+[a-z]{2,}$/;

const mostCommon = (values) => {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/** GET /cards/companies/:domain */
export const getCompanyPage = asyncHandler(async (req, res) => {
  const domain = String(req.params.domain ?? '').trim().toLowerCase().replace(/^@/, '');
  if (!DOMAIN.test(domain)) throw new ApiError(400, 'That is not a company domain', { domain: 'e.g. zerodha.com' });
  const viewerId = req.user.id;
  const now = new Date();
  const settings = await cardSettings();
  const orgs = await loadOrgs();
  const page = pageOf(domain, settings, orgs);
  const org = orgs.get(page);
  if (org?.blocked) throw new ApiError(404, 'This company page is not available', { domain }, 'COMPANY_BLOCKED');
  const threshold = settings.orgThreshold;
  const domains = await domainsOfPage(page, settings, orgs);

  const cards = await Card.find({ ...listedMatch(now), 'badge.domain': { $in: domains } })
    .sort({ isPrimary: -1, publishedAt: -1, createdAt: -1 })
    .limit(MAX_PEOPLE * 2);

  // One row a person.
  const byUser = new Map();
  for (const card of cards) if (!byUser.has(card.userId)) byUser.set(card.userId, card);

  const [profiles, blocked] = await Promise.all([
    Profile.find({ userId: { $in: [...byUser.keys()] } }).select('userId displayName fullName username avatarKey status').lean(),
    blockedIdsFor(viewerId),
  ]);
  const profileById = new Map(profiles.map((p) => [p.userId, p]));
  const blockedSet = blocked ?? new Set();

  const people = [];
  for (const [userId, card] of byUser) {
    const profile = profileById.get(userId);
    if (!profile || (profile.status ?? 'active') !== 'active') continue;
    if (blockedSet.has(userId)) continue;
    people.push({ userId, card, profile });
  }

  const count = people.length;
  const live = count >= threshold;
  const mine = people.some((p) => p.userId === viewerId);
  const canSeePeople = live || mine;

  const rows = canSeePeople
    ? people
        .sort((a, b) => (a.userId === viewerId ? -1 : b.userId === viewerId ? 1 : a.card.badge.verifiedAt - b.card.badge.verifiedAt))
        .slice(0, MAX_PEOPLE)
        .map(({ userId, card, profile }) => ({
          userId,
          you: userId === viewerId,
          slug: card.slug,
          name: card.name || profile.displayName || profile.fullName || null,
          username: profile.username ?? null,
          avatarUrl: buildPublicUrl(profile.avatarKey),
          photoUrl: buildPublicUrl(card.photoKey),
          jobTitle: card.role ?? null,
          department: card.work?.department ?? null,
          city: card.city ?? null,
          experience: card.work?.experience ?? null,
          badge: { domain: card.badge.domain, verifiedAt: card.badge.verifiedAt, expiresAt: card.badge.expiresAt },
        }))
    : [];

  res.status(200).json({
    success: true,
    data: {
      domain: page,
      ...(page !== domain ? { requestedDomain: domain } : {}),
      name: org?.name || (mostCommon(people.map((p) => p.card.work?.company)) ?? page),
      industry: mostCommon(people.map((p) => p.card.work?.industry)),
      city: mostCommon(people.map((p) => p.card.city)),
      count,
      threshold,
      live,
      mine,
      people: rows,
    },
  });
});
