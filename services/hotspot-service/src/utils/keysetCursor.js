import { ApiError } from './ApiError.js';

/**
 * Keyset ("cursor") pagination over any multi-key Mongo sort.
 *
 * A sort spec is the same object handed to `.sort()`, e.g.
 * `{ isFeatured: -1, 'trending.score': -1, startsAt: 1, _id: 1 }`. It must end in
 * `_id` so every row has a unique position. The cursor carries the last row's
 * value for each key, and `afterClause` turns it back into "every row that sorts
 * strictly after this one".
 *
 * Why not skip/limit: a hotspot filling up or getting a join between two page
 * loads shifts every later row by one under an offset, so the next page repeats
 * or drops a card. Here only the row whose own key changed can move.
 *
 * Nulls follow Mongo's sort order, where null and missing come before every
 * number, date and boolean. Free hotspots have no `pricing.splitPerPerson` and
 * old ones may have no `trending.score`, so this is not hypothetical: a plain
 * `$gt: null` matches nothing and would end the list early.
 *
 * `pass` lets one cursor walk a list built from several queries in a row —
 * /hotspots/recommended reads interest matches, then the top-up.
 */

const get = (doc, path) => path.split('.').reduce((value, key) => value?.[key], doc);

export const encodeKeysetCursor = (doc, sort, pass) => {
  if (!doc) return null;
  const values = Object.keys(sort).map((field) => {
    const value = get(doc, field);
    if (value === undefined || value === null) return null;
    // Dates are tagged so they come back as dates whatever the field is called.
    if (value instanceof Date) return { d: value.toISOString() };
    if (field === '_id') return String(value);
    return value;
  });
  return Buffer.from(JSON.stringify({ p: pass, v: values })).toString('base64url');
};

export const decodeKeysetCursor = (cursor, sort, passes) => {
  if (!cursor) return null;
  const fields = Object.keys(sort);
  try {
    const { p, v } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!passes.includes(p) || !Array.isArray(v) || v.length !== fields.length) throw new Error();
    const values = v.map((value, i) => {
      const field = fields[i];
      if (value === null) return null;
      if (field === '_id') {
        if (!/^[a-f\d]{24}$/i.test(value)) throw new Error();
        return value;
      }
      if (typeof value === 'object') {
        const date = new Date(value?.d);
        if (typeof value?.d !== 'string' || Number.isNaN(date.getTime())) throw new Error();
        return date;
      }
      if (!['number', 'boolean', 'string'].includes(typeof value)) throw new Error();
      return value;
    });
    return { pass: p, values };
  } catch {
    throw new ApiError(400, 'Invalid cursor');
  }
};

/**
 * One page of a list made of several queries read back to back.
 *
 * `passes` is `[{ key, filter }]` in list order; every pass uses the same
 * `sort`. Reads one row past `limit` to know whether a next page exists, so
 * at most `passes.length` queries run and none of them skips.
 *
 * Returns `{ rows: [{ doc, pass }], nextCursor, hasNext }`.
 */
export const keysetPage = async (Model, { passes, sort, cursor, limit }) => {
  const decoded = decodeKeysetCursor(cursor, sort, passes.map((p) => p.key));
  const firstPass = decoded ? passes.findIndex((p) => p.key === decoded.pass) : 0;

  const fetched = [];
  for (let i = firstPass; i < passes.length && fetched.length <= limit; i += 1) {
    const { key, filter } = passes[i];
    const where = decoded && i === firstPass ? { $and: [filter, afterClause(sort, decoded.values)] } : filter;
    // Lean first, hydrated after: the cursor must carry what is *stored*, which
    // is what Mongo sorts on. A hydrated document fills schema defaults in — an
    // old hotspot with no `visibility` reads back as 'public' — and a cursor
    // built from that points at a row that does not exist, so paging loops.
    const raws = await Model.find(where).sort(sort).limit(limit + 1 - fetched.length).lean();
    fetched.push(...raws.map((raw) => ({ raw, doc: Model.hydrate(raw), pass: key })));
  }

  const hasNext = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    rows: rows.map(({ doc, pass }) => ({ doc, pass })),
    hasNext,
    nextCursor: hasNext ? encodeKeysetCursor(last.raw, sort, last.pass) : null,
  };
};

/** Rows strictly after `value` on one key, in that key's direction. Null = no rows. */
const beyond = (field, direction, value) => {
  if (direction === 1) {
    // Ascending: everything non-null is after a null.
    return value === null ? { [field]: { $ne: null } } : { [field]: { $gt: value } };
  }
  // Descending: nothing sorts below null; after a value come smaller ones, then nulls.
  if (value === null) return null;
  return { $or: [{ [field]: { $lt: value } }, { [field]: null }] };
};

const equal = (field, value) => ({ [field]: value === null ? null : value });

/**
 * `(k1 after v1) OR (k1 = v1 AND k2 after v2) OR …` — the keyset condition.
 * Returned as a standalone clause; put it in `$and` beside the list's own filter
 * so its `$or` cannot overwrite one already there.
 */
export const afterClause = (sort, values) => {
  const fields = Object.keys(sort);
  const branches = [];
  fields.forEach((field, i) => {
    const step = beyond(field, sort[field], values[i]);
    if (!step) return;
    const prefix = fields.slice(0, i).map((f, j) => equal(f, values[j]));
    branches.push(prefix.length ? { $and: [...prefix, step] } : step);
  });
  // No branch can match: the cursor was the very last row.
  return branches.length ? { $or: branches } : { _id: { $exists: false } };
};
