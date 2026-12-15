import { env } from '../config/env.js';
import { callInternal } from './internalHttp.js';

/**
 * Outbound calls to chat-service.
 *
 * A block (or unblock) is decided here; chat-service enforces it on every
 * send and keeps a short cache of who blocked whom. This tells it at once so
 * the cache is dropped and the open chat updates live.
 *
 * Fire-and-forget: a block must succeed even when chat-service is down —
 * chat-service re-reads the block within its cache window anyway.
 */
/**
 * Tell chat-service that these people's privacy or connections changed, so its
 * cached "who may message whom" rules are dropped at once. Fire and forget.
 */
export const notifyChatUserChanged = (...userIds) => {
  for (const userId of userIds.filter(Boolean)) {
    callInternal({
      service: 'chat-service',
      baseUrl: env.chatService.url,
      path: `/internal/users/${encodeURIComponent(String(userId))}/changed`,
      method: 'POST',
      timeoutMs: env.chatService.timeoutMs,
    }).catch(() => {});
  }
};

export const notifyBlockChange = ({ blockerId, blockedId, blocked, blockedAt = null }) =>
  callInternal({
    service: 'chat-service',
    baseUrl: env.chatService.url,
    path: '/internal/blocks',
    method: 'POST',
    body: { blockerId: String(blockerId), blockedId: String(blockedId), blocked, blockedAt },
    timeoutMs: env.chatService.timeoutMs,
  });
