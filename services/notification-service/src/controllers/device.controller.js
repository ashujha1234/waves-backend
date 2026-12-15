import { Device } from '../models/device.model.js';
import { pushConfigured, pushToUsers } from '../services/push.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';

const deviceView = (d) => ({
  token: d.token,
  platform: d.platform,
  provider: d.provider,
  appVersion: d.appVersion ?? null,
  lastSeenAt: d.lastSeenAt,
  createdAt: d.createdAt,
});

/**
 * PUT /notifications/devices — register this phone (after login, and whenever
 * Firebase / PushKit hands the app a new token). Same token again = refreshed;
 * a token another account had moves to this one.
 */
export const putDevice = asyncHandler(async (req, res) => {
  const { token, platform, provider, appVersion } = req.body;
  const device = await Device.findOneAndUpdate(
    { token },
    { $set: { userId: String(req.user.id), platform, provider, appVersion: appVersion ?? null, lastSeenAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  res.status(200).json({ success: true, data: deviceView(device) });
});

/** GET /notifications/devices — your registered phones, and whether this server can push at all. */
export const listDevices = asyncHandler(async (req, res) => {
  const devices = await Device.find({ userId: String(req.user.id) }).sort({ lastSeenAt: -1 }).lean();
  res.status(200).json({ success: true, data: { devices: devices.map(deviceView), configured: pushConfigured() } });
});

/** DELETE /notifications/devices/{token} — on logout, so this phone stops getting your pushes. */
export const deleteDevice = asyncHandler(async (req, res) => {
  const result = await Device.deleteOne({ token: req.params.token, userId: String(req.user.id) });
  if (!result.deletedCount) throw new ApiError(404, 'Device not found', undefined, 'DEVICE_NOT_FOUND');
  res.status(200).json({ success: true, data: { removed: true } });
});

/**
 * POST /internal/push — another service pushes to people's phones. Answers 202
 * at once with how many phones there are, and sends after: a caller's ring
 * must not wait on Google or Apple.
 */
export const internalPush = asyncHandler(async (req, res) => {
  const { userIds, data, kind, ttlSeconds, collapseKey } = req.body;
  const devices = await Device.countDocuments({ userId: { $in: userIds } });
  res.status(202).json({ success: true, data: { devices, configured: pushConfigured() } });
  if (!devices) return;
  pushToUsers({ userIds, data, kind, ttlSeconds, collapseKey })
    .then((r) => {
      if (r.failed || r.skipped) logger.info(`push ${data.type ?? kind}: ${JSON.stringify(r)}`);
    })
    .catch((error) => logger.warn('Push fan-out failed:', error.message));
});
