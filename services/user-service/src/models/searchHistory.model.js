import mongoose from 'mongoose';

/**
 * The "RECENT" list on the Search screen — one row per distinct thing a person
 * searched for.
 *
 * Kept on the server rather than on the device so it follows the account to a
 * new phone. Unique on (userId, normalized), so searching "Football match" twice
 * moves one row to the top instead of listing it twice. Only the newest
 * `RECENT_SEARCH_KEEP` survive per person, and nothing outlives
 * `RECENT_SEARCH_TTL_DAYS` — a history that only grows is a liability, not a
 * feature.
 */
export const RECENT_SEARCH_KEEP = 20;
export const RECENT_SEARCH_TTL_DAYS = 90;

const searchHistorySchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    // As typed, for display.
    query: { type: String, required: true, trim: true, maxlength: 120 },
    // Lower-cased, whitespace collapsed — what "the same search" means.
    normalized: { type: String, required: true },
    searchedAt: { type: Date, required: true, default: () => new Date() },
  },
  {
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        delete ret.userId;
        delete ret.normalized;
        return ret;
      },
    },
  }
);

searchHistorySchema.index({ userId: 1, normalized: 1 }, { unique: true });
searchHistorySchema.index({ userId: 1, searchedAt: -1 });
searchHistorySchema.index({ searchedAt: 1 }, { expireAfterSeconds: RECENT_SEARCH_TTL_DAYS * 24 * 60 * 60 });

export const normalizeQuery = (query) => query.trim().toLowerCase().replace(/\s+/g, ' ');

export const SearchHistory = mongoose.model('SearchHistory', searchHistorySchema);
