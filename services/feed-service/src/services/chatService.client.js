import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Outbound calls to chat-service.
 *
 * A story like is recorded here; chat-service turns it into a "liked your
 * story" message in the 1:1 between liker and author. Fire and forget, like
 * notification.client.js: the heart must work when chat-service is down, and
 * chat-service refusing (a block, the author's "who can message me") is not
 * this service's problem.
 */
export const tellChatStoryLiked = ({ likerId, authorId, story, liker }) => {
  if (!env.chatService?.url || !env.internalApiKey) return Promise.resolve({ ok: false, reason: 'not_configured' });

  return fetch(`${env.chatService.url}${env.apiPrefix}/internal/story-likes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey },
    body: JSON.stringify({ likerId, authorId, story, liker }),
    signal: AbortSignal.timeout(env.chatService.timeoutMs),
  })
    .then((response) => {
      if (!response.ok) logger.warn(`chat-service returned ${response.status} for a story like`);
      return { ok: response.ok };
    })
    .catch((error) => {
      logger.warn('Could not tell chat-service about a story like:', error.message);
      return { ok: false, reason: error.message };
    });
};
