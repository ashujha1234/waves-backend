import mongoose from 'mongoose';

import { auditReq } from '../middlewares/adminAudit.js';
import { Card } from '../models/card.model.js';
import { Interest, InterestCategory } from '../models/catalog.model.js';
import { InterestSuggestion, suggestionKey } from '../models/interestSuggestion.model.js';
import { Profile } from '../models/profile.model.js';
import { getActivityUsage } from '../services/adminUsers.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { approveRow, loadPending, rejectRow } from './interestSuggestion.controller.js';

/**
 * AD-13 Activities — the list people pick from on General cards and hotspots,
 * and the "Add <name>" requests (BE-12 InterestSuggestion) waiting on it.
 *
 * Tabs:
 *   requested — pending suggestions (row id = suggestion id), most asked first
 *   live      — catalog activities (row id = interest id), most used first
 *   rejected  — rejected suggestions (row id = suggestion id)
 *
 * Actions on a request: approve (new catalog activity), merge into a live
 * activity or into another request, reject with a reason, undo (any decision,
 * also "reopen" a rejected one). Approve / merge into live / reject tell the
 * people who asked (card_activity_approved / card_activity_rejected, BE-12).
 * Live activities are edited in the catalog (/admin/interests).
 */

const TABS = ['requested', 'live', 'rejected'];
const DAY = 86_400_000;

// Damerau-Levenshtein, capped (names here are short).
const distance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
};

/** "Pickle ball" ~ "Pickleball", "Footbal" ~ "Football", "Padel" ~ "Pedal"? (2 letters on 5+). */
const alike = (keyA, keyB) => {
  if (!keyA || !keyB || keyA === keyB) return keyA === keyB && Boolean(keyA);
  if (Math.min(keyA.length, keyB.length) >= 4 && (keyA.includes(keyB) || keyB.includes(keyA))) return true;
  const limit = Math.min(keyA.length, keyB.length) >= 7 ? 2 : 1;
  return Math.abs(keyA.length - keyB.length) <= limit && distance(keyA, keyB) <= limit;
};

const categoriesById = async () => new Map((await InterestCategory.find({}).select('label slug').lean()).map((c) => [String(c._id), { id: String(c._id), label: c.label, slug: c.slug }]));

const peopleOf = async (ids) => {
  const rows = await Profile.find({ userId: { $in: [...new Set(ids)] } }).select('userId displayName fullName username').lean();
  return new Map(rows.map((p) => [p.userId, { userId: p.userId, name: p.displayName || p.fullName || null, username: p.username ?? null }]));
};

/** Cards still showing the typed name (waiting on the request), by suggestion. */
const waitingCards = async (rows) => {
  if (!rows.length) return new Map();
  const cards = await Card.find({ kind: 'general', 'general.activityPending': true, 'general.categoryId': { $in: [...new Set(rows.map((r) => String(r.categoryId)))] } })
    .select('general.activity general.categoryId')
    .lean();
  const out = new Map(rows.map((r) => [String(r._id), 0]));
  for (const r of rows) {
    out.set(String(r._id), cards.filter((c) => c.general.categoryId === String(r.categoryId) && suggestionKey(c.general.activity) === r.key).length);
  }
  return out;
};

const liveCardCounts = async (ids) => {
  const rows = await Card.aggregate([
    { $match: { kind: 'general', status: 'published', 'general.activityId': { $in: ids.map(String) } } },
    { $group: { _id: '$general.activityId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
};

const hotspotCounts = async (ids) => {
  if (!ids.length) return { ok: true, map: {} };
  const r = await getActivityUsage(ids.map(String));
  return { ok: r.ok, map: r.ok ? r.data ?? {} : {} };
};

const requestRow = (r, { cats, people, waiting, live, open }) => {
  const key = r.key;
  const similar = [
    ...live.filter((i) => String(i.category) === String(r.categoryId) && alike(key, suggestionKey(i.label))).map((i) => ({ id: String(i._id), name: i.label, kind: 'live' })),
    ...open.filter((o) => String(o._id) !== String(r._id) && alike(key, o.key)).map((o) => ({ id: String(o._id), name: o.label, kind: 'request' })),
  ].slice(0, 5);
  return {
    id: String(r._id),
    kind: 'request',
    name: r.label,
    category: cats.get(String(r.categoryId)) ?? null,
    status: r.status === 'pending' ? 'Requested' : r.status === 'rejected' ? 'Rejected' : r.status === 'merged' ? 'Merged' : 'Approved',
    requestedBy: r.requestedBy.map((u) => people.get(u) ?? { userId: u, name: null, username: null }),
    requests: r.requests || r.requestedBy.length,
    cards: waiting.get(String(r._id)) ?? 0,
    similar,
    rejectionReason: r.status === 'rejected' ? r.note : null,
    createdAt: r.createdAt,
    reviewedAt: r.reviewedAt ?? null,
    reviewedBy: r.reviewedBy ?? null,
  };
};

/** GET /admin/activities/stats */
export const activityStats = asyncHandler(async (req, res) => {
  const [requested, live, rejected, merged, approved, thisWeek, waiting] = await Promise.all([
    InterestSuggestion.countDocuments({ status: 'pending' }),
    Interest.countDocuments({ isActive: true }),
    InterestSuggestion.countDocuments({ status: 'rejected' }),
    InterestSuggestion.countDocuments({ status: 'merged' }),
    InterestSuggestion.countDocuments({ status: 'approved' }),
    InterestSuggestion.countDocuments({ status: 'pending', createdAt: { $gte: new Date(Date.now() - 7 * DAY) } }),
    Card.countDocuments({ kind: 'general', 'general.activityPending': true }),
  ]);
  res.status(200).json({ success: true, data: { requested, live, rejected, merged, approved, requestedThisWeek: thisWeek, cardsWaiting: waiting } });
});

/** GET /admin/activities?tab=requested|live|rejected&q=&categoryId=&page&limit */
export const listActivities = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'requested');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const q = suggestionKey(req.query.q ?? '');
  const categoryId = req.query.categoryId && mongoose.isValidObjectId(req.query.categoryId) ? String(req.query.categoryId) : null;
  const cats = await categoriesById();
  let data;
  let total;
  let usageOk = true;

  if (tab === 'live') {
    const filter = { isActive: true, ...(categoryId ? { category: categoryId } : {}) };
    let rows = await Interest.find(filter).lean();
    if (q) rows = rows.filter((i) => suggestionKey(i.label).includes(q) || suggestionKey(i.slug).includes(q));
    const [cards, usage, approvals] = await Promise.all([
      liveCardCounts(rows.map((i) => i._id)),
      hotspotCounts(rows.map((i) => i._id)),
      InterestSuggestion.find({ interestId: { $in: rows.map((i) => i._id) }, status: { $in: ['approved', 'merged'] } }).select('interestId requestedBy status').lean(),
    ]);
    usageOk = usage.ok;
    const people = await peopleOf(approvals.flatMap((a) => a.requestedBy.slice(0, 1)));
    const askedFor = new Map();
    for (const a of approvals) if (a.status === 'approved' && !askedFor.has(String(a.interestId))) askedFor.set(String(a.interestId), people.get(a.requestedBy[0]) ?? { userId: a.requestedBy[0] });
    const all = rows
      .map((i) => ({
        id: String(i._id),
        kind: 'activity',
        name: i.label,
        slug: i.slug,
        category: cats.get(String(i.category)) ?? null,
        status: 'Live',
        requestedBy: askedFor.has(String(i._id)) ? [askedFor.get(String(i._id))] : [],
        cards: cards.get(String(i._id)) ?? 0,
        hotspots: usage.map[String(i._id)]?.hotspots ?? (usage.ok ? 0 : null),
        upcomingHotspots: usage.map[String(i._id)]?.upcoming ?? (usage.ok ? 0 : null),
        similar: [],
        createdAt: i.createdAt,
      }))
      .sort((a, b) => b.cards + (b.hotspots ?? 0) - (a.cards + (a.hotspots ?? 0)) || a.name.localeCompare(b.name));
    total = all.length;
    data = all.slice((page - 1) * limit, page * limit);
  } else {
    const status = tab === 'requested' ? 'pending' : 'rejected';
    let rows = await InterestSuggestion.find({ status, ...(categoryId ? { categoryId } : {}) })
      .sort(tab === 'requested' ? { requests: -1, createdAt: 1 } : { reviewedAt: -1 })
      .lean();
    if (q) rows = rows.filter((r) => r.key.includes(q));
    total = rows.length;
    rows = rows.slice((page - 1) * limit, page * limit);
    const [people, waiting, live, open] = await Promise.all([
      peopleOf(rows.flatMap((r) => r.requestedBy)),
      waitingCards(rows),
      tab === 'requested' ? Interest.find({ isActive: true }).select('label category').lean() : [],
      tab === 'requested' ? InterestSuggestion.find({ status: 'pending' }).select('label key').lean() : [],
    ]);
    data = rows.map((r) => requestRow(r, { cats, people, waiting, live, open }));
  }
  res.status(200).json({ success: true, data, meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), tab, ...(tab === 'live' ? { hotspotCounts: usageOk } : {}) } });
});

// --- actions -------------------------------------------------------------------------

const audit = (req, res, row, entry) => {
  auditReq(req, { category: 'catalog', target: { type: 'activity', id: String(row._id ?? row.id), label: row.label ?? row.name }, service: 'user-service', ...entry });
  res.locals.audited = true;
};

const freshRow = async (id) => {
  const r = await InterestSuggestion.findById(id).lean();
  const [cats, people, waiting] = await Promise.all([categoriesById(), peopleOf(r.requestedBy), waitingCards([r])]);
  return requestRow(r, { cats, people, waiting, live: [], open: [] });
};

/** POST /admin/activities/:id/approve { label? } — add the request to the activity list. */
export const approveActivity = asyncHandler(async (req, res) => {
  const row = await loadPending(req.params.id);
  const label = req.body?.label ? String(req.body.label).trim() : null;
  if (label !== null && (label.length < 2 || label.length > 60)) throw new ApiError(400, 'Name must be 2 to 60 characters', undefined, 'VALIDATION_FAILED');
  const same = (await Interest.find({ category: row.categoryId, isActive: true }).select('label').lean()).find((i) => suggestionKey(i.label) === suggestionKey(label ?? row.label));
  if (same) throw new ApiError(409, `${same.label} is already live. Merge into it instead.`, { interestId: String(same._id) }, 'ALREADY_LIVE');
  const { interest, cardsUpdated } = await approveRow(row, label ? { label } : {}, String(req.user.id));
  audit(req, res, row, { action: 'activity.approved', summary: `Approved activity ${interest.label}${cardsUpdated ? ` · ${cardsUpdated} card(s)` : ''}`, tone: 'success', reversible: true, meta: { interestId: String(interest._id), cardsUpdated } });
  res.status(200).json({ success: true, message: `${interest.label} is live. ${row.requestedBy.length} ${row.requestedBy.length === 1 ? 'person was' : 'people were'} told.`, data: { ...(await freshRow(row._id)), interest: { id: String(interest._id), label: interest.label, slug: interest.slug }, cardsUpdated } });
});

/**
 * POST /admin/activities/:id/merge { into } — `into` is a live activity id
 * (the request's cards move onto it, people who asked are told) or another
 * request's id (the request joins it: its people and cards wait on that one,
 * nobody is told yet).
 */
export const mergeActivity = asyncHandler(async (req, res) => {
  const row = await loadPending(req.params.id);
  const into = String(req.body?.into ?? '');
  if (!mongoose.isValidObjectId(into)) throw new ApiError(400, 'Pick the activity to merge into', { into: 'an activity or request id' }, 'VALIDATION_FAILED');
  if (into === String(row._id)) throw new ApiError(409, 'That is the same request', undefined, 'SAME_ACTIVITY');

  const interest = await Interest.findOne({ _id: into, isActive: true }).lean();
  if (interest) {
    const { cardsUpdated } = await approveRow(row, { interestId: into }, String(req.user.id));
    audit(req, res, row, { action: 'activity.merged', summary: `Merged ${row.label} into ${interest.label}${cardsUpdated ? ` · ${cardsUpdated} card(s) moved` : ''}`, tone: 'neutral', reversible: true, meta: { into: { kind: 'live', id: into, label: interest.label }, cardsUpdated } });
    return res.status(200).json({ success: true, message: `Merged into ${interest.label}.`, data: { ...(await freshRow(row._id)), into: { kind: 'live', id: into, name: interest.label }, cardsUpdated } });
  }

  const target = await InterestSuggestion.findById(into);
  if (!target) throw new ApiError(404, 'That activity or request does not exist', undefined, 'TARGET_NOT_FOUND');
  if (target.status !== 'pending') throw new ApiError(409, `That request is already ${target.status}`, undefined, 'TARGET_DECIDED');
  const added = row.requestedBy.filter((u) => !target.requestedBy.includes(u));
  target.requestedBy.push(...added);
  target.requests = (target.requests || 0) + added.length;
  await target.save();
  // Cards waiting on this name now wait on the other request's name.
  const cards = await Card.find({ kind: 'general', 'general.activityPending': true, 'general.categoryId': String(row.categoryId) }).select('general').lean();
  const moved = cards.filter((c) => suggestionKey(c.general?.activity) === row.key);
  if (moved.length) {
    await Card.updateMany({ _id: { $in: moved.map((c) => c._id) } }, { $set: { 'general.activity': target.label, 'general.categoryId': String(target.categoryId) } });
  }
  await InterestSuggestion.updateOne(
    { _id: row._id },
    {
      $set: {
        status: 'merged',
        interestId: null,
        reviewedBy: String(req.user.id),
        reviewedAt: new Date(),
        console: {
          settledCards: moved.map((c) => ({ cardId: c._id, activity: c.general.activity, activityId: c.general.activityId ?? null, categoryId: c.general.categoryId })),
          createdInterest: false,
          mergedIntoSuggestion: target._id,
          addedRequesters: added,
        },
      },
    }
  );
  audit(req, res, row, { action: 'activity.merged', summary: `Merged request ${row.label} into request ${target.label}${moved.length ? ` · ${moved.length} card(s)` : ''}`, tone: 'neutral', reversible: true, meta: { into: { kind: 'request', id: into, label: target.label }, cardsMoved: moved.length } });
  res.status(200).json({ success: true, message: `Merged into the ${target.label} request.`, data: { ...(await freshRow(row._id)), into: { kind: 'request', id: into, name: target.label, requests: target.requests }, cardsUpdated: moved.length } });
});

/** POST /admin/activities/:id/reject { reason } — not added; people who asked are told why. Their cards keep the name. */
export const rejectActivity = asyncHandler(async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 300) throw new ApiError(400, 'Give a reason (people who asked see it)', { reason: '3 to 300 characters' }, 'VALIDATION_FAILED');
  const row = await loadPending(req.params.id);
  await rejectRow(row, reason, String(req.user.id));
  audit(req, res, row, { action: 'activity.rejected', summary: `Rejected activity ${row.label}`, tone: 'danger', reversible: true, reason });
  res.status(200).json({ success: true, message: `${row.label} rejected. ${row.requestedBy.length === 1 ? 'The person who asked was' : 'People who asked were'} told.`, data: await freshRow(row._id) });
});

/**
 * POST /admin/activities/:id/undo — the request is waiting again (also
 * "Reopen" on the Rejected tab). Cards go back to the name they had. An
 * activity the approval created is removed again — refused (409 IN_USE) once
 * other cards or hotspots use it. Nobody is told.
 */
export const undoActivity = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Request not found', undefined, 'NOT_FOUND');
  const row = await InterestSuggestion.findById(req.params.id);
  if (!row) throw new ApiError(404, 'Request not found', undefined, 'NOT_FOUND');
  if (row.status === 'pending') throw new ApiError(409, 'This request is already waiting', undefined, 'NOT_DECIDED');
  if (await InterestSuggestion.exists({ _id: { $ne: row._id }, key: row.key, categoryId: row.categoryId, status: 'pending' })) {
    throw new ApiError(409, 'Someone asked for this again and it is waiting already', undefined, 'DUPLICATE_OPEN');
  }
  const before = row.status;
  const settled = row.console?.settledCards ?? [];
  let removedInterest = null;

  if (row.console?.mergedIntoSuggestion) {
    const target = await InterestSuggestion.findById(row.console.mergedIntoSuggestion);
    if (target && target.status !== 'pending') throw new ApiError(409, `The ${target.label} request is already ${target.status}; undo that first`, undefined, 'TARGET_DECIDED');
    if (target) {
      const added = new Set(row.console.addedRequesters ?? []);
      target.requestedBy = target.requestedBy.filter((u) => !added.has(u));
      target.requests = Math.max(0, (target.requests || 0) - added.size);
      await target.save();
    }
  } else if ((before === 'approved' || before === 'merged') && row.interestId) {
    if (row.console?.createdInterest) {
      const settledIds = new Set(settled.map((s) => String(s.cardId)));
      const others = await Card.find({ 'general.activityId': String(row.interestId) }).select('_id').lean();
      const usage = await getActivityUsage([String(row.interestId)]);
      const hotspots = usage.ok ? usage.data?.[String(row.interestId)]?.hotspots ?? 0 : null;
      if (others.some((c) => !settledIds.has(String(c._id))) || hotspots === null || hotspots > 0) {
        throw new ApiError(409, 'Other cards or hotspots use this activity now. Edit it in the catalog instead.', { cards: others.length, hotspots }, 'IN_USE');
      }
      removedInterest = await Interest.findByIdAndDelete(row.interestId).lean();
    }
  }
  for (const s of settled) {
    await Card.updateOne(
      { _id: s.cardId },
      { $set: { 'general.activity': s.activity, 'general.activityId': s.activityId ?? null, 'general.activityPending': true, ...(s.categoryId ? { 'general.categoryId': s.categoryId } : {}) } }
    );
  }
  row.status = 'pending';
  row.interestId = null;
  row.note = null;
  row.reviewedBy = null;
  row.reviewedAt = null;
  row.console = null;
  await row.save();
  audit(req, res, row, { action: 'activity.reopened', summary: `${before === 'rejected' ? 'Reopened' : 'Undid'} ${before} ${row.label}${removedInterest ? ' · activity removed' : ''}`, tone: 'neutral', reversible: true, meta: { was: before, cardsBack: settled.length, removedInterest: removedInterest ? String(removedInterest._id) : null } });
  res.status(200).json({ success: true, message: `${row.label} is waiting again.`, data: { ...(await freshRow(row._id)), cardsBack: settled.length } });
});

export const _test = { alike };
