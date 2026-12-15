import mongoose from 'mongoose';

import { Hotspot } from '../models/hotspot.model.js';
import { JoinRequest } from '../models/joinRequest.model.js';
import { Participant } from '../models/participant.model.js';
import { accountSummary, handleAccountDeleted } from '../utils/accountSummary.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Service-to-service endpoints for Delete Account (user-service is the caller).
 * The logic and the exact money definitions live in utils/accountSummary.js.
 */
export const getAccountSummary = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await accountSummary(req.params.userId) });
});

export const accountDeleted = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await handleAccountDeleted(req.params.userId) });
});

// Enough for "the one I'm writing about" — a complaint is almost always about
// something recent.
const SUPPORT_HOTSPOT_LIMIT = 20;

/**
 * The "Related hotspot (optional)" dropdown on Email us — every hotspot the user
 * joined, asked to join or hosts, as `{ id, title, startsAt }` only. Replaces the
 * app reading /hotspots/me/joined and /hotspots/me/hosting, whose cards carry far
 * more than a dropdown row needs. Cancelled and past ones stay in: a refund
 * complaint is usually about exactly those. Drafts and host-deleted rows are out.
 * Newest start first.
 */
export const getSupportHotspots = asyncHandler(async (req, res) => {
  const { userId } = req.params;

  const [seatIds, requestIds] = await Promise.all([
    Participant.find({ userId, role: 'member' }).distinct('hotspot'),
    JoinRequest.find({ userId }).distinct('hotspot'),
  ]);

  const hotspots = await Hotspot.find({
    $or: [{ _id: { $in: [...seatIds, ...requestIds] } }, { hostUserId: userId }],
    status: { $ne: 'draft' },
    archivedAt: null,
  })
    .sort({ startsAt: -1 })
    .limit(SUPPORT_HOTSPOT_LIMIT)
    .select('name startsAt')
    .lean();

  res.status(200).json({
    success: true,
    data: hotspots.map((h) => ({ id: String(h._id), title: h.name, startsAt: h.startsAt ?? null })),
  });
});

/**
 * GET /internal/hotspots/:hotspotId/chat — what chat-service needs to keep a
 * hotspot's group chat right (chat slice 8): the hotspot's header facts and
 * who is in it. Members are the people with a `going` seat (chat decision
 * #18); the host is named separately. Read on every change chat hears of.
 */
export const getHotspotChat = asyncHandler(async (req, res) => {
  const { hotspotId } = req.params;
  if (!mongoose.isValidObjectId(hotspotId)) throw new ApiError(404, 'Hotspot not found');
  const hotspot = await Hotspot.findById(hotspotId).lean();
  if (!hotspot || hotspot.status === 'draft') throw new ApiError(404, 'Hotspot not found');

  const memberIds = await Participant.find({ hotspot: hotspot._id, status: 'going', role: { $ne: 'host' } }).distinct('userId');

  res.status(200).json({
    success: true,
    data: {
      hotspot: {
        id: String(hotspot._id),
        name: hotspot.name,
        hostUserId: String(hotspot.hostUserId),
        status: hotspot.status,
        startsAt: hotspot.startsAt ?? null,
        endsAt: hotspot.endsAt ?? null,
        place: hotspot.location?.name ?? null,
        city: hotspot.location?.city ?? null,
        coverUrl: buildPublicUrl(hotspot.coverKey),
        category: hotspot.category ?? null,
        cancellation: hotspot.status === 'cancelled'
          ? { cancelledAt: hotspot.cancellation?.cancelledAt ?? null, message: hotspot.cancellation?.message ?? null }
          : null,
        // Host soft-deleted it: chat goes read-only like a cancel.
        archived: Boolean(hotspot.archivedAt),
      },
      memberIds: memberIds.map(String),
    },
  });
});

/**
 * The public card behind a shared `/h/<handle>` link — the gateway's web page
 * reads it for a browser that has no token (slice 10).
 *
 * `handle` is the id (what the share sheet hands out) or the slug (older links).
 * Only a public, published, not-deleted hotspot answers; a draft, a cancelled
 * or finished one, a connections-only or private one all answer the same 404,
 * so the page never confirms that a hidden hotspot exists. No host id, no
 * attendees, no address note — just what a link preview needs.
 */
export const getHotspotPreview = asyncHandler(async (req, res) => {
  const handle = String(req.params.handle ?? '').trim().toLowerCase();
  // 24 hex, not isValidObjectId: that also accepts any 12-character string, which a slug can be.
  const query = /^[0-9a-f]{24}$/.test(handle) ? { _id: handle } : { slug: handle };
  const hotspot = handle ? await Hotspot.findOne(query).lean() : null;
  if (!hotspot || hotspot.status !== 'published' || hotspot.visibility !== 'public' || hotspot.archivedAt) {
    throw new ApiError(404, 'Hotspot not found');
  }

  res.status(200).json({
    success: true,
    data: {
      id: String(hotspot._id),
      name: hotspot.name,
      heading: hotspot.heading ?? null,
      startsAt: hotspot.startsAt ?? null,
      endsAt: hotspot.endsAt ?? null,
      place: hotspot.location?.name ?? null,
      city: hotspot.location?.city ?? null,
      coverUrl: buildPublicUrl(hotspot.coverKey),
      category: hotspot.category?.label ?? null,
    },
  });
});
