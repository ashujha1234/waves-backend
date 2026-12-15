import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * AD-4: internal calls the admin console needs from other services
 * (user-service strike, chat-service support message). Returns
 * { ok, status, data, message } and never throws.
 */
const call = async (baseUrl, path, { method = 'POST', body } = {}) => {
  if (!baseUrl || !env.internalApiKey) return { ok: false, status: 0, data: null, message: 'not_configured' };
  try {
    const response = await fetch(`${baseUrl}${env.apiPrefix}/internal${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const json = await response.json().catch(() => null);
    if (!response.ok) logger.warn(`internal ${method} ${path} returned ${response.status}`);
    return { ok: response.ok, status: response.status, data: json?.data ?? null, message: json?.message ?? null };
  } catch (error) {
    logger.warn(`internal ${method} ${path} failed: ${error.message}`);
    return { ok: false, status: 0, data: null, message: error.message };
  }
};

/** A strike on the host (hotspot cancelled by an admin decision). */
export const addStrike = (userId, body) =>
  call(env.userService.url, `/admin/users/${encodeURIComponent(userId)}/strike`, { body });

/** { strikes, hostingSuspended, banned } for a host. */
export const getStrikes = (userId) =>
  call(env.userService.url, `/admin/users/${encodeURIComponent(userId)}/strikes`, { method: 'GET' });

/** A message to the user, in their support chat, signed "Chum Support". */
export const messageUserAsSupport = ({ userId, adminId, text, clientMessageId }) =>
  call(env.chatService?.url, '/support/admin-message', { body: { userId, adminId, text, clientMessageId } });

const AUTH_URL = (process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:4001').replace(/\/+$/, '');

/** Console team names for assignee / decided-by labels: Map id -> { name, email, adminRole }. */
export const getAdminNames = async (ids) => {
  const unique = [...new Set(ids.filter(Boolean).map(String))].slice(0, 30);
  const rows = await Promise.all(unique.map((id) => call(AUTH_URL, `/users/${encodeURIComponent(id)}/account`, { method: 'GET' })));
  return new Map(unique.map((id, i) => [id, rows[i].ok ? { name: rows[i].data?.name ?? null, email: rows[i].data?.email ?? null, adminRole: rows[i].data?.adminRole ?? null } : null]));
};
