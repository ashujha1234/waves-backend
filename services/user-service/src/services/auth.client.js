import { env } from '../config/env.js';
import { callInternal } from './internalHttp.js';

/**
 * auth-service, internal key. The email address lives there, not here — this
 * service never stores it — so anything that needs it asks.
 *
 *   GET  /internal/users/{userId}/contact        → { email, emailVerifiedAt }
 *   POST /internal/users/{userId}/account-deleted → { deleted: true }
 *
 * Neither throws — see internalHttp.js.
 */

/** The locked "Reply to" on Email us. */
export const getContact = (userId) =>
  callInternal({
    service: 'auth-service',
    baseUrl: env.authService.url,
    path: `/internal/users/${encodeURIComponent(userId)}/contact`,
    timeoutMs: env.authService.timeoutMs,
  });

/**
 * The last step of Delete account: revoke every session, free the email, clear
 * the password. Last on purpose — once it succeeds the user can no longer sign
 * in to retry anything that failed before it.
 */
export const notifyAuthAccountDeleted = (userId) =>
  callInternal({
    service: 'auth-service',
    baseUrl: env.authService.url,
    method: 'POST',
    path: `/internal/users/${encodeURIComponent(userId)}/account-deleted`,
    body: {},
    timeoutMs: env.accountDeletion.timeoutMs,
  });

/**
 * BE-5: mail a Work email badge code. auth-service owns the mail transport; the
 * code itself is made and checked here. `ok: false` means the mail did not go.
 */
export const sendWorkEmailCode = ({ to, code, ttlSeconds }) =>
  callInternal({
    service: 'auth-service',
    baseUrl: env.authService.url,
    method: 'POST',
    path: '/internal/mail/work-email-code',
    body: { to, code, ttlSeconds },
    timeoutMs: env.authService.timeoutMs,
  });

/**
 * BE-7: the account holding a verified phone, for team-card invites. Answers
 * `{ ok: true, data: { userId } }`, or `ok: false` (404 = nobody on Chum yet).
 */
export const getUserIdByPhone = (phone) =>
  callInternal({
    service: 'auth-service',
    baseUrl: env.authService.url,
    path: `/internal/users/by-phone?phone=${encodeURIComponent(phone)}`,
    timeoutMs: env.authService.timeoutMs,
  });
