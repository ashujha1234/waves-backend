import { ApiError } from './ApiError.js';

/**
 * Keyset pagination on (createdAt, _id).
 *
 * Not skip/limit: a feed has posts arriving constantly, and `skip` shifts by one
 * every time someone posts, so page 2 would repeat or drop rows. A cursor
 * carrying the last row's sort key is stable no matter what arrives meanwhile —
 * which also lets the full-screen viewer keep swiping through the same Explore
 * list it was opened from.
 *
 * `_id` is the tiebreaker because two posts can share a millisecond.
 */
export const encodeCursor = (doc) =>
  doc ? Buffer.from(`${new Date(doc.createdAt).toISOString()}|${doc._id}`).toString('base64url') : null;

export const decodeCursor = (cursor) => {
  if (!cursor) return null;

  try {
    const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    const createdAt = new Date(iso);
    if (Number.isNaN(createdAt.getTime()) || !/^[a-f\d]{24}$/i.test(id)) throw new Error('malformed');
    return { createdAt, id };
  } catch {
    throw new ApiError(400, 'Invalid cursor');
  }
};

/** Everything strictly older than the cursor position, newest-first ordering. */
export const cursorFilter = (cursor) => {
  const decoded = decodeCursor(cursor);
  if (!decoded) return {};

  return {
    $or: [
      { createdAt: { $lt: decoded.createdAt } },
      { createdAt: decoded.createdAt, _id: { $lt: decoded.id } },
    ],
  };
};

/**
 * The mirror of `cursorFilter` for a list read oldest-first — a comment thread,
 * where the conversation runs forwards and "more" means newer, not older.
 *
 * Same cursor format either way, so `encodeCursor` and `paginate` are shared;
 * only the direction of the comparison changes.
 */
export const cursorFilterAsc = (cursor) => {
  const decoded = decodeCursor(cursor);
  if (!decoded) return {};

  return {
    $or: [
      { createdAt: { $gt: decoded.createdAt } },
      { createdAt: decoded.createdAt, _id: { $gt: decoded.id } },
    ],
  };
};

/**
 * Cursor for the trending sort, carrying (score, _id) instead of (createdAt, _id).
 *
 * Scores are stable — the age term is fixed at creation and engagement only
 * nudges the log — so a reader scrolling Explore is not shuffled mid-scroll the
 * way an offset would be by every new post.
 */
export const encodeScoreCursor = (doc) =>
  doc
    ? Buffer.from(`${doc.trending?.score ?? 0}|${doc._id}`).toString('base64url')
    : null;

export const scoreCursorFilter = (cursor) => {
  if (!cursor) return {};

  let score;
  let id;
  try {
    [score, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    score = Number.parseFloat(score);
    if (!Number.isFinite(score) || !/^[a-f\d]{24}$/i.test(id)) throw new Error('malformed');
  } catch {
    throw new ApiError(400, 'Invalid cursor');
  }

  return {
    $or: [
      { 'trending.score': { $lt: score } },
      { 'trending.score': score, _id: { $lt: id } },
    ],
  };
};

export const paginate = (docs, limit, encode = encodeCursor) => {
  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  return { page, nextCursor: hasMore ? encode(page[page.length - 1]) : null };
};

/**
 * Combines several Mongo filter objects safely.
 *
 * `{ ...feedFilter(...), ...cursorFilter(cursor) }` is the bug this exists to
 * stop: both can carry a top-level `$or`, and object spread lets the second
 * one silently replace the first rather than merge with it. On `GET /posts`
 * that meant every page past the first dropped the audience `$or` entirely —
 * own/connections/discovery-category — and answered with every active post in
 * the collection older than the cursor, `connections`-only posts from
 * strangers included. Wrapping each filter in its own `$and` slot keeps them
 * from ever touching the same key, whether or not either one carries `$or`.
 * A `{}` (cursor absent, category absent) is dropped rather than kept, since
 * an empty clause inside `$and` is harmless but noisy.
 */
export const mergeFilters = (...filters) => {
  const clauses = filters.filter((f) => f && Object.keys(f).length);
  if (clauses.length <= 1) return clauses[0] ?? {};
  return { $and: clauses };
};
