import {
  acceptRequest,
  declineRequest,
  deleteChatForMe,
  onBlockChange,
  reportPerson,
  setArchived,
  setPinned,
  withdrawRequest,
} from '../services/requests.js';
import { forget } from '../services/userService.client.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const ctx = (req) => ({ conversationId: req.params.conversationId, viewerId: req.user.id, token: req.accessToken });
const ok = (res, data) => res.status(200).json({ success: true, data });

export const postAccept = asyncHandler(async (req, res) => ok(res, await acceptRequest(ctx(req))));
export const postDecline = asyncHandler(async (req, res) => ok(res, await declineRequest(ctx(req))));
export const postWithdraw = asyncHandler(async (req, res) => ok(res, await withdrawRequest(ctx(req))));
export const postReportPerson = asyncHandler(async (req, res) =>
  ok(res, await reportPerson({ ...ctx(req), reason: req.body.reason, details: req.body.details }))
);
export const postArchive = asyncHandler(async (req, res) => ok(res, await setArchived({ ...ctx(req), archived: req.body.archived })));
export const postPin = asyncHandler(async (req, res) => ok(res, await setPinned({ ...ctx(req), pinned: req.body.pinned })));
export const deleteConversation = asyncHandler(async (req, res) => ok(res, await deleteChatForMe(ctx(req))));

/** Internal: user-service says a block was made or lifted. */
export const postBlockChange = asyncHandler(async (req, res) => ok(res, await onBlockChange(req.body)));

/** Internal: user-service says this person's privacy or connections changed — drop the cached rules. */
export const postUserChanged = asyncHandler(async (req, res) => {
  forget(String(req.params.userId));
  ok(res, { ok: true });
});
