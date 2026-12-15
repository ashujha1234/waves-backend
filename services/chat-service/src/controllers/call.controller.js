import {
  activeCall,
  cancelReminder,
  clearCalls,
  declineCall,
  endCall,
  getCall,
  heartbeat,
  hideCall,
  inviteToCall,
  joinCall,
  listCalls,
  listReminders,
  rateCall,
  remindLater,
  renewToken,
  startCall,
  updateCall,
} from '../services/calls.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readCursorPage } from '../utils/pagination.js';
import { listCallsQuerySchema } from '../validators/call.validator.js';

const ctx = (req) => ({ callId: req.params.callId, viewerId: req.user.id, token: req.accessToken, body: req.body });
const ok = (res, data) => res.status(200).json({ success: true, data });

/** POST /calls — 201 new, 200 when clientCallId was already used. */
export const postCall = asyncHandler(async (req, res) => {
  const { view, created } = await startCall(ctx(req));
  res.status(created ? 201 : 200).json({ success: true, data: { ...view, created } });
});

/** GET /calls — the call log. */
export const getCalls = asyncHandler(async (req, res) => {
  const parsed = listCallsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    const details = Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message]));
    throw new ApiError(400, 'Validation failed', details, 'VALIDATION_FAILED');
  }
  const page = readCursorPage(req.query);
  const { calls, nextCursor } = await listCalls({
    viewerId: req.user.id,
    token: req.accessToken,
    q: parsed.data.q,
    filter: parsed.data.filter,
    cursor: req.query.cursor,
    limit: page.limit,
  });
  ok(res, { calls, nextCursor, ...pageMeta(page), q: parsed.data.q ?? null, filter: parsed.data.filter });
});

/** DELETE /calls — clear the call log (for you). */
export const deleteCalls = asyncHandler(async (req, res) => ok(res, await clearCalls(ctx(req))));

/** GET /calls/active[?conversationId=] */
export const getActiveCall = asyncHandler(async (req, res) =>
  ok(res, await activeCall({ ...ctx(req), conversationId: req.query.conversationId }))
);

/** GET /calls/reminders */
export const getReminders = asyncHandler(async (req, res) => ok(res, await listReminders(ctx(req))));

/** DELETE /calls/reminders/{reminderId} */
export const deleteReminder = asyncHandler(async (req, res) =>
  ok(res, await cancelReminder({ reminderId: req.params.reminderId, viewerId: req.user.id }))
);

/** GET /calls/{id} */
export const getOneCall = asyncHandler(async (req, res) => ok(res, await getCall(ctx(req))));

/** PATCH /calls/{id} — voice ↔ video. */
export const patchCall = asyncHandler(async (req, res) => ok(res, await updateCall(ctx(req))));

/** DELETE /calls/{id} — off your log. */
export const deleteOneCall = asyncHandler(async (req, res) => ok(res, await hideCall(ctx(req))));

/** POST /calls/{id}/accept, /join */
export const postJoin = asyncHandler(async (req, res) => ok(res, await joinCall(ctx(req))));

/** POST /calls/{id}/decline */
export const postDecline = asyncHandler(async (req, res) => ok(res, await declineCall(ctx(req))));

/** POST /calls/{id}/end */
export const postEnd = asyncHandler(async (req, res) => ok(res, await endCall(ctx(req))));

/** POST /calls/{id}/invite */
export const postInvite = asyncHandler(async (req, res) => ok(res, await inviteToCall(ctx(req))));

/** POST /calls/{id}/token */
export const postToken = asyncHandler(async (req, res) => ok(res, await renewToken(ctx(req))));

/** POST /calls/{id}/heartbeat */
export const postHeartbeat = asyncHandler(async (req, res) => ok(res, await heartbeat(ctx(req))));

/** POST /calls/{id}/rating */
export const postRating = asyncHandler(async (req, res) => ok(res, await rateCall(ctx(req))));

/** POST /calls/{id}/remind */
export const postRemind = asyncHandler(async (req, res) => ok(res, await remindLater(ctx(req))));
