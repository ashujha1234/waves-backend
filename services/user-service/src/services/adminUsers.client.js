import { env } from '../config/env.js';
import { callInternal } from './internalHttp.js';

/**
 * Admin console Users (AD-3): the other services' halves of a user.
 * Each returns { ok, status, data } and never throws (internalHttp.js).
 */
const auth = (path, method = 'GET', body) =>
  callInternal({ service: 'auth-service', baseUrl: env.authService.url, path, method, body, timeoutMs: env.authService.timeoutMs });
const hotspot = (path, method = 'GET', body) =>
  callInternal({ service: 'hotspot-service', baseUrl: env.hotspotService.url, path, method, body, timeoutMs: env.hotspotService.timeoutMs });
const feed = (path) =>
  callInternal({ service: 'feed-service', baseUrl: env.feedService.url, path, timeoutMs: env.feedService.timeoutMs });

const id = (userId) => encodeURIComponent(userId);

/** Console settings (AD-2) as a flat map: { minimumAge, ... }. */
export const getConsoleSettings = () => auth('/internal/settings');

export const getAuthAccount = (userId) => auth(`/internal/users/${id(userId)}/account`);
export const banAuthAccount = (userId, reason) => auth(`/internal/users/${id(userId)}/ban`, 'POST', { reason });
export const unbanAuthAccount = (userId) => auth(`/internal/users/${id(userId)}/unban`, 'POST', {});

export const getHosts = () => hotspot('/internal/admin/hosts');
export const getHostSummary = (userId) => hotspot(`/internal/admin/users/${id(userId)}/host-summary`);
export const setHostingRestriction = (userId, body) =>
  hotspot(`/internal/admin/users/${id(userId)}/hosting-restriction`, 'PUT', body);
export const liftHostingRestriction = (userId, by) =>
  hotspot(`/internal/admin/users/${id(userId)}/hosting-restriction`, 'DELETE', { by });

export const getReportedAuthors = (userId) =>
  feed(`/internal/admin/reported-authors${userId ? `?userId=${id(userId)}` : ''}`);

/** AD-13: hotspots per activity id: { [id]: { hotspots, upcoming } }. */
export const getActivityUsage = (ids = []) =>
  hotspot(`/internal/admin/activity-usage${ids.length ? `?ids=${ids.map(encodeURIComponent).join(',')}` : ''}`);

// --- AD-14 Support dashboard -------------------------------------------------------
const chat = (path, method = 'GET', body) =>
  callInternal({ service: 'chat-service', baseUrl: env.chatService.url, path, method, body, timeoutMs: Math.max(env.chatService.timeoutMs ?? 0, 8000) });

const qs = (o) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return p.length ? `?${p.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` : '';
};

export const getSupportThread = (conversationId, { since, until } = {}) =>
  chat(`/internal/support/conversations/${id(conversationId)}/thread${qs({ since, until })}`);
export const setSupportChatStatus = (conversationId, status, adminId) =>
  chat(`/internal/support/conversations/${id(conversationId)}/status`, 'POST', { status, adminId: String(adminId) });
export const getSupportChatStats = (since) => chat(`/internal/support/stats${qs({ since })}`);
/** Lands in the user's support chat, signed "Chum Support" (AD-4). */
export const sendSupportMessage = (userId, adminId, text) =>
  chat('/internal/support/admin-message', 'POST', { userId: String(userId), adminId: String(adminId), text });

export const getUserPayments = (userId, hotspotId) =>
  hotspot(`/internal/admin/users/${id(userId)}/payments${qs({ hotspotId })}`);

// --- AD-15 Overview / search / export ------------------------------------------------
// Overview and export read a lot of rows on hotspot-service, so they get longer.
const hotspotSlow = (path) =>
  callInternal({ service: 'hotspot-service', baseUrl: env.hotspotService.url, path, timeoutMs: Math.max(env.hotspotService.timeoutMs ?? 0, 20000) });

export const getHotspotOverview = () => hotspotSlow('/internal/admin/overview');
export const searchHotspotSide = (q) => hotspot(`/internal/admin/search${qs({ q })}`);
export const exportHotspotReports = ({ from, to } = {}) => hotspotSlow(`/internal/admin/export/reports${qs({ from, to })}`);
export const exportHotspotPayments = ({ from, to } = {}) => hotspotSlow(`/internal/admin/export/payments${qs({ from, to })}`);
