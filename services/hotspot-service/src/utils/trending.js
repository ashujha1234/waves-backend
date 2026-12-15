import { env } from '../config/env.js';

/**
 * Trending for hotspots, which is **not** the same problem as trending for posts.
 *
 * A post is timeless: it was written once and its age only ever grows, so the
 * feed's score bakes the creation time in as a constant and lets engagement lift
 * it. That is exactly wrong here. A hotspot is an *appointment*. One that starts
 * on Saturday and is filling fast should beat one that started filling a week ago
 * and happens on Friday, and once an event is over it should vanish rather than
 * ride its engagement forever.
 *
 * So the score is engagement measured against **how soon it starts**:
 *
 *   score = log10(max(engagement, 1)) * urgency
 *   engagement = joins × 3 + saves × 1
 *   urgency    = 1 + URGENCY_WEIGHT / (hoursUntilStart + URGENCY_FLOOR)
 *
 * Joins are worth more than saves because joining is a commitment and saving is a
 * maybe. log10 keeps one popular hotspot from owning the list — the first ten
 * joins move it as much as the next ninety.
 *
 * Urgency is what makes this time-aware: as the start approaches the multiplier
 * grows, so "filling fast and happening soon" wins over "filling fast eventually".
 * The floor stops a hotspot starting in five minutes from scoring infinitely.
 *
 * Unlike the feed, this score **does go stale** — `hoursUntilStart` changes as the
 * clock moves. That is fine because every read also filters to upcoming hotspots,
 * and the score is recomputed on every join and save. A hotspot nobody touches
 * drifts slightly out of date and then leaves the window entirely when it starts,
 * which is the correct end state.
 */
const WEIGHTS = { joins: 3, saves: 1 };
const URGENCY_WEIGHT = 48;
const URGENCY_FLOOR = 6; // hours

export const engagementOf = ({ joinedCount = 0, savedCount = 0 } = {}) =>
  joinedCount * WEIGHTS.joins + savedCount * WEIGHTS.saves;

export const urgencyOf = (startsAt) => {
  const hoursUntil = (new Date(startsAt).getTime() - Date.now()) / 3_600_000;
  // An event already under way gets no urgency bonus; it is on its way out.
  if (hoursUntil <= 0) return 1;
  return 1 + URGENCY_WEIGHT / (hoursUntil + URGENCY_FLOOR);
};

export const scoreFor = (counts, startsAt) =>
  Math.log10(Math.max(engagementOf(counts), 1)) * urgencyOf(startsAt);

/**
 * The same formula as an aggregation expression, so a counter change and the
 * rescore happen in **one atomic write**. Two writes would leave a window where
 * the score disagrees with the counts, and a score computed in JS from a document
 * read a moment ago can be stale by the time it lands.
 */
const SCORE_EXPRESSION = {
  $multiply: [
    {
      $log10: {
        $max: [
          {
            $add: [
              { $multiply: [{ $ifNull: ['$joinedCount', 0] }, WEIGHTS.joins] },
              { $multiply: [{ $ifNull: ['$savedCount', 0] }, WEIGHTS.saves] },
            ],
          },
          1,
        ],
      },
    },
    {
      $let: {
        vars: {
          hoursUntil: {
            $divide: [{ $subtract: ['$startsAt', '$$NOW'] }, 3_600_000],
          },
        },
        in: {
          $cond: [
            { $lte: ['$$hoursUntil', 0] },
            1,
            { $add: [1, { $divide: [URGENCY_WEIGHT, { $add: ['$$hoursUntil', URGENCY_FLOOR] }] }] },
          ],
        },
      },
    },
  ],
};

/**
 * Pipeline stages that move one counter and re-score in the same write.
 *
 * Counters are clamped at zero: an unsave arriving twice must not push a count
 * negative and drag the hotspot below everything else.
 */
export const bumpAndRescore = (field, delta) => [
  {
    $set: {
      [field]: { $max: [{ $add: [{ $ifNull: [`$${field}`, 0] }, delta] }, 0] },
    },
  },
  { $set: { 'trending.score': SCORE_EXPRESSION } },
];

/** Recomputes the score without touching a counter — used after an edit. */
export const rescoreOnly = () => [{ $set: { 'trending.score': SCORE_EXPRESSION } }];

export const TRENDING_WINDOW_DAYS = env.hotspot.trendingWindowDays;
