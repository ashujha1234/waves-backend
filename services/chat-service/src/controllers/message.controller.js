import { listMessages, markRead, seenBy, sendMessage } from '../services/messages.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readCursorPage } from '../utils/pagination.js';
import { listMessagesQuerySchema } from '../validators/conversation.validator.js';

/** GET /conversations/{id}/messages — one topic, newest first. */
export const getMessages = asyncHandler(async (req, res) => {
  const parsed = listMessagesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    const details = Object.fromEntries(parsed.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message]));
    throw new ApiError(400, 'Validation failed', details, 'VALIDATION_FAILED');
  }
  const page = readCursorPage(req.query);
  const result = await listMessages({
    conversationId: req.params.conversationId,
    viewerId: req.user.id,
    token: req.accessToken,
    topicId: parsed.data.topicId,
    cursor: req.query.cursor,
    after: parsed.data.after,
    limit: page.limit,
  });

  res.status(200).json({ success: true, data: { ...result, ...pageMeta(page) } });
});

/** POST /conversations/{id}/messages — 201 new, 200 when clientMessageId was already sent. */
export const postMessage = asyncHandler(async (req, res) => {
  const { view, created } = await sendMessage({
    conversationId: req.params.conversationId,
    viewerId: req.user.id,
    token: req.accessToken,
    body: req.body,
  });
  res.status(created ? 201 : 200).json({ success: true, data: { ...view, created } });
});

/** POST /conversations/{id}/read */
export const postRead = asyncHandler(async (req, res) => {
  const result = await markRead({
    conversationId: req.params.conversationId,
    viewerId: req.user.id,
    topicId: req.body.topicId,
    upToMessageId: req.body.upToMessageId,
  });
  res.status(200).json({ success: true, data: result });
});


/** GET /conversations/{id}/messages/{messageId}/seen-by — your own message only. */
export const getSeenBy = asyncHandler(async (req, res) => {
  const data = await seenBy({
    conversationId: req.params.conversationId,
    viewerId: req.user.id,
    token: req.accessToken,
    messageId: req.params.messageId,
  });
  res.status(200).json({ success: true, data });
});
