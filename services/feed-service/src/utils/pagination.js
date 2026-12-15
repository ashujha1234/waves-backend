import { env } from '../config/env.js';
import { ApiError } from './ApiError.js';

/**
 * One pagination contract, shared by every list endpoint in the product.
 *
 * The four services used to disagree. hotspot-service answered **400** to
 * `limit=51`; this service, notification-service and user-service silently gave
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
 *    them hides a bug in the caller. The old `pageSize` helper fell back to the
 *    default for all three, so a client sending a string where a number goes
 *    never found out.
 *
 * 3. **The response says what actually happened.** `meta` carries `limit` and
 *    `maxLimit` always, and `requestedLimit` / `requestedPage` *only* when they
 *    differed from what was applied. That last part is the point: an app asking
 *    for 200 rows and receiving 20 had nothing to read that explained it.
 *
 * 4. **A parameter that cannot be honoured is refused, not ignored.** Most lists
 *    here are cursor-paginated, and `page` used to be accepted and silently
 *    discarded — which is how somebody writes a pagination loop that re-reads the
 *    first page for ever. That is not an over-ask, so rule 1 does not cover it.
 *
 * The same contract lives in hotspot-service, notification-service and
 * user-service. Four copies rather than a shared package because the services are
 * independent deployables by design; what has to stay in step is the contract,
 * so it is written out in full here.
 */

/**
 * 50 across all four services. Read from config so a deployment can still tune
 * it, but the default matches the other three — a ceiling that differs per
 * service is the problem this file exists to fix.
 */
export const MAX_LIMIT = env.post.maxPageSize;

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
 * `limit` for a **cursor-paginated** list — the feed, explore, a user's posts,
 * the saved list. `page` is refused: the way to the next page is the `nextCursor`
 * the previous response handed back.
 */
export const readCursorPage = (query, { fallback = env.post.pageSize, maxLimit = MAX_LIMIT } = {}) => {
  refuse(query, 'page', 'this list is cursor-paginated — send the nextCursor from the previous response, not page');
  return clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit);
};

/**
 * `limit` for a list that returns one truncated slice and nothing more — who
 * liked a post, matching posts for a search. Neither `page` nor `cursor` means
 * anything, so both are refused rather than quietly dropped.
 */
export const readTopSlice = (query, { fallback = env.post.pageSize, maxLimit = MAX_LIMIT } = {}) => {
  refuse(query, 'page', 'this list is not paginated — raise limit instead, up to the maxLimit in meta');
  return clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit);
};

/**
 * `page` + `limit` for the one list here that really is offset-paginated: the
 * comment thread, which the design pages rather than scrolls.
 */
export const readOffsetPage = (query, { fallback = env.post.pageSize, maxLimit = MAX_LIMIT } = {}) => {
  const asked = wholeNumber(query.page, 'page', 1);
  const page = Math.max(asked, 1);

  return {
    ...clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit),
    page,
    ...(page === asked ? {} : { requestedPage: asked }),
  };
};

/**
 * A list that answers to either style: `page` + `limit`, or `cursor` + `limit`.
 *
 * The comment thread is the one place this is worth the extra branch. The design
 * pages it and the app already sends `page`, so refusing `page` would break a
 * shipped screen — but a comment list shifts under the reader every time someone
 * comments, which is exactly what an offset cannot survive. So both work, the
 * reader picks, and new screens can pick the stable one.
 *
 * Sending both is a 400 rather than a silent preference: the two disagree about
 * where the page starts, and guessing which one the caller meant is how a
 * pagination loop ends up reading the same rows for ever.
 */
export const readHybridPage = (query, { fallback = env.post.pageSize, maxLimit = MAX_LIMIT } = {}) => {
  const usesCursor = query.cursor !== undefined && query.cursor !== '';

  if (usesCursor && query.page !== undefined) {
    throw new ApiError(400, 'cursor: send page or cursor, not both', {
      cursor: 'send page or cursor, not both',
    });
  }

  const limit = clampLimit(wholeNumber(query.limit, 'limit', fallback), maxLimit);
  return usesCursor ? { ...limit, mode: 'cursor' } : { ...readOffsetPage(query, { fallback, maxLimit }), mode: 'offset' };
};

/**
 * How many child rows ride along with each row of a page — the reply previews
 * under a comment, today. Same clamp-don't-fail rule as `limit` (rule 1), and a
 * malformed value is still a 400 (rule 2).
 *
 * Unlike a page size, 0 is a legitimate ask: "list the comments, I do not want
 * their replies yet" is a real screen, so the floor here is 0 rather than 1.
 */
export const readNestedLimit = (query, field, { fallback, maxLimit }) => {
  const asked = wholeNumber(query[field], field, fallback);
  const limit = Math.min(Math.max(asked, 0), maxLimit);

  return { limit, maxLimit, ...(limit === asked ? {} : { requested: asked }) };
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
