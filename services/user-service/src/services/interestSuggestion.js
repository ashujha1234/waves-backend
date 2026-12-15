import mongoose from 'mongoose';

import { Interest, InterestCategory } from '../models/catalog.model.js';
import { MAX_OPEN_SUGGESTIONS_PER_USER, InterestSuggestion, suggestionKey } from '../models/interestSuggestion.model.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/** "pickle ball" → "Pickle Ball", as the app's "Add" does. */
const titleCase = (name) =>
  String(name)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');

/** An active catalog activity with the same folded name in that category, if any. */
export const findSameInterest = async (categoryId, key) => {
  const interests = await Interest.find({ category: categoryId, isActive: true }).select('label slug category').lean();
  return interests.find((item) => suggestionKey(item.label) === key || suggestionKey(item.slug) === key) ?? null;
};

/**
 * Files "Add <name>" for `userId` (BE-12).
 *
 * - Already in the catalog (any spelling) → `{ status: 'exists', interest }`;
 *   nothing filed.
 * - Someone already suggested it → joins that row (`requests` + 1, once a person).
 * - Otherwise a new pending row.
 *
 * At most 20 open suggestions a person (429 SUGGESTION_LIMIT).
 */
export const fileSuggestion = async ({ userId, name, categoryId }) => {
  if (!mongoose.isValidObjectId(categoryId)) throw new ApiError(400, 'Pick a category', { categoryId: 'Pick a category' });
  const category = await InterestCategory.findOne({ _id: categoryId, isActive: true }).select('label slug').lean();
  if (!category) throw new ApiError(404, 'That category is not available', { categoryId: 'Not found' });

  const label = titleCase(name);
  const key = suggestionKey(label);
  if (key.length < 2) throw new ApiError(400, 'Name the activity', { name: 'Name the activity' });

  const same = await findSameInterest(categoryId, key);
  if (same) return { status: 'exists', interest: { id: String(same._id), label: same.label, slug: same.slug } };

  const existing = await InterestSuggestion.findOne({ key, categoryId, status: 'pending' });
  if (existing?.requestedBy.includes(userId)) return { status: 'pending', suggestion: existing, joined: false };

  const open = await InterestSuggestion.countDocuments({ requestedBy: userId, status: 'pending' });
  if (open >= MAX_OPEN_SUGGESTIONS_PER_USER) {
    throw new ApiError(429, 'You have a lot of activities waiting for review already', { limit: MAX_OPEN_SUGGESTIONS_PER_USER }, 'SUGGESTION_LIMIT');
  }

  const join = (row) =>
    InterestSuggestion.findOneAndUpdate(
      { _id: row._id, requestedBy: { $ne: userId } },
      { $addToSet: { requestedBy: userId }, $inc: { requests: 1 } },
      { new: true }
    );

  if (existing) return { status: 'pending', suggestion: (await join(existing)) ?? existing, joined: true };
  try {
    const suggestion = await InterestSuggestion.create({ label, key, categoryId, requestedBy: [userId], requests: 1 });
    return { status: 'pending', suggestion, joined: false, created: true };
  } catch (error) {
    // Two people suggested it at the same moment: join the other row.
    if (error?.code !== 11000) throw error;
    const other = await InterestSuggestion.findOne({ key, categoryId, status: 'pending' });
    return { status: 'pending', suggestion: (await join(other)) ?? other, joined: true };
  }
};

/**
 * A General card saved with an activity the owner typed (`activityPending`)
 * files it for review — the app's "Add <name>" makes no other call. If the
 * catalog has it after all, the card is pointed at it at once. Never fails the
 * card save.
 */
export const suggestFromCard = async (card) => {
  try {
    const general = card.general;
    if (card.kind !== 'general' || !general?.activityPending || !general.activity || !general.categoryId) return;
    const result = await fileSuggestion({ userId: card.userId, name: general.activity, categoryId: general.categoryId });
    if (result.status === 'exists') {
      card.general.activityId = result.interest.id;
      card.general.activity = result.interest.label;
      card.general.activityPending = false;
      await card.save();
    }
  } catch (error) {
    logger.warn('activity suggestion not filed', String(card?._id), error?.message);
  }
};
