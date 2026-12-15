import { Card } from '../models/card.model.js';
import { Organisation } from '../models/organisation.model.js';
import { WorkEmail } from '../models/workEmail.model.js';
import { cardSettings } from './consoleSettings.js';

/**
 * AD-12: which company page a work-email domain belongs to, and whether chum
 * takes codes for it at all. Shared by the app's work-email + company-page
 * APIs and the console's Organisations page.
 *
 * domain -> (subdomainsCount: its registrable domain) -> (mergedInto chain) = page
 */

// Two-label public suffixes common in India / for Indian companies.
const SUFFIX2 = new Set([
  'co.in', 'ac.in', 'gov.in', 'org.in', 'net.in', 'edu.in', 'res.in', 'nic.in', 'firm.in', 'gen.in', 'ind.in',
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'co.jp', 'com.sg', 'co.nz', 'com.br', 'co.za', 'com.my',
]);

export const registrable = (domain) => {
  const parts = String(domain).toLowerCase().split('.').filter(Boolean);
  const keep = parts.length > 2 && SUFFIX2.has(parts.slice(-2).join('.')) ? 3 : 2;
  return parts.slice(-keep).join('.');
};

/** Domain -> its page root before merges. */
export const rootOf = (domain, settings) => (settings.subdomainsCount ? registrable(domain) : String(domain).toLowerCase());

/** Follows merges (at most a few hops; a loop stops where it started). */
export const followMerges = (domain, orgs) => {
  let d = domain;
  const seen = new Set([d]);
  for (let i = 0; i < 5; i++) {
    const next = orgs.get(d)?.mergedInto;
    if (!next || seen.has(next)) break;
    seen.add(next);
    d = next;
  }
  return d;
};

export const loadOrgs = async () => new Map((await Organisation.find({}).lean()).map((o) => [o.domain, o]));

export const pageOf = (domain, settings, orgs) => followMerges(rootOf(domain, settings), orgs);

// Damerau-Levenshtein distance capped at 2 (enough for "one letter off").
const near = (a, b) => {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
};

/**
 * The known domain this one imitates (one letter off: gmall.com / gmail.com,
 * infosyss.com / infosys.com), or null. Only the name part is compared and the
 * ending must match, so zoho.in vs zoho.com is not a lookalike.
 */
export const lookalikeOf = (domain, known) => {
  const d = String(domain).toLowerCase();
  const tail = d.slice(d.indexOf('.'));
  const name = d.slice(0, d.indexOf('.'));
  if (name.length < 4) return null;
  for (const k of known) {
    if (k === d || !k.endsWith(tail) || k.slice(k.indexOf('.')) !== tail) continue;
    if (near(name, k.slice(0, k.indexOf('.'))) === 1) return k;
  }
  return null;
};

/** Domains with a live company page (enough listed people), for lookalike checks. */
export const livePageDomains = async (settings) => {
  const rows = await Card.aggregate([
    { $match: listedMatch() },
    { $group: { _id: '$badge.domain', users: { $addToSet: '$userId' } } },
  ]);
  return rows.filter((r) => r.users.length >= settings.orgThreshold).map((r) => r._id);
};

/** BE-13's "who is on a company page" rule, as a card query. */
export const listedMatch = (now = new Date()) => ({
  kind: { $in: ['company', 'professional'] },
  isActive: true,
  status: { $ne: 'draft' },
  reach: 'everyone',
  listOnCompanyPage: { $ne: false },
  'badge.expiresAt': { $gt: now },
  'moderation.removedAt': { $exists: false },
});

/**
 * Why chum will not send / check a code for this address's domain, or null:
 * { code: 'FREE_MAIL' | 'DOMAIN_BLOCKED', status, message, details }.
 */
export const domainRefusal = async (domain) => {
  const settings = await cardSettings();
  const d = String(domain).toLowerCase();
  if (settings.freeMailDomains.has(d)) {
    return { status: 422, code: 'FREE_MAIL', message: 'Use your work email — personal mailboxes cannot show an employer', details: { domain: d } };
  }
  const orgs = await loadOrgs();
  const blockedAt = [d, rootOf(d, settings), pageOf(d, settings, orgs)].find((x) => orgs.get(x)?.blocked);
  if (blockedAt) {
    return { status: 422, code: 'DOMAIN_BLOCKED', message: `chum does not accept work emails from ${d}`, details: { domain: d } };
  }
  if (settings.lookalikes === 'blocked' && !orgs.get(pageOf(d, settings, orgs))?.lookalikeOk) {
    const like = lookalikeOf(d, [...settings.freeMailDomains, ...(await livePageDomains(settings))]);
    if (like) {
      return { status: 422, code: 'DOMAIN_BLOCKED', message: `${d} looks like ${like}. Use your real work email.`, details: { domain: d, lookalikeOf: like } };
    }
  }
  return null;
};

/** Every domain that belongs to `page` (itself, its subdomains, domains merged into it). */
export const domainsOfPage = async (page, settings, orgs) => {
  const known = new Set([page, ...orgs.keys()]);
  for (const d of await WorkEmail.distinct('domain')) known.add(d);
  for (const d of await Card.distinct('badge.domain', { 'badge.domain': { $exists: true } })) known.add(d);
  return [...known].filter((d) => d && pageOf(d, settings, orgs) === page);
};
