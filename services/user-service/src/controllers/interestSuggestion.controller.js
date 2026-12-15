import mongoose from 'mongoose';

import { Card } from '../models/card.model.js';
import { Interest, InterestCategory } from '../models/catalog.model.js';
import { InterestSuggestion, suggestionKey } from '../models/interestSuggestion.model.js';
import { findSameInterest, fileSuggestion } from '../services/interestSuggestion.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';
import { slugify } from '../utils/storage.js';

/**
 * Activity suggestions (BE-12): "Can't find yours?" → "Add Pickleball".
 * Filed by POST /catalog/interest-suggestions, or on its own when a General
 * card is saved with `general.activityPending` (services/interestSuggestion.js).
 */

const mineJson = (row) => ({
  id: String(row._id),
  label: row.label,
  categoryId: String(row.categoryId),
  status: row.status,
  interestId: row.interestId ? String(row.interestId) : null,
  note: row.status === 'rejected' ? row.note : null,
  createdAt: row.createdAt,
});

/** POST /catalog/interest-suggestions { name, categoryId } */
export const suggestInterest = asyncHandler(async (req, res) => {
  const result = await fileSuggestion({ userId: req.user.id, name: req.body.name, categoryId: req.body.categoryId });
  if (result.status === 'exists') {
    return res.status(200).json({ success: true, data: { status: 'exists', interest: result.interest } });
  }
  res.status(result.created ? 201 : 200).json({ success: true, data: mineJson(result.suggestion) });
});

/** GET /catalog/interest-suggestions/mine — what I suggested and what happened to it. */
export const listMySuggestions = asyncHandler(async (req, res) => {
  const rows = await InterestSuggestion.find({ requestedBy: req.user.id }).sort({ createdAt: -1 }).limit(50);
  res.status(200).json({ success: true, data: rows.map(mineJson) });
});

// --- Reviewer -------------------------------------------------------------------

/** GET /admin/interest-suggestions?status=pending|approved|merged|rejected|all — most asked first. */
export const adminListSuggestions = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const status = req.query.status || 'pending';
  const filter = status === 'all' ? {} : { status };
  const [rows, total] = await Promise.all([
    InterestSuggestion.find(filter).sort({ requests: -1, createdAt: 1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    InterestSuggestion.countDocuments(filter),
  ]);
  const categories = await InterestCategory.find({ _id: { $in: rows.map((row) => row.categoryId) } }).select('label slug').lean();
  const byId = new Map(categories.map((cat) => [String(cat._id), cat]));
  // A near match already in the catalog, to make "merge" one tap.
  const data = await Promise.all(
    rows.map(async (row) => {
      const same = row.status === 'pending' ? await findSameInterest(row.categoryId, row.key) : null;
      const cat = byId.get(String(row.categoryId));
      return {
        ...row.toJSON(),
        requestedBy: undefined,
        category: cat ? { id: String(cat._id), label: cat.label, slug: cat.slug } : null,
        sameAs: same ? { id: String(same._id), label: same.label } : null,
      };
    })
  );
  res.status(200).json({ success: true, data, meta: pageMeta(q, total) });
});

export const loadPending = async (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Suggestion not found');
  const row = await InterestSuggestion.findById(id);
  if (!row) throw new ApiError(404, 'Suggestion not found');
  if (row.status !== 'pending') throw new ApiError(409, `This suggestion is already ${row.status}`, { status: row.status }, 'NOT_PENDING');
  return row;
};

/** Every General card waiting on this name in this category now points at the catalog activity. */
const settleCards = async (row, interest) => {
  const cards = await Card.find({
    kind: 'general',
    'general.activityPending': true,
    'general.categoryId': String(row.categoryId),
  }).select('general');
  const matched = cards.filter((card) => suggestionKey(card.general?.activity) === row.key);
  // AD-13: remember what each card said, so the console can undo the decision.
  row.console = {
    ...(row.console?.toObject?.() ?? row.console ?? {}),
    settledCards: matched.map((card) => ({ cardId: card._id, activity: card.general?.activity ?? null, activityId: card.general?.activityId ?? null })),
  };
  if (!matched.length) return 0;
  const result = await Card.updateMany(
    { _id: { $in: matched.map((card) => card._id) } },
    { $set: { 'general.activityId': String(interest._id), 'general.activity': interest.label, 'general.activityPending': false } }
  );
  return result.modifiedCount;
};

const tellRequesters = (row, type, preview) => {
  for (const userId of row.requestedBy) {
    notify({ userId, type, subject: { kind: 'card', id: String(row._id), preview: preview.slice(0, 160) }, deepLink: '/cards' });
  }
};

/**
 * POST /admin/interest-suggestions/:id/approve
 *   { label?, slug?, sortOrder? } — add it to the catalog (label defaults to the suggestion's)
 *   { interestId }                — it is an activity we already have: merge into it
 */
export const adminApproveSuggestion = asyncHandler(async (req, res) => {
  const row = await loadPending(req.params.id);
  const { interest, cardsUpdated } = await approveRow(row, req.body, req.user.id);
  res.status(200).json({
    success: true,
    data: { ...row.toJSON(), requestedBy: undefined, interest: { id: String(interest._id), label: interest.label, slug: interest.slug }, cardsUpdated },
  });
});

/** Approve (new activity) or merge into a catalog one (`body.interestId`). Shared with the console (AD-13). */
export const approveRow = async (row, body, adminId) => {
  let interest;
  const req = { body };
  if (req.body.interestId) {
    interest = await Interest.findOne({ _id: req.body.interestId, isActive: true });
    if (!interest) throw new ApiError(404, 'That activity is not in the catalog', { interestId: 'Not found' });
    row.status = 'merged';
  } else {
    const label = req.body.label || row.label;
    const category = await InterestCategory.findById(row.categoryId).select('slug');
    let slug = req.body.slug || slugify(label, '');
    if (!slug) throw new ApiError(400, 'Give the activity a name', { label: 'Required' });
    if (!req.body.slug && (await Interest.exists({ slug }))) slug = `${slug}-${category?.slug ?? 'x'}`.slice(0, 60);
    if (await Interest.exists({ slug })) throw new ApiError(409, 'That slug is taken', { slug: 'Taken' }, 'SLUG_TAKEN');
    interest = await Interest.create({ label, slug, category: row.categoryId, sortOrder: req.body.sortOrder ?? 999 });
    row.status = 'approved';
  }
  row.interestId = interest._id;
  row.reviewedBy = adminId;
  row.reviewedAt = new Date();
  const cardsUpdated = await settleCards(row, interest);
  row.console = { ...(row.console?.toObject?.() ?? row.console ?? {}), createdInterest: row.status === 'approved' };
  await row.save();

  tellRequesters(row, 'card_activity_approved', `${interest.label} is now an activity on Chum. Others can find it too.`);
  return { row, interest, cardsUpdated };
};

/** POST /admin/interest-suggestions/:id/reject { note } — not added. Cards that show it keep it. */
export const adminRejectSuggestion = asyncHandler(async (req, res) => {
  const row = await loadPending(req.params.id);
  await rejectRow(row, req.body.note, req.user.id);
  res.status(200).json({ success: true, data: { ...row.toJSON(), requestedBy: undefined } });
});

/** Not added; requesters told with the note. Shared with the console (AD-13). */
export const rejectRow = async (row, note, adminId) => {
  row.status = 'rejected';
  row.note = note;
  row.reviewedBy = adminId;
  row.reviewedAt = new Date();
  row.console = null;
  await row.save();
  tellRequesters(row, 'card_activity_rejected', `${row.label} wasn't added to the activity list: ${note}`);
  return row;
};
