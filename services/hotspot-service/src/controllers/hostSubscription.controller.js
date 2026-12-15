import { HostSubscription } from '../models/hostSubscription.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * The "Notify me for future dates" toggle on the Waitlist screen.
 *
 * Per host: on means "tell me whenever this host publishes a hotspot". The same
 * three calls serve any other screen that later carries the toggle (the host's
 * profile), because the subscription is about the host, not the hotspot the
 * viewer happened to be looking at.
 */

const readHostId = (req) => {
  const hostUserId = String(req.params.hostUserId ?? '').trim();
  if (!hostUserId || hostUserId.length > 64) throw new ApiError(400, 'Invalid host id');
  return hostUserId;
};

export const getHostSubscription = asyncHandler(async (req, res) => {
  const hostUserId = readHostId(req);
  const subscribed = Boolean(await HostSubscription.exists({ userId: req.user.id, hostUserId }));
  res.status(200).json({ success: true, data: { hostUserId, subscribed } });
});

/** Idempotent — switching it on twice is still on. */
export const subscribeToHost = asyncHandler(async (req, res) => {
  const hostUserId = readHostId(req);
  if (hostUserId === req.user.id) throw new ApiError(400, 'You cannot follow your own hotspots');

  await HostSubscription.updateOne(
    { userId: req.user.id, hostUserId },
    { $setOnInsert: { userId: req.user.id, hostUserId, source: req.body?.source ?? 'waitlist' } },
    { upsert: true }
  );

  res.status(200).json({
    success: true,
    message: "You'll be told when this host posts a new hotspot",
    data: { hostUserId, subscribed: true },
  });
});

/** Idempotent — switching off something already off is not an error. */
export const unsubscribeFromHost = asyncHandler(async (req, res) => {
  const hostUserId = readHostId(req);
  await HostSubscription.deleteOne({ userId: req.user.id, hostUserId });
  res.status(200).json({ success: true, data: { hostUserId, subscribed: false } });
});
