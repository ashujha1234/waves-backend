import { onHostAnnouncement, onHotspotChanged, openHotspotChat } from '../services/hotspotChat.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/** POST /internal/hotspot-chat/sync — from hotspot-service. */
export const postHotspotSync = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await onHotspotChanged(req.body) });
});

/** POST /internal/hotspot-chat/announcements — from hotspot-service. */
export const postHotspotAnnouncement = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await onHostAnnouncement(req.body) });
});

/** GET /chat/hotspots/{hotspotId} — open a hotspot's group (host and seated people). */
export const getHotspotChat = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await openHotspotChat({ hotspotId: req.params.hotspotId, viewerId: req.user.id, token: req.accessToken }) });
});
