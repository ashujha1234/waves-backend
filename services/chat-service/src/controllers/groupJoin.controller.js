import {
  cancelInvite,
  createInviteLink,
  getInviteLink,
  joinByCode,
  listGroupInvites,
  listJoinRequests,
  myInvites,
  myJoinRequests,
  previewByCode,
  publicPreviewByCode,
  resolveJoinRequest,
  respondToInvite,
  revokeInviteLink,
  sendInvites,
  withdrawByCode,
  withdrawById,
} from '../services/groupJoin.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const ctx = (req) => ({ conversationId: req.params.groupId, viewerId: req.user.id, token: req.accessToken });
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });

export const getLink = asyncHandler(async (req, res) => ok(res, await getInviteLink(ctx(req))));
export const postLink = asyncHandler(async (req, res) => ok(res, await createInviteLink(ctx(req)), 201));
export const deleteLink = asyncHandler(async (req, res) => ok(res, await revokeInviteLink(ctx(req))));

export const getJoinPreview = asyncHandler(async (req, res) => ok(res, await previewByCode({ code: req.params.code, viewerId: req.user.id })));
/** GET /internal/groups/join/{code}/preview — the gateway's /g page (no viewer). */
export const getJoinPreviewInternal = asyncHandler(async (req, res) => ok(res, await publicPreviewByCode({ code: req.params.code })));
/** 201 joined (Open), 202 request sent (Private), 200 already a member. */
export const postJoin = asyncHandler(async (req, res) => {
  const { status, data } = await joinByCode({ code: req.params.code, viewerId: req.user.id, token: req.accessToken });
  ok(res, data, status);
});
export const deleteJoinRequest = asyncHandler(async (req, res) => ok(res, await withdrawByCode({ code: req.params.code, viewerId: req.user.id })));

export const getJoinRequests = asyncHandler(async (req, res) => ok(res, await listJoinRequests(ctx(req))));
export const postApproveRequest = asyncHandler(async (req, res) =>
  ok(res, await resolveJoinRequest({ ...ctx(req), requestId: req.params.requestId, approve: true }))
);
export const postDeclineRequest = asyncHandler(async (req, res) =>
  ok(res, await resolveJoinRequest({ ...ctx(req), requestId: req.params.requestId, approve: false }))
);

export const postInvites = asyncHandler(async (req, res) => ok(res, await sendInvites({ ...ctx(req), userIds: req.body.userIds })));
export const getInvites = asyncHandler(async (req, res) => ok(res, await listGroupInvites(ctx(req))));
export const deleteInvite = asyncHandler(async (req, res) => ok(res, await cancelInvite({ ...ctx(req), inviteId: req.params.inviteId })));

export const getMyJoinRequests = asyncHandler(async (req, res) => ok(res, await myJoinRequests({ viewerId: req.user.id })));
export const deleteMyJoinRequest = asyncHandler(async (req, res) =>
  ok(res, await withdrawById({ requestId: req.params.requestId, viewerId: req.user.id }))
);

export const getMyInvites = asyncHandler(async (req, res) => ok(res, await myInvites({ viewerId: req.user.id, token: req.accessToken })));
export const postAcceptInvite = asyncHandler(async (req, res) =>
  ok(res, await respondToInvite({ inviteId: req.params.inviteId, viewerId: req.user.id, token: req.accessToken, accept: true }))
);
export const postDeclineInvite = asyncHandler(async (req, res) =>
  ok(res, await respondToInvite({ inviteId: req.params.inviteId, viewerId: req.user.id, token: req.accessToken, accept: false }))
);
