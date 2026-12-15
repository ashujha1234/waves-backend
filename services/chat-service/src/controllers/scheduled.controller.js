import { listBroadcasts, sendBroadcast } from '../services/broadcasts.js';
import { cancelScheduled, createScheduled, listScheduled, stopRepeating, updateScheduled } from '../services/scheduled.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { readTopSlice } from '../utils/pagination.js';

const ctx = (req) => ({
  conversationId: req.params.conversationId,
  scheduledId: req.params.scheduledId,
  viewerId: req.user.id,
  token: req.accessToken,
});
const ok = (res, data) => res.status(200).json({ success: true, data });

/** POST /conversations/{id}/scheduled — 201 new, 200 when clientScheduleId was already used. */
export const postScheduled = asyncHandler(async (req, res) => {
  const { view, created } = await createScheduled({ ...ctx(req), body: req.body });
  res.status(created ? 201 : 200).json({ success: true, data: { ...view, created } });
});

/** GET /conversations/{id}/scheduled */
export const getScheduled = asyncHandler(async (req, res) => ok(res, await listScheduled(ctx(req))));

/** PATCH /conversations/{id}/scheduled/{scheduledId} */
export const patchScheduled = asyncHandler(async (req, res) => ok(res, await updateScheduled({ ...ctx(req), body: req.body })));

/** POST /conversations/{id}/scheduled/{scheduledId}/stop-repeating */
export const postStopRepeating = asyncHandler(async (req, res) => ok(res, await stopRepeating(ctx(req))));

/** DELETE /conversations/{id}/scheduled/{scheduledId} */
export const deleteScheduled = asyncHandler(async (req, res) => ok(res, await cancelScheduled(ctx(req))));

/** POST /broadcasts — 201 sent, 200 when clientBroadcastId was already used. */
export const postBroadcast = asyncHandler(async (req, res) => {
  const { view, created } = await sendBroadcast({ viewerId: req.user.id, token: req.accessToken, body: req.body });
  res.status(created ? 201 : 200).json({ success: true, data: { ...view, created } });
});

/** GET /broadcasts — your recent broadcasts. */
export const getBroadcasts = asyncHandler(async (req, res) => {
  const slice = readTopSlice(req.query);
  ok(res, { broadcasts: await listBroadcasts({ viewerId: req.user.id, limit: slice.limit }) });
});
