import { env } from '../config/env.js';
import { callInternal } from './internalHttp.js';

/**
 * AD-8 Content queue: the reported-content halves that live in other services.
 * feed-service = posts and comments, chat-service = people in 1:1 chats and
 * groups. Same contract on both (/internal/admin/content-cases). Each returns
 * { ok, status, data, message } and never throws (internalHttp.js).
 */
const remote = (service, config) => ({
  list: (closedDays) =>
    callInternal({ service, baseUrl: config().url, path: `/internal/admin/content-cases?closedDays=${encodeURIComponent(closedDays)}`, timeoutMs: config().timeoutMs }),
  get: (caseId) =>
    callInternal({ service, baseUrl: config().url, path: `/internal/admin/content-cases/${encodeURIComponent(caseId)}`, timeoutMs: config().timeoutMs }),
  assign: (caseId, assigneeId) =>
    callInternal({ service, baseUrl: config().url, path: `/internal/admin/content-cases/${encodeURIComponent(caseId)}/assign`, method: 'POST', body: { assigneeId }, timeoutMs: config().timeoutMs }),
  decide: (caseId, body) =>
    callInternal({ service, baseUrl: config().url, path: `/internal/admin/content-cases/${encodeURIComponent(caseId)}/decision`, method: 'POST', body, timeoutMs: config().timeoutMs }),
});

export const feedContent = remote('feed-service', () => env.feedService);
export const chatContent = remote('chat-service', () => env.chatService);
