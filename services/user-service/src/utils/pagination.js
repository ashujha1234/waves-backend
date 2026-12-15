import { ApiError } from './ApiError.js';

/**
 * One pagination contract, shared by every list endpoint in the product.
 *
 * The four services used to disagree. hotspot-service answered **400** to
 * `limit=51`; feed-service, notification-service and this one silently gave
 * you 20 rows and said nothing. So the same client code hit a hard failure on one
 * screen and an invisible truncation on the next, and there was no way to tell
 * the second had happened.
 *
 * The rules, in the order they matter:
 *
 * 1. **An over-ask clamps, it never fails.** `limit=500` gives you `MAX_LIMIT`.
 *    A 400 on a listing is a blank screen for somebody holding a phone, and
 *    fixing it needs an app release; a clamp is a shorter list.
 *
 * 2. **A malformed value is still a 400.** `limit=abc`, `limit=2.5`,
 *    `limit[$gt]=1` are broken requests, not greedy ones, and answering 200 to
 *    them hides a bug in the caller. The `Number.parseInt(...) || 20` idiom this
 *    replaces fell back to the default for all three, so a client sending a
 *    string where a number goes never found out.
 *
 * 3. **The response says what actually happened.** `meta` carries `limit` and
 *    `maxLimit` always, and `requestedLimit` / `requestedPage` *only* when they
 *    differed from what was applied. That last part is the point: an app asking
 *    for 200 rows and receiving 20 had nothing to read that explained it.
 *
 * 4. **A parameter that cannot be honoured is refused, not ignored.** Most lists
 *    here page by offset, so `cursor` is refused on those — accepting and
 *    discarding it would let a client believe it was walking a feed while
 *    re-reading page one for ever. The connection list is the one exception
 *    (see `readCursorPage` below): it grows the way a feed does, so it pages
 *    by cursor instead, and `page` is what gets refused there. Either way, a
 *    parameter this endpoint has no way to honour is not an over-ask, so
 *    rule 1 does not cover it.
 *
 * The same contract lives in hotspot-service, feed-service and
 * notification-service. Four copies rather than a shared package because the
 * services are independent deployables by design; what has to stay in step is
 * the contract, so it is written out in full here.
 */

/**
 * 50 across all four services. A ceiling that differs per service is the problem
 * this file exists to fix, so it is one number here rather than one per endpoint —
 * the catalogs, the connection list and the admin queues all used to cap at 100.
 */
export const MAX_LIMIT = 50;
export const DEFAULT_LIMIT = 20;

const badNumber = (field, what) =>
  new ApiError(400, `${field}: ${field} must be ${what}`, { [field]: `${field} must be ${what}` });

/**
 * Coerce-or-refuse. Absent means "use the fallback"; anything present has to be a
 * whole number, and range is settled by clamping in the readers below.
 */
const wholeNumber = (raw, field, fallback) => {
  if (raw === undefined || raw === '') return fallback;

  // Express turns `?limit[$gt]=1` into an object. Caught by name so the message
  // is about the shape rather than a NaN further down.
  if (typeof raw !== 'string' && typeof raw !== 'number') throw badNumber(field, 'a number');

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw badNumber(field, 'a number');
  if (!Number.isInteger(parsed)) throw badNumber(field, 'a whole number');

  return parsed;
};

const clampLimit = (asked, maxLimit) => {
  const limit = Math.min(Math.max(asked, 1), maxLimit);
  return { limit, maxLimit, ...(limit === asked ? {} : { requestedLimit: asked }) };
};

/** Rejects a parameter this endpoint has no way to honour. See rule 4. */
const refuse = (query, field, message) => {
  if (query[field] !== undefined) throw new ApiError(400, `${field}: ${message}`, { [field]: message });
};

/**
 * `limit` for a list that returns one truncated slice and nothing more — the
 * catalogs, people search. Neither `page` nor `cursor`
 * means anything there, so both are refused rather than quietly dropped: a
 * catalog that answered 200 to `?page=4` and returned page one again is how a
 * client ends up looping.
 */
export const readTopSlice = (query, { fallback = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) => {
  refuse(query, 'page', 'this list is not paginated — raise limit instead, up to the maxLimit in meta');
  refuse(query, 'cursor', 'this list is not paginated — raise limit instead, up to the maxLimit in meta');
  return clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit);
};

/**
 * `limit` for the lists here that page by cursor instead of offset — the
 * connection list and connection suggestions. `page` is refused: the way to the next page is the
 * `nextCursor` the previous response handed back, same contract as
 * feed-service's cursor-paginated lists.
 */
export const readCursorPage = (query, { fallback = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) => {
  refuse(query, 'page', 'this list is cursor-paginated — send the nextCursor from the previous response, not page');
  return clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit);
};

/**
 * `page` + `limit` for the offset-paginated lists: the admin profile list, the
 * KYC queue.
 */
export const readOffsetPage = (query, { fallback = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) => {
  refuse(query, 'cursor', 'this list is offset-paginated — send page, not cursor');
  const asked = wholeNumber(query.page, 'page', 1);
  const page = Math.max(asked, 1);

  return {
    ...clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit),
    page,
    ...(page === asked ? {} : { requestedPage: asked }),
  };
};

/**
 * The pagination half of a `meta` block. Spread it, then add whatever else the
 * endpoint reports. Keys the endpoint does not paginate by are left out rather
 * than sent as null.
 */
export const pageMeta = (q, total) => ({
  ...(q.page === undefined ? {} : { page: q.page }),
  ...(q.requestedPage === undefined ? {} : { requestedPage: q.requestedPage }),
  limit: q.limit,
  ...(q.requestedLimit === undefined ? {} : { requestedLimit: q.requestedLimit }),
  maxLimit: q.maxLimit,
  ...(total === undefined ? {} : { total }),
  ...(total === undefined || q.page === undefined ? {} : { pages: Math.ceil(total / q.limit) }),
});
