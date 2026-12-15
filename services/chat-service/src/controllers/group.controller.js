import {
  addMembers,
  createGroup,
  deleteGroup,
  getGroup,
  leaveGroup,
  listMembers,
  makeAdmin,
  removeAdmin,
  removeMember,
  reportGroup,
  setConversationMuted,
  setGroupPhoto,
  updateGroup,
  listGroupsForUser,
} from '../services/groups.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { readCursorPage } from '../utils/pagination.js';
import { membersQuerySchema } from '../validators/group.validator.js';

const ctx = (req) => ({ conversationId: req.params.groupId ?? req.params.conversationId, viewerId: req.user.id, token: req.accessToken });
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });

export const postGroup = asyncHandler(async (req, res) => ok(res, await createGroup({ ...ctx(req), body: req.body }), 201));
export const getGroupInfo = asyncHandler(async (req, res) => ok(res, await getGroup(ctx(req))));
export const patchGroup = asyncHandler(async (req, res) => ok(res, await updateGroup({ ...ctx(req), body: req.body })));
export const postGroupPhoto = asyncHandler(async (req, res) => ok(res, await setGroupPhoto({ ...ctx(req), file: req.file })));

export const getMembers = asyncHandler(async (req, res) => {
  const parsed = membersQuerySchema.safeParse(req.query);
  if (!parsed.success) throw new ApiError(400, 'Validation failed', { q: 'invalid' }, 'VALIDATION_FAILED');
  // The members screen pages by 30 (group_members_screen.dart:52).
  const page = readCursorPage(req.query, { fallback: 30 });
  ok(res, { ...(await listMembers({ ...ctx(req), q: parsed.data.q, cursor: req.query.cursor, limit: page.limit })), limit: page.limit, maxLimit: page.maxLimit });
});

export const postMembers = asyncHandler(async (req, res) => ok(res, await addMembers({ ...ctx(req), userIds: req.body.userIds })));
export const deleteMember = asyncHandler(async (req, res) => ok(res, await removeMember({ ...ctx(req), userId: req.params.userId })));
export const postAdmin = asyncHandler(async (req, res) => ok(res, await makeAdmin({ ...ctx(req), userId: req.params.userId })));
export const deleteAdmin = asyncHandler(async (req, res) => ok(res, await removeAdmin({ ...ctx(req), userId: req.params.userId })));
export const postLeave = asyncHandler(async (req, res) => ok(res, await leaveGroup({ ...ctx(req), newAdminId: req.body.newAdminId })));
export const deleteGroupRoute = asyncHandler(async (req, res) => ok(res, await deleteGroup(ctx(req))));
export const postReport = asyncHandler(async (req, res) => ok(res, await reportGroup({ ...ctx(req), reason: req.body.reason, details: req.body.details })));
export const postMute = asyncHandler(async (req, res) => ok(res, await setConversationMuted({ ...ctx(req), muted: req.body.muted })));

/** GET /internal/users/{userId}/groups — from hotspot-service (Invite people → Groups). */
export const getUserGroupsInternal = asyncHandler(async (req, res) => ok(res, await listGroupsForUser({ userId: req.params.userId })));
