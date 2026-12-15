import { env } from '../config/env.js';
import { callInternal } from './internalHttp.js';

/**
 * hotspot-service, internal key, for the account-level questions only it can
 * answer. Contract names are fixed (own-profile contract, 1 Oct 2026):
 *
 *   GET  /internal/users/{userId}/account-summary
 *     { hosting: { total, blocking: [ { id, title, startsAt, joinedCount,
 *       heldAmount, currency, coverUrl } ] }, joined: { upcoming, total },
 *       balance: { unwithdrawn, currency }, hiddenCount }
 *
 *   GET  /internal/users/{userId}/support-hotspots
 *     [ { id, title, startsAt } ] — the "Related hotspot" dropdown on Email us
 *
 *   POST /internal/users/{userId}/account-deleted
 *     cancels pending requests / waitlist rows, releases upcoming seats with the
 *     normal leave refund, auto-cancels hosted upcoming hotspots nobody joined,
 *     anonymises reviews. 409 while blockers remain. Idempotent.
 *
 * Neither throws — see internalHttp.js. The callers decide: Privacy & safety
 * fails soft on the summary (a dash for "Hidden hotspots"), Delete account fails
 * closed (503, never delete without knowing).
 */

export const getAccountSummary = (userId) =>
  callInternal({
    service: 'hotspot-service',
    baseUrl: env.hotspotService.url,
    path: `/internal/users/${encodeURIComponent(userId)}/account-summary`,
    timeoutMs: env.hotspotService.timeoutMs,
  });

export const getSupportHotspots = (userId) =>
  callInternal({
    service: 'hotspot-service',
    baseUrl: env.hotspotService.url,
    path: `/internal/users/${encodeURIComponent(userId)}/support-hotspots`,
    timeoutMs: env.hotspotService.timeoutMs,
  });

export const notifyHotspotAccountDeleted = (userId) =>
  callInternal({
    service: 'hotspot-service',
    baseUrl: env.hotspotService.url,
    method: 'POST',
    path: `/internal/users/${encodeURIComponent(userId)}/account-deleted`,
    body: {},
    timeoutMs: env.accountDeletion.timeoutMs,
  });
