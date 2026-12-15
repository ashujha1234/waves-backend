import { env } from '../config/env.js';

/**
 * Explore ranks by trending, not recency, so a post needs a score that can be
 * indexed and paginated.
 *
 * The shape is the Reddit/HN one:
 *
 *   score = log10(max(engagement, 1)) + createdAtSeconds / GRAVITY
 *
 * Two properties matter, and both come from that second term being fixed at
 * creation:
 *
 *   1. **The score never goes stale.** Age is baked in as a constant rather than
 *      computed from "now", so a stored score stays correct without a cron job
 *      re-scoring the whole collection. Newer posts simply start higher.
 *   2. **It can be indexed and cursor-paginated.** A decay computed at read time
 *      would have to be sorted in memory or via an aggregation that no index can
 *      serve, and a cursor over it would drift under the reader's feet.
 *
 * log10 on engagement is what keeps one runaway post from owning the grid
 * forever: the first ten likes move it as much as the next ninety.
 *
 * The weights say what "trending" means here — a comment is worth more than a
 * like because writing one costs more, and a view is worth least because
 * scrolling past is nearly free. Views still count, or a silent video that
 * everyone watches would never surface.
 */
const WEIGHTS = { likes: 3, comments: 4, saves: 2, views: 0.25 };
const GRAVITY = 45_000; // seconds; ~12.5h to earn one order of magnitude of engagement

export const engagementOf = (counts = {}) =>
  (counts.likes ?? 0) * WEIGHTS.likes +
  (counts.comments ?? 0) * WEIGHTS.comments +
  (counts.saves ?? 0) * WEIGHTS.saves +
  (counts.views ?? 0) * WEIGHTS.views;

export const scoreFor = (counts, createdAt) =>
  Math.log10(Math.max(engagementOf(counts), 1)) +
  new Date(createdAt).getTime() / 1000 / GRAVITY;

/**
 * The same formula as an aggregation expression, for use in a pipeline update.
 *
 * Bumping a counter and re-scoring have to happen together — a score computed
 * from counts read a moment earlier can be wrong by the time it is written. A
 * pipeline update does both in one atomic operation, so there is no window and
 * no second round trip.
 */
const SCORE_EXPRESSION = {
  $add: [
    {
      $log10: {
        $max: [
          {
            $add: [
              { $multiply: ['$counts.likes', WEIGHTS.likes] },
              { $multiply: ['$counts.comments', WEIGHTS.comments] },
              { $multiply: ['$counts.saves', WEIGHTS.saves] },
              { $multiply: ['$counts.views', WEIGHTS.views] },
            ],
          },
          1,
        ],
      },
    },
    { $divide: [{ $divide: [{ $toLong: '$createdAt' }, 1000] }, GRAVITY] },
  ],
};

/**
 * Pipeline stages that add `delta` to one counter and re-score in the same
 * write. Counters are clamped at zero: an unlike arriving twice must not push a
 * count negative and drag the score below every other post.
 */
export const bumpAndRescore = (field, delta) => [
  {
    $set: {
      [`counts.${field}`]: {
        $max: [{ $add: [{ $ifNull: [`$counts.${field}`, 0] }, delta] }, 0],
      },
    },
  },
  { $set: { 'trending.score': SCORE_EXPRESSION } },
];

export const TRENDING_WEIGHTS = WEIGHTS;
export const TRENDING_GRAVITY = GRAVITY;
export const TRENDING_WINDOW_DAYS = env.post.trendingWindowDays;
