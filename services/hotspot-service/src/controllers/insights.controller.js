import { Payment } from '../models/payment.model.js';
import { Review } from '../models/review.model.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { loadOwnHotspot } from '../utils/hostGuard.js';
import { hotspotStats } from '../utils/hotspotStats.js';
import { payoutBlock } from '../utils/reportHold.js';

/**
 * Turns the funnel counters into the bars the screen draws.
 *
 * Each bar is a percentage of the **widest** stage (normally the top) rather than of the step
 * above it, which is what makes them shrink monotonically down the screen the way
 * the design shows. A step-over-step percentage would be more useful analytically
 * and would look wrong here — "84% opened details" next to a bar a fifth the
 * width of the one above it.
 *
 * A funnel where nobody has seen it yet reports zeros rather than dividing by
 * zero, which is what a brand-new hotspot legitimately looks like.
 */
const toFunnel = (hotspot) => {
  const stages = [
    { key: 'saw', label: 'Saw the hotspot', value: hotspot.funnel?.saw ?? 0 },
    { key: 'openedDetails', label: 'Opened details', value: hotspot.funnel?.openedDetails ?? 0 },
    { key: 'requested', label: 'Requested to join', value: hotspot.funnel?.requested ?? 0 },
    { key: 'joined', label: 'Joined', value: hotspot.funnel?.joined ?? 0 },
    { key: 'attended', label: 'Actually attended', value: hotspot.funnel?.attended ?? 0 },
  ];

  /**
   * The widest stage, not stage 0. Normally they are the same — everyone who
   * joined saw it first — but `saw` and `openedDetails` are only counted when a
   * client records a view, and a hotspot whose views were never recorded had
   * `saw: 0`, so every bar came back 0% even with "Requested 2 · Joined 1".
   */
  const top = Math.max(0, ...stages.map((stage) => stage.value));
  return stages.map((stage) => ({
    ...stage,
    percentOfTop: top > 0 ? Math.round((stage.value / top) * 100) : 0,
  }));
};

/**
 * "Where people found it" — the source counters as percentages.
 *
 * Percentages are computed over the sources' own total, not over `funnel.saw`.
 * They differ: a view recorded before this tracking existed has no source, and a
 * breakdown that quietly summed to 84% would read as a bug in the chart rather
 * than as missing data. Sorted highest first, because the design lists them that
 * way and the order is the point of the chart.
 */
const toSources = (hotspot) => {
  const raw = hotspot.sources ?? {};
  const entries = [
    { key: 'map', label: 'Hotspot map', value: raw.map ?? 0 },
    { key: 'feed', label: 'Feed', value: raw.feed ?? 0 },
    { key: 'link', label: 'Shared link', value: raw.link ?? 0 },
    { key: 'invite', label: 'Direct invite', value: raw.invite ?? 0 },
    { key: 'direct', label: 'Opened directly', value: raw.direct ?? 0 },
  ];

  const total = entries.reduce((sum, entry) => sum + entry.value, 0);

  return entries
    .map((entry) => ({
      ...entry,
      percent: total > 0 ? Math.round((entry.value / total) * 100) : 0,
    }))
    .sort((a, b) => b.value - a.value);
};

/**
 * The Insights screen, in one call.
 *
 * Host-only. Views, conversion and takings are the host's own numbers, and there
 * is no version of this screen a participant should see.
 *
 * Everything except the review excerpt comes off the hotspot document, which is
 * the whole reason the funnel and source counters live there rather than being
 * aggregated from an events collection on read. A host refreshes this screen
 * repeatedly while an event fills up; it should cost one document read.
 */
export const getInsights = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  // Attended / going / revenue come from the helper the Recap and Hidden
  // hotspots screens share, so the three can never print different figures.
  const [stats, latestReviews] = await Promise.all([
    hotspotStats(hotspot),
    // Two, not the whole list. The screen shows one excerpt with "Read all"
    // behind it; shipping fifty reviews to render one quote is the kind of thing
    // that makes a summary screen slow.
    Review.find({ hotspot: hotspot._id }).sort({ createdAt: -1 }).limit(2),
  ]);

  res.status(200).json({
    success: true,
    data: {
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        startsAt: hotspot.startsAt,
        phase: hotspot.phase(),
      },
      headline: {
        views: stats.views,
        joined: stats.joined,
        attended: stats.attended,
        going: stats.going,
        maxSpots: hotspot.maxSpots,
      },
      revenue: stats.revenue,
      funnel: toFunnel(hotspot),
      sources: toSources(hotspot),
      rating: {
        ...(hotspot.rating?.toObject?.() ?? hotspot.rating ?? { average: 0, count: 0 }),
        latest: latestReviews.map((review) => ({
          rating: review.rating,
          comment: review.comment,
          displayName: review.displayName,
          createdAt: review.createdAt,
        })),
      },
      // "Run this hotspot again" is only offered once there is nothing left to
      // wait for. Decided here rather than by the client so the button and the
      // duplicate endpoint's own rules cannot disagree.
      canRunAgain: ['past', 'cancelled'].includes(hotspot.phase()),
    },
  });
});

/**
 * Marking the payout settled — "₹3,600 collected · payout settled" on a finished
 * card.
 *
 * Host-driven because there is no payment rail behind it. When one arrives this
 * becomes something the rail calls; until then a host settling up out of band
 * needs a way to record that they have, and the alternative is a card that reads
 * "pending" forever.
 *
 * Guarded so the record cannot run ahead of the money: not before the hotspot has
 * ended (a guest may still leave and be refunded), and not while any refund on it
 * is still open — asked for and not yet processed, including a failed one waiting
 * for a retry. Settling twice answers with the first settlement and writes
 * nothing, so a double tap or a client retry cannot move the date.
 */
export const settlePayout = asyncHandler(async (req, res) => {
  const hotspot = await loadOwnHotspot(req.params.id, req.user.id);

  if (hotspot.pricing.mode !== 'paid') {
    return res
      .status(409)
      .json({ success: false, code: 'HOTSPOT_IS_FREE', message: 'This hotspot is free' });
  }

  const settledJson = () => ({
    payoutStatus: hotspot.revenue.payoutStatus,
    payoutSettledAt: hotspot.revenue.payoutSettledAt,
    collected: hotspot.revenue.collected,
  });

  if (hotspot.revenue.payoutStatus === 'settled') {
    return res.status(200).json({ success: true, message: 'Already settled', data: settledJson() });
  }

  if (hotspot.phase() !== 'past') {
    return res.status(409).json({
      success: false,
      code: 'HOTSPOT_NOT_ENDED',
      message: 'The payout can be settled once the hotspot has ended',
    });
  }

  const openRefunds = await Payment.countDocuments({
    hotspot: hotspot._id,
    'refund.requestedAt': { $ne: null },
    'refund.status': { $ne: 'processed' },
  });
  if (openRefunds > 0) {
    return res.status(409).json({
      success: false,
      code: 'REFUNDS_PENDING',
      message: `${openRefunds} refund${openRefunds === 1 ? ' is' : 's are'} still open — settle once they are processed`,
      details: { openRefunds },
    });
  }

  // A report on this hotspot holds the payout until it is closed (5 Dec 2026).
  // AD-7: or while the Chum team has paused this host's payouts.
  const block = await payoutBlock(hotspot);
  if (block) {
    return res.status(409).json({
      success: false,
      code: block === 'paused' ? 'PAYOUT_PAUSED' : 'PAYOUT_ON_HOLD_REPORT',
      message: block === 'paused' ? 'Payouts to you are paused by the Chum team. Contact support.' : 'This payout is on hold while the Chum team reviews a report on this hotspot',
    });
  }

  hotspot.revenue.payoutStatus = 'settled';
  hotspot.revenue.payoutSettledAt = new Date();
  await hotspot.save();

  res.status(200).json({
    success: true,
    data: {
      payoutStatus: hotspot.revenue.payoutStatus,
      payoutSettledAt: hotspot.revenue.payoutSettledAt,
      collected: hotspot.revenue.collected,
    },
  });
});
