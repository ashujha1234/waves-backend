import { ApiError } from './ApiError.js';

/**
 * Keyset pagination on (acceptedAt, _id), for the one list here that grows the
 * same way a feed does: connections. `skip`-based paging drifts as soon as a
 * new connection lands mid-scroll — the row a client is about to see shifts by
 * one, so page 2 repeats or drops a row. A cursor carrying the last row's sort
 * key is stable no matter what accepts meanwhile.
 *
 * Mirrors feed-service's `utils/cursor.js` exactly, on a different sort key —
 * see that file's note on why this is four independent copies, not a shared
 * package.
 */
export const encodeCursor = (doc) =>
  doc ? Buffer.from(`${new Date(doc.acceptedAt).toISOString()}|${doc._id}`).toString('base64url') : null;

export const decodeCursor = (cursor) => {
  if (!cursor) return null;

  try {
    const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    const acceptedAt = new Date(iso);
    if (Number.isNaN(acceptedAt.getTime()) || !/^[a-f\d]{24}$/i.test(id)) throw new Error('malformed');
    return { acceptedAt, id };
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
      { acceptedAt: { $lt: decoded.acceptedAt } },
      { acceptedAt: decoded.acceptedAt, _id: { $lt: decoded.id } },
    ],
  };
};

/**
 * Keyset cursor for "People You Might Know", which is ranked by a computed
 * score rather than a stored field — so the cursor carries the last card's
 * (score, userId) instead of a date and an _id.
 *
 * `String(score)` round-trips a JS double exactly, and the score is recomputed
 * with the same arithmetic on every request, so an equality test against it is
 * safe. userId breaks ties, ascending.
 */
export const encodeScoreCursor = (entry) =>
  entry ? Buffer.from(`${entry.score}|${entry.userId}`).toString('base64url') : null;

export const decodeScoreCursor = (cursor) => {
  if (!cursor) return null;

  try {
    if (typeof cursor !== 'string') throw new Error('malformed');
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const split = raw.indexOf('|');
    const score = Number(raw.slice(0, split));
    const userId = raw.slice(split + 1);
    if (split < 1 || !Number.isFinite(score) || !userId) throw new Error('malformed');
    return { score, userId };
  } catch {
    throw new ApiError(400, 'Invalid cursor');
  }
};

/**
 * Keyset cursor on (createdAt, _id) — the Blocked users list, which is newest
 * first by when the block happened. Same wire format as the connection cursor,
 * on a different date field, so a client treats every cursor here as opaque.
 */
export const encodeCreatedCursor = (doc) =>
  doc ? Buffer.from(`${new Date(doc.createdAt).toISOString()}|${doc._id}`).toString('base64url') : null;

export const createdCursorFilter = (cursor) => {
  if (!cursor) return {};
  // Same decoder — the payload shape is identical, only the field name differs.
  const decoded = decodeCursor(typeof cursor === 'string' ? cursor : '\u0000');
  return {
    $or: [
      { createdAt: { $lt: decoded.acceptedAt } },
      { createdAt: decoded.acceptedAt, _id: { $lt: decoded.id } },
    ],
  };
};

/**
 * Keyset cursor on (order, _id), both ascending — the help articles list, which
 * is in the admin-set display `order` rather than by date. `_id` breaks ties
 * between articles sharing an `order`. Opaque to the client like every cursor here.
 */
export const encodeOrderCursor = (doc) =>
  doc ? Buffer.from(`${doc.order ?? 0}|${doc._id}`).toString('base64url') : null;

export const orderCursorFilter = (cursor) => {
  if (!cursor) return {};

  let order;
  let id;
  try {
    if (typeof cursor !== 'string') throw new Error('malformed');
    [order, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    order = Number(order);
    if (!Number.isInteger(order) || !/^[a-f\d]{24}$/i.test(id)) throw new Error('malformed');
  } catch {
    throw new ApiError(400, 'Invalid cursor');
  }

  return { $or: [{ order: { $gt: order } }, { order, _id: { $gt: id } }] };
};

export const paginate = (docs, limit, encode = encodeCursor) => {
  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  return { page, nextCursor: hasMore ? encode(page[page.length - 1]) : null };
};

/**
 * Combines several Mongo filter objects safely.
 *
 * `{ ...ownerFilter, ...cursorFilter(cursor) }` is the bug this exists to
 * stop: `ownerFilter` here carries its own top-level `$or` (userA/userB), and
 * `cursorFilter` carries another. Object spread lets the second silently
 * replace the first instead of merging with it — on this endpoint that meant
 * every page past the first dropped the "these rows belong to this owner"
 * clause entirely and answered with *anyone's* accepted connections older than
 * the cursor. Wrapping each filter in its own `$and` slot keeps them from ever
 * touching the same key. See feed-service's identical `mergeFilters` — same
 * bug, found the same day, one call site each.
 */
export const mergeFilters = (...filters) => {
  const clauses = filters.filter((f) => f && Object.keys(f).length);
  if (clauses.length <= 1) return clauses[0] ?? {};
  return { $and: clauses };
};
