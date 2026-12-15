import { ApiError } from '../utils/ApiError.js';

/**
 * Admin console roles and what each may do (AD-1).
 *
 * The SAME file is copied into every service that has admin routes
 * (auth, user, hotspot, feed, chat). Change it in one place, copy it to all.
 *
 * Who is a console user: the access token carries `role: 'admin'`,
 * `adminRole` and `console: true`. Only POST /auth/admin/login (password +
 * authenticator code) mints such a token. An admin who signs in to the app
 * with the normal POST /auth/login gets `role: 'admin'` but no `console`
 * flag: the app keeps working (support inbox), the console APIs refuse it.
 *
 * Matrix = "Team & roles" screen in the admin design.
 */
export const ADMIN_ROLES = ['owner', 'safety_lead', 'moderator', 'support', 'finance'];

export const ADMIN_ROLE_LABELS = {
  owner: 'Owner',
  safety_lead: 'Safety lead',
  moderator: 'Moderator',
  support: 'Support',
  finance: 'Finance',
};

export const ADMIN_PERMISSIONS = {
  reports: { label: 'Reports & content decisions', roles: ['owner', 'safety_lead', 'moderator'] },
  enforcement: { label: 'Warn, suspend, ban users', roles: ['owner', 'safety_lead'] },
  payments: { label: 'Refunds & releasing payments', roles: ['owner', 'finance'] },
  payouts: { label: 'Payout accounts & KYC', roles: ['owner', 'finance'] },
  verification: { label: 'ID & business verification', roles: ['owner', 'safety_lead', 'moderator'] },
  catalog: { label: 'Cards, organisations, activities', roles: ['owner', 'safety_lead', 'moderator'] },
  support: { label: 'Support tickets', roles: ['owner', 'safety_lead', 'moderator', 'support'] },
  team: { label: 'Team & settings', roles: ['owner'] },
};

export const permissionsFor = (adminRole) =>
  Object.keys(ADMIN_PERMISSIONS).filter((key) => ADMIN_PERMISSIONS[key].roles.includes(adminRole));

export const roleCan = (adminRole, permission) =>
  Boolean(ADMIN_PERMISSIONS[permission]?.roles.includes(adminRole));

/** Reads the console claims off a verified access-token payload. */
export const consoleClaims = (payload) =>
  payload?.console === true && ADMIN_ROLES.includes(payload.adminRole)
    ? { console: true, adminRole: payload.adminRole }
    : {};

/** A console session: admin role + console token. Run after authenticate. */
export const requireConsole = (req, res, next) => {
  if (!req.user) return next(new ApiError(401, 'Authentication required', undefined, 'AUTH_REQUIRED'));
  if (req.user.role !== 'admin' || !req.user.console || !ADMIN_ROLES.includes(req.user.adminRole)) {
    return next(
      new ApiError(403, 'Sign in to the admin console to do this.', undefined, 'CONSOLE_SESSION_REQUIRED')
    );
  }
  return next();
};

const forbidden = (permission) =>
  new ApiError(
    403,
    `Your role cannot do this. Needs: ${ADMIN_PERMISSIONS[permission]?.label ?? permission}.`,
    { permission },
    'ADMIN_PERMISSION_DENIED'
  );

/** One permission for the route. Run after requireConsole. */
export const requirePermission = (permission) => (req, res, next) =>
  roleCan(req.user?.adminRole, permission) ? next() : next(forbidden(permission));

/**
 * A permission per path prefix, for routers that already exist (one line
 * instead of editing every route). `rules` = [{ prefix, permission, reads }]:
 * `reads: true` gates GET too (sensitive data: ID scans, bank details,
 * ticket text); otherwise any console user may read and only writes are
 * gated. A path no rule matches needs `team` (owner only): new admin routes
 * are closed until someone maps them.
 * permission 'any' = open to every console role (the route checks the rest).
 */
export const permissionByPath = (rules) => (req, res, next) => {
  const path = req.path;
  const rule = rules.find((r) => path === r.prefix || path.startsWith(`${r.prefix}/`));
  const permission = rule?.permission ?? 'team';
  // AD-15: 'any' = every console role, reads and writes (Overview, own notification read marks).
  if (permission === 'any') return next();
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  if (rule && isRead && !rule.reads) return next();
  return roleCan(req.user?.adminRole, permission) ? next() : next(forbidden(permission));
};
