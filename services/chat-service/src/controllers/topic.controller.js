import { createTopic, listTopics, setTopicClosed, setTopicMuted, updateTopic } from '../services/topics.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const ctx = (req) => ({
  conversationId: req.params.conversationId,
  topicId: req.params.topicId,
  viewerId: req.user.id,
  token: req.accessToken,
});

/** GET /conversations/{id}/topics */
export const getTopics = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await listTopics(ctx(req)) });
});

/** POST /conversations/{id}/topics */
export const postTopic = asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await createTopic({ ...ctx(req), body: req.body }) });
});

/** PATCH /conversations/{id}/topics/{topicId} */
export const patchTopic = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await updateTopic({ ...ctx(req), body: req.body }) });
});

/** POST /conversations/{id}/topics/{topicId}/close */
export const closeTopic = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await setTopicClosed({ ...ctx(req), closed: true }) });
});

/** POST /conversations/{id}/topics/{topicId}/reopen */
export const reopenTopic = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await setTopicClosed({ ...ctx(req), closed: false }) });
});

/** POST /conversations/{id}/topics/{topicId}/mute */
export const muteTopic = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await setTopicMuted({ ...ctx(req), muted: req.body.muted }) });
});
