import { saveUploads } from '../services/attachments.js';
import {
  castVote,
  deleteForMe,
  editMessage,
  forwardMessage,
  forwardTargets,
  listPins,
  listReactions,
  listStarred,
  messagesAround,
  recordStoryLike,
  replacePins,
  searchAllMessages,
  searchMessages,
  setPinned,
  setReaction,
  setStarred,
  sharedMedia,
} from '../services/messageActions.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readCursorPage, readTopSlice } from '../utils/pagination.js';
import { forwardTargetsQuerySchema, searchMessagesQuerySchema, sharedMediaQuerySchema } from '../validators/conversation.validator.js';

const parse = (schema, query) => {
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    const details = Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message]));
    throw new ApiError(400, 'Validation failed', details, 'VALIDATION_FAILED');
  }
  return parsed.data;
};

const ok = (res, data) => res.status(200).json({ success: true, data });
const viewer = (req) => ({ viewerId: req.user.id, token: req.accessToken });

/** POST /messages/{id}/reactions — set (or replace) your reaction. */
export const postReaction = asyncHandler(async (req, res) =>
  ok(res, await setReaction({ ...viewer(req), messageId: req.params.messageId, emoji: req.body.emoji }))
);

/** DELETE /messages/{id}/reactions — remove yours. */
export const deleteReaction = asyncHandler(async (req, res) =>
  ok(res, await setReaction({ ...viewer(req), messageId: req.params.messageId, emoji: null }))
);

/** GET /messages/{id}/reactions — who reacted with what. */
export const getReactions = asyncHandler(async (req, res) => ok(res, await listReactions({ ...viewer(req), messageId: req.params.messageId })));

/** POST /messages/{id}/star */
export const postStar = asyncHandler(async (req, res) =>
  ok(res, await setStarred({ ...viewer(req), messageId: req.params.messageId, starred: req.body.starred }))
);

/** POST /messages/{id}/pin */
export const postPin = asyncHandler(async (req, res) =>
  ok(res, await setPinned({ ...viewer(req), messageId: req.params.messageId, pinned: req.body.pinned }))
);

/** PATCH /messages/{id} — edit your own text message (#65). */
export const patchMessage = asyncHandler(async (req, res) =>
  ok(res, await editMessage({ ...viewer(req), messageId: req.params.messageId, text: req.body.text }))
);

/** DELETE /messages/{id} — delete for me. */
export const deleteMessage = asyncHandler(async (req, res) => ok(res, await deleteForMe({ ...viewer(req), messageId: req.params.messageId })));

/** POST /messages/{id}/forward */
export const postForward = asyncHandler(async (req, res) =>
  ok(res, await forwardMessage({ ...viewer(req), messageId: req.params.messageId, body: req.body }))
);

/** GET /messages/{id}/around */
export const getAround = asyncHandler(async (req, res) => {
  const page = readCursorPage(req.query);
  ok(res, { ...(await messagesAround({ ...viewer(req), messageId: req.params.messageId, limit: page.limit })), ...pageMeta(page) });
});

/** GET /conversations/{id}/starred */
export const getStarred = asyncHandler(async (req, res) => {
  const page = readCursorPage(req.query);
  const data = await listStarred({ ...viewer(req), conversationId: req.params.conversationId, cursor: req.query.cursor, limit: page.limit });
  ok(res, { ...data, ...pageMeta(page) });
});

/** GET /conversations/{id}/messages/search */
export const getSearch = asyncHandler(async (req, res) => {
  const { q, topicId } = parse(searchMessagesQuerySchema, req.query);
  const page = readCursorPage(req.query);
  const data = await searchMessages({
    ...viewer(req),
    conversationId: req.params.conversationId,
    q,
    topicId,
    cursor: req.query.cursor,
    limit: page.limit,
  });
  ok(res, { ...data, ...pageMeta(page) });
});

/** GET /messages/search — every chat at once (inbox search box). */
export const getSearchAll = asyncHandler(async (req, res) => {
  const { q } = parse(searchMessagesQuerySchema, req.query);
  const page = readCursorPage(req.query);
  ok(res, { ...(await searchAllMessages({ ...viewer(req), q, cursor: req.query.cursor, limit: page.limit })), ...pageMeta(page) });
});

/** GET /conversations/{id}/topics/{topicId}/pins */
export const getPins = asyncHandler(async (req, res) =>
  ok(res, await listPins({ ...viewer(req), conversationId: req.params.conversationId, topicId: req.params.topicId }))
);

/** PUT /conversations/{id}/topics/{topicId}/pins */
export const putPins = asyncHandler(async (req, res) =>
  ok(
    res,
    await replacePins({ ...viewer(req), conversationId: req.params.conversationId, topicId: req.params.topicId, messageIds: req.body.messageIds })
  )
);

/** GET /chat/forward-targets */
export const getForwardTargets = asyncHandler(async (req, res) => {
  const { q } = parse(forwardTargetsQuerySchema, req.query);
  const slice = readTopSlice(req.query);
  ok(res, { ...(await forwardTargets({ ...viewer(req), q, limit: slice.limit })), ...pageMeta(slice) });
});

// --- slice 6b -------------------------------------------------------------------

/** POST /chat/uploads — step one of a media message. */
export const postUploads = asyncHandler(async (req, res) => {
  const attachments = await saveUploads({ ownerId: req.user.id, files: req.files, fields: req.body ?? {} });
  res.status(201).json({ success: true, data: { attachments } });
});

/** POST /messages/{id}/vote */
export const postVote = asyncHandler(async (req, res) =>
  ok(res, await castVote({ ...viewer(req), messageId: req.params.messageId, optionIds: req.body.optionIds }))
);

/** GET /conversations/{id}/media?type=media|links|docs */
export const getSharedMedia = asyncHandler(async (req, res) => {
  const { type } = parse(sharedMediaQuerySchema, req.query);
  const page = readCursorPage(req.query);
  const data = await sharedMedia({ ...viewer(req), conversationId: req.params.conversationId, type, cursor: req.query.cursor, limit: page.limit });
  ok(res, { ...data, ...pageMeta(page) });
});

/** POST /internal/story-likes — from feed-service. */
export const postStoryLike = asyncHandler(async (req, res) => ok(res, await recordStoryLike(req.body)));
