import { z } from 'zod';

/**
 * One pagination contract, shared by every list endpoint in the product.
 *
 * The four services used to disagree. hotspot-service answered **400** to
 * `limit=51`; feed-service, notification-service and user-service silently gave
 * you 20 rows and said nothing. So the same client code hit a hard failure on one
 * screen and an invisible truncation on the next, and there was no way to tell
 * the second had happened.
 *
 * The rules, in the order they matter:
 *
 * 1. **An over-ask clamps, it never fails.** `limit=500` gives you `MAX_LIMIT`.
 *    A 400 on a listing is a blank screen for somebody holding a phone, and
 *    fixing it needs an app release; a clamp is a shorter list. Same for a
 *    nonsense page — `page=-3` reads page 1.
 *
 * 2. **A malformed value is still a 400.** `limit=abc`, `limit=2.5`,
 *    `limit[$gt]=1` are broken requests, not greedy ones, and answering 200 to
 *    them hides a bug in the caller. Over-range and un-parseable are different
 *    facts and get different answers.
 *
 * 3. **The response says what actually happened.** `meta` carries `limit` and
 *    `maxLimit` always, and `requestedLimit` / `requestedPage` *only* when they
 *    differed from what was applied. That last part is the whole point: an app
 *    asking for 200 rows and receiving 20 currently has nothing to read that
 *    explains it, so the truncation is invisible until somebody notices a list
 *    that stops scrolling.
 */
export const MAX_LIMIT = 50;
export const DEFAULT_LIMIT = 20;

/**
 * Coerces to a whole number and refuses anything that is not one.
 *
 * No `.min()` and no `.max()` on purpose — range is settled by clamping in
 * `applyPagination`, so an over-ask cannot reach the error path. What survives
 * here is exactly rule 2: a value that is not a number at all.
 */
const wholeNumber = (label) =>
  z.coerce
    .number({ invalid_type_error: `${label} must be a number` })
    .int(`${label} must be a whole number`);

/** `page` for an offset-paginated schema. Out-of-range is clamped, not refused. */
export const pageField = wholeNumber('page').default(1);

/**
 * `limit` for an offset-paginated schema.
 *
 * `fallback` is what an absent `limit` means for this endpoint — the attendee
 * list wants 50 where a listing wants 20 — and is unrelated to the ceiling,
 * which is `MAX_LIMIT` for everybody.
 */
export const limitField = (fallback = DEFAULT_LIMIT) => wholeNumber('limit').default(fallback);

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

/**
 * Clamps whatever `page`/`limit` a parsed query carries and records what was
 * asked for when it differed. Called once, inside `parseQuery`, so no endpoint
 * can forget it.
 */
export const applyPagination = (data, { maxLimit = MAX_LIMIT } = {}) => {
  const out = { ...data };

  if (typeof out.page === 'number') {
    const page = clamp(out.page, 1, Number.MAX_SAFE_INTEGER);
    if (page !== out.page) out.requestedPage = out.page;
    out.page = page;
  }

  if (typeof out.limit === 'number') {
    const limit = clamp(out.limit, 1, maxLimit);
    if (limit !== out.limit) out.requestedLimit = out.limit;
    out.limit = limit;
    out.maxLimit = maxLimit;
  }

  return out;
};

/**
 * The pagination half of a `meta` block. Spread it, then add whatever else the
 * endpoint reports:
 *
 *   meta: { ...pageMeta(q, total, req), tab: q.tab, counts }
 *
 * Keys the endpoint does not paginate by are left out rather than sent as null —
 * the invite candidate list has no `page`, and inventing one would suggest a
 * second page exists.
 *
 * `req` is optional only so an old call site cannot crash; pass it. Without it
 * the response loses `nextUrl`/`prevUrl` and the client is back to assembling
 * page links by hand from `page` and `pages` — see `pageLinks`.
 */
/**
 * The origin the client actually asked for, not the one this process listens on.
 *
 * Behind the gateway `changeOrigin` rewrites Host to the service's own address,
 * so `req.get('host')` here is something no phone can reach. The gateway passes
 * the original in `x-forwarded-host` / `x-forwarded-proto`; those win when
 * present, and the direct-to-service case — one service on its own port in dev —
 * falls back to the request's own host, which is then the right answer.
 */
const originOf = (req) => {
  const first = (value) => (value ? String(value).split(',')[0].trim() : '');
  const host = first(req.get('x-forwarded-host')) || req.get('host');
  const proto = first(req.get('x-forwarded-proto')) || req.protocol || 'http';
  return host ? `${proto}://${host}` : '';
};

/**
 * `nextUrl` / `prevUrl` — this same request with `page` moved by one.
 *
 * Built from the request's own query string rather than from the parsed `q`, so
 * every filter the caller sent (phase, sort, search, lat/lng, anything added
 * later) survives into the link without this helper having to know it exists.
 * `limit` is overwritten with what was actually applied, so following a link
 * after an over-ask keeps the clamped page size instead of re-asking for 500.
 *
 * Both are `null` rather than absent at the ends of the list: a client looping
 * `while (nextUrl)` needs the key to be there and falsy on the last page.
 */
export const pageLinks = (req, q, total) => {
  if (!req || q.page === undefined || q.limit === undefined) return {};

  const pages = Math.ceil(total / q.limit);
  const hasNext = q.page < pages;
  const hasPrev = q.page > 1;

  const [path, queryString = ''] = (req.originalUrl || req.url || '').split('?');
  const urlFor = (page) => {
    const params = new URLSearchParams(queryString);
    params.set('page', String(page));
    params.set('limit', String(q.limit));
    return `${originOf(req)}${path}?${params.toString()}`;
  };

  return {
    hasNext,
    hasPrev,
    nextUrl: hasNext ? urlFor(q.page + 1) : null,
    prevUrl: hasPrev ? urlFor(q.page - 1) : null,
  };
};

export const pageMeta = (q, total, req) => ({
  ...(q.page === undefined ? {} : { page: q.page }),
  ...(q.requestedPage === undefined ? {} : { requestedPage: q.requestedPage }),
  ...(q.limit === undefined ? {} : { limit: q.limit }),
  ...(q.requestedLimit === undefined ? {} : { requestedLimit: q.requestedLimit }),
  ...(q.maxLimit === undefined ? {} : { maxLimit: q.maxLimit }),
  total,
  // `Math.ceil(0 / n)` is 0, and an empty list reporting zero pages is what every
  // hotspot-service endpoint already said. Left alone rather than floored to 1,
  // so this helper is a rename of the existing arithmetic and not a change to it.
  ...(q.limit === undefined ? {} : { pages: Math.ceil(total / q.limit) }),
  ...pageLinks(req, q, total),
});

/**
 * The same contract for the handful of endpoints that read `req.query` directly
 * instead of going through a zod schema — reviews, participants, the saved list.
 *
 * A malformed value cannot be reported as a 400 from here without every caller
 * growing a try/catch, so it falls back to the default, which is what those
 * endpoints already did. Rule 2 applies wherever there is a schema; these are
 * the places to migrate next, not a second contract.
 */
export const readPagination = (query, { fallback = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) => {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);

  return applyPagination(
    {
      page: Number.isNaN(rawPage) ? 1 : rawPage,
      limit: Number.isNaN(rawLimit) ? fallback : rawLimit,
    },
    { maxLimit }
  );
};
