import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import {
  ADMIN_PERMISSIONS,
  ADMIN_ROLE_LABELS,
  ADMIN_ROLES,
  permissionsFor,
} from '../middlewares/adminAccess.js';
import { AdminInvite } from '../models/adminInvite.model.js';
import { RefreshToken } from '../models/refreshToken.model.js';
import { User } from '../models/user.model.js';
import { notify } from '../services/notification.client.js';
import { auditFromReq, recordAudit, requestInfo } from '../services/audit.service.js';
import { issueTokens, markLogin } from '../services/session.service.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  accountDisabled,
  accountUsesSocialLogin,
  invalidCredentials,
  notAnAdmin,
  twoStepCodeIncorrect,
  twoStepSetupNotStarted,
} from '../utils/errors.js';
import { sendMail } from '../utils/mailer.js';
import { openSecret, sealSecret } from '../utils/secretBox.js';
import {
  generateTotpSecret,
  matchTotpStep,
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  totpUri,
} from '../utils/totp.js';
import {
  assertSecondFactor,
  backupCodesRemaining,
  hashBackupCode,
  newBackupCodes,
  SECRET_FIELDS,
} from './twoStep.controller.js';

/**
 * Admin console sign-in and Team & roles (AD-1).
 *
 * Sign-in is always two steps — the design says "Every sign-in needs a
 * 6-digit code from your authenticator app":
 *
 *   POST /auth/admin/login           email + password
 *     → twoStepRequired + challengeToken           (authenticator already set up)
 *     → twoStepSetupRequired + challengeToken      (first sign-in / after a reset)
 *   POST /auth/admin/login/2fa/setup  challengeToken → secret + otpauth link (QR)
 *   POST /auth/admin/login/2fa/enable challengeToken + first code → session + backup codes
 *   POST /auth/admin/login/verify     challengeToken + code → session
 *
 * Only these hand out a console session (access token with adminRole +
 * console: true). "Lost your device? Ask the console owner to reset 2-step"
 * → POST /auth/admin/team/:userId/reset-2fa.
 *
 * The authenticator is the account's one two-step setting: turning it on here
 * also asks for a code when the same account signs in to the app.
 */

const CHALLENGE_TYPES = { verify: 'admin_two_step', setup: 'admin_setup' };

const signAdminChallenge = (user, type) =>
  jwt.sign({ sub: String(user._id), type, jti: crypto.randomUUID() }, env.twoStep.challengeSecret, {
    expiresIn: env.twoStep.challengeExpiresIn,
    issuer: env.jwt.issuer,
  });

const challengeInvalid = () =>
  new ApiError(401, 'Your sign-in timed out. Enter your email and password again.', undefined, 'ADMIN_CHALLENGE_INVALID');

const noConsoleRole = () =>
  new ApiError(
    403,
    'Your account has no console role yet. Ask the console owner to give you one.',
    undefined,
    'ADMIN_ROLE_MISSING'
  );

/** A console admin may sign in: admin, a role, active, not deleted. */
const assertConsoleAdmin = (user) => {
  if (!user.isActive) throw accountDisabled();
  if (user.role !== 'admin') throw notAnAdmin();
  if (!ADMIN_ROLES.includes(user.adminRole)) throw noConsoleRole();
};

const loadChallenged = async (token, type) => {
  let payload;
  try {
    payload = jwt.verify(token, env.twoStep.challengeSecret, { issuer: env.jwt.issuer });
  } catch {
    throw challengeInvalid();
  }
  if (payload.type !== type) throw challengeInvalid();
  const user = await User.findById(payload.sub).select(SECRET_FIELDS);
  if (!user || user.isDeleted()) throw challengeInvalid();
  assertConsoleAdmin(user);
  return user;
};

export const adminView = (user) => ({
  id: String(user._id),
  email: user.email,
  name: user.name ?? null,
  adminRole: user.adminRole,
  roleLabel: ADMIN_ROLE_LABELS[user.adminRole] ?? null,
  permissions: permissionsFor(user.adminRole),
  twoStep: { enabled: Boolean(user.twoStep?.enabled) },
});

const startSession = async (req, res, user, extra = {}, { summary = 'Signed in to the console' } = {}) => {
  await markLogin(user);
  await recordAudit({
    actorId: user._id,
    action: 'console.signed_in',
    summary,
    tone: 'neutral',
    category: 'access',
    request: requestInfo(req),
  });
  await User.updateOne({ _id: user._id }, { $set: { adminActiveAt: new Date() } });
  const tokens = await issueTokens(user, { console: true });
  res.status(200).json({
    success: true,
    message: 'Signed in.',
    data: { admin: adminView(user), ...tokens, ...extra },
  });
};

// --- sign-in -----------------------------------------------------------------

/**
 * Step 1. Check order is the same as before: password first, so a wrong guess
 * is INVALID_CREDENTIALS and this cannot be used to ask "is this an admin".
 */
export const consoleLogin = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email }).select('+password');

  if (!user || user.isDeleted()) throw invalidCredentials();
  if (!user.hasPassword()) {
    const provider = user.providers.find((entry) => entry !== 'local') || 'social';
    throw accountUsesSocialLogin(provider);
  }
  if (!(await user.comparePassword(password))) throw invalidCredentials();
  assertConsoleAdmin(user);

  const enabled = Boolean(user.twoStep?.enabled);
  res.status(200).json({
    success: true,
    message: enabled
      ? 'Enter the code from your authenticator app.'
      : 'Set up your authenticator app to finish signing in.',
    data: {
      ...(enabled ? { twoStepRequired: true } : { twoStepSetupRequired: true }),
      challengeToken: signAdminChallenge(user, enabled ? CHALLENGE_TYPES.verify : CHALLENGE_TYPES.setup),
      expiresIn: env.twoStep.challengeExpiresIn,
      email: user.email,
    },
  });
});

/**
 * Step 2: the 6 digits, or a backup code (each works once). Wrong codes count
 * toward the same lock as the app.
 */
export const consoleVerify = asyncHandler(async (req, res) => {
  const user = await loadChallenged(req.body.challengeToken, CHALLENGE_TYPES.verify);
  if (!user.twoStep?.enabled) throw challengeInvalid();
  const used = await assertSecondFactor(user, req.body.code);
  if (used !== 'backup_code') return startSession(req, res, user);
  const fresh = await User.findById(user._id).select(SECRET_FIELDS);
  const remaining = backupCodesRemaining(fresh);
  await startSession(
    req,
    res,
    user,
    { twoStep: { method: 'backup_code', backupCodesRemaining: remaining } },
    { summary: `Signed in to the console with a backup code (${remaining} left)` }
  );
});

/** First sign-in (or after a reset): a new secret to add to the app. */
export const consoleSetup = asyncHandler(async (req, res) => {
  const user = await loadChallenged(req.body.challengeToken, CHALLENGE_TYPES.setup);
  if (user.twoStep?.enabled) throw challengeInvalid();

  const secret = generateTotpSecret();
  user.set('twoStep.pendingSecret', sealSecret(secret));
  user.set('twoStep.pendingCreatedAt', new Date());
  await user.save({ validateBeforeSave: false });

  res.status(200).json({
    success: true,
    data: {
      secret,
      secretGrouped: secret.match(/.{1,4}/g).join(' '),
      otpauthUrl: totpUri({ secret, issuer: `${env.twoStep.issuer} Admin`, accountName: user.email }),
      issuer: `${env.twoStep.issuer} Admin`,
      accountName: user.email,
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
      expiresInSeconds: env.twoStep.setupTtlSeconds,
    },
  });
});

/** The first code turns the authenticator on and signs in. */
export const consoleEnable = asyncHandler(async (req, res) => {
  const user = await loadChallenged(req.body.challengeToken, CHALLENGE_TYPES.setup);
  if (user.twoStep?.enabled) throw challengeInvalid();

  const { pendingSecret, pendingCreatedAt } = user.twoStep ?? {};
  const fresh =
    pendingSecret &&
    pendingCreatedAt &&
    Date.now() - pendingCreatedAt.getTime() < env.twoStep.setupTtlSeconds * 1000;
  if (!fresh) throw twoStepSetupNotStarted();

  const step = matchTotpStep(openSecret(pendingSecret), req.body.code);
  if (step === null) throw twoStepCodeIncorrect();

  const backupCodes = newBackupCodes();
  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        'twoStep.enabled': true,
        'twoStep.enabledAt': new Date(),
        'twoStep.secret': pendingSecret,
        'twoStep.lastUsedStep': step,
        'twoStep.backupCodes': backupCodes.map((code) => ({ hash: hashBackupCode(code) })),
        'twoStep.failures': 0,
      },
      $unset: { 'twoStep.pendingSecret': 1, 'twoStep.pendingCreatedAt': 1, 'twoStep.lockedUntil': 1 },
    }
  );
  notify({ userId: user._id, type: 'security.two_step_enabled', preview: 'Two-step verification was turned on' });

  const fresh2 = await User.findById(user._id).select(SECRET_FIELDS);
  await startSession(req, res, fresh2, { backupCodes, backupCodesRemaining: backupCodesRemaining(fresh2) });
});

/** GET /auth/admin/me — who is signed in, role and what the role may do. */
export const consoleMe = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id);
  if (!user || user.isDeleted()) throw challengeInvalid();
  assertConsoleAdmin(user);
  res.status(200).json({ success: true, data: adminView(user) });
});

// --- Team & roles ------------------------------------------------------------

const inviteTtlMs = () => env.adminConsole.inviteTtlDays * 24 * 60 * 60 * 1000;
const newInviteToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const inviteView = (invite, inviterById = new Map()) => ({
  id: String(invite._id),
  email: invite.email,
  adminRole: invite.role,
  roleLabel: ADMIN_ROLE_LABELS[invite.role],
  status: invite.expiresAt < new Date() ? 'expired' : 'invited',
  invitedAt: invite.createdAt,
  lastSentAt: invite.lastSentAt,
  expiresAt: invite.expiresAt,
  invitedBy: inviterById.get(String(invite.invitedBy)) ?? null,
});

const memberView = (user, meId) => ({
  id: String(user._id),
  name: user.name ?? null,
  email: user.email,
  adminRole: user.adminRole ?? null,
  roleLabel: ADMIN_ROLE_LABELS[user.adminRole] ?? null,
  twoStep: Boolean(user.twoStep?.enabled),
  lastActiveAt: user.adminActiveAt ?? null,
  status: user.isActive ? 'active' : 'disabled',
  you: String(user._id) === String(meId),
});

const sendInviteMail = async (invite, token, inviter) => {
  const link = `${env.adminConsole.url}/accept-invite?token=${encodeURIComponent(token)}`;
  const role = ADMIN_ROLE_LABELS[invite.role];
  const who = inviter?.name || inviter?.email || 'The console owner';
  await sendMail({
    to: invite.email,
    subject: 'You are invited to the Chum admin console',
    text: [
      `${who} invited you to the Chum admin console as ${role}.`,
      '',
      `Accept the invite: ${link}`,
      '',
      `The link works for ${env.adminConsole.inviteTtlDays} days. You will set a password and add an authenticator app.`,
      'If you did not expect this, ignore this email.',
    ].join('\n'),
  });
  return link;
};

/** GET /auth/admin/team — members, pending invites, roles and the matrix. */
export const listTeam = asyncHandler(async (req, res) => {
  const [members, invites] = await Promise.all([
    User.find({ role: 'admin', deletedAt: { $exists: false } }).sort({ createdAt: 1 }),
    AdminInvite.find({ status: 'pending' }).sort({ createdAt: -1 }),
  ]);
  const inviterIds = [...new Set(invites.map((i) => String(i.invitedBy)))];
  const inviters = await User.find({ _id: { $in: inviterIds } }).select('name email');
  const inviterById = new Map(inviters.map((u) => [String(u._id), u.name || u.email]));

  // Owner first, then by role order, then oldest.
  const order = (u) => (ADMIN_ROLES.indexOf(u.adminRole) + 1 || 99);
  members.sort((a, b) => order(a) - order(b));

  res.status(200).json({
    success: true,
    data: {
      members: members.map((m) => memberView(m, req.user.id)),
      invites: invites.map((i) => inviteView(i, inviterById)),
      count: members.length,
      roles: ADMIN_ROLES.map((key) => ({ key, label: ADMIN_ROLE_LABELS[key] })),
      permissions: Object.entries(ADMIN_PERMISSIONS).map(([key, p]) => ({ key, label: p.label, roles: p.roles })),
    },
  });
});

/** POST /auth/admin/team/invites { email, role } — owner role cannot be invited. */
export const inviteMember = asyncHandler(async (req, res) => {
  const { email, role } = req.body;

  const existing = await User.findOne({ email, deletedAt: { $exists: false } });
  if (existing?.role === 'admin') {
    throw new ApiError(409, 'This person is already on the team.', { email }, 'ALREADY_ON_TEAM');
  }
  if (await AdminInvite.exists({ email, status: 'pending' })) {
    throw new ApiError(409, 'An invite is already waiting for this email. Resend it instead.', { email }, 'INVITE_PENDING');
  }

  const token = newInviteToken();
  const now = new Date();
  const invite = await AdminInvite.create({
    email,
    role,
    tokenHash: hashToken(token),
    invitedBy: req.user.id,
    lastSentAt: now,
    expiresAt: new Date(now.getTime() + inviteTtlMs()),
  });
  const inviter = await User.findById(req.user.id).select('name email');
  const link = await sendInviteMail(invite, token, inviter);
  await auditFromReq(req, {
    action: 'team.invited',
    summary: `Invited ${email} as ${ADMIN_ROLE_LABELS[role]}`,
    tone: 'neutral',
    category: 'team',
    reversible: true,
    target: { type: 'invite', id: String(invite._id), label: email },
  });

  res.status(201).json({
    success: true,
    message: `Invite sent to ${email}.`,
    data: {
      invite: inviteView(invite, new Map([[String(req.user.id), inviter?.name || inviter?.email]])),
      // Development only, like devCode on OTPs: lets the flow be tested without mail.
      ...(env.otp.exposeInResponse ? { devLink: link, devToken: token } : {}),
    },
  });
});

const loadPendingInvite = async (id) => {
  const invite = await AdminInvite.findOne({ _id: id, status: 'pending' }).catch(() => null);
  if (!invite) throw new ApiError(404, 'That invite is no longer open.', undefined, 'INVITE_NOT_FOUND');
  return invite;
};

/** POST /auth/admin/team/invites/:id/resend — new link, the old one stops working. */
export const resendInvite = asyncHandler(async (req, res) => {
  const invite = await loadPendingInvite(req.params.id);
  if (Date.now() - invite.lastSentAt.getTime() < 60 * 1000) {
    throw new ApiError(429, 'Invite was just sent. Try again in a minute.', { retryAfterSeconds: 60 }, 'INVITE_RESEND_TOO_SOON');
  }
  const token = newInviteToken();
  const now = new Date();
  invite.tokenHash = hashToken(token);
  invite.lastSentAt = now;
  invite.sendCount += 1;
  invite.expiresAt = new Date(now.getTime() + inviteTtlMs());
  await invite.save();
  const inviter = await User.findById(invite.invitedBy).select('name email');
  const link = await sendInviteMail(invite, token, inviter);
  await auditFromReq(req, {
    action: 'team.invite_resent',
    summary: `Resent invite to ${invite.email}`,
    tone: 'neutral',
    category: 'team',
    target: { type: 'invite', id: String(invite._id), label: invite.email },
  });

  res.status(200).json({
    success: true,
    message: `Invite sent again to ${invite.email}.`,
    data: {
      invite: inviteView(invite, new Map([[String(invite.invitedBy), inviter?.name || inviter?.email]])),
      ...(env.otp.exposeInResponse ? { devLink: link, devToken: token } : {}),
    },
  });
});

/** DELETE /auth/admin/team/invites/:id — cancel; the link stops working. */
export const cancelInvite = asyncHandler(async (req, res) => {
  const invite = await loadPendingInvite(req.params.id);
  invite.status = 'cancelled';
  invite.cancelledAt = new Date();
  invite.cancelledBy = req.user.id;
  await invite.save();
  await auditFromReq(req, {
    action: 'team.invite_cancelled',
    summary: `Cancelled invite for ${invite.email}`,
    tone: 'neutral',
    category: 'team',
    target: { type: 'invite', id: String(invite._id), label: invite.email },
  });
  res.status(200).json({ success: true, message: 'Invite cancelled.', data: { id: String(invite._id) } });
});

/** Ends every console session of an account (app sessions stay). */
const endConsoleSessions = (userId) =>
  RefreshToken.updateMany(
    { user: userId, console: true, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } }
  );

const loadMember = async (req) => {
  const { userId } = req.params;
  if (String(userId) === String(req.user.id)) {
    throw new ApiError(409, 'You cannot change your own access.', undefined, 'CANNOT_CHANGE_SELF');
  }
  const member = await User.findOne({ _id: userId, role: 'admin', deletedAt: { $exists: false } }).catch(() => null);
  if (!member) throw new ApiError(404, 'That person is not on the team.', undefined, 'MEMBER_NOT_FOUND');
  if (member.adminRole === 'owner') {
    throw new ApiError(409, 'The console owner cannot be changed or removed.', undefined, 'OWNER_LOCKED');
  }
  return member;
};

/**
 * PATCH /auth/admin/team/:userId { role } — not the owner, not yourself, not
 * to owner. Their console sessions end so the new role applies at once (the
 * access token in hand lasts at most 15 minutes).
 */
export const changeMemberRole = asyncHandler(async (req, res) => {
  const member = await loadMember(req);
  const from = member.adminRole ?? null;
  member.adminRole = req.body.role;
  await member.save({ validateBeforeSave: false });
  if (from !== member.adminRole) {
    await endConsoleSessions(member._id);
    await auditFromReq(req, {
      action: 'team.role_changed',
      summary: `Changed role of ${member.name || member.email} · ${ADMIN_ROLE_LABELS[from] ?? 'none'} → ${ADMIN_ROLE_LABELS[member.adminRole]}`,
      tone: 'warning',
      category: 'team',
      reversible: true,
      target: { type: 'admin', id: String(member._id), label: member.name || member.email },
      changes: [{ field: 'adminRole', label: 'Role', from, to: member.adminRole }],
    });
  }
  res.status(200).json({
    success: true,
    message: `Role changed to ${ADMIN_ROLE_LABELS[member.adminRole]}.`,
    data: { member: memberView(member, req.user.id), from },
  });
});

/**
 * DELETE /auth/admin/team/:userId — off the team: back to a normal account
 * (their app account keeps working), console sessions end.
 */
export const removeMember = asyncHandler(async (req, res) => {
  const member = await loadMember(req);
  const from = member.adminRole ?? null;
  member.role = 'user';
  member.adminRole = undefined;
  await member.save({ validateBeforeSave: false });
  await endConsoleSessions(member._id);
  await auditFromReq(req, {
    action: 'team.removed',
    summary: `Removed ${member.name || member.email} from the team (was ${ADMIN_ROLE_LABELS[from] ?? 'no role'})`,
    tone: 'danger',
    category: 'team',
    reversible: true,
    target: { type: 'admin', id: String(member._id), label: member.name || member.email },
  });
  res.status(200).json({
    success: true,
    message: `${member.name || member.email} can no longer sign in to the console.`,
    data: { id: String(member._id), from },
  });
});

/**
 * POST /auth/admin/team/:userId/reset-2fa — "Lost your device? Ask the
 * console owner to reset 2-step". Authenticator and backup codes are wiped;
 * the next sign-in sets up a new one. Console sessions end.
 */
export const resetMemberTwoStep = asyncHandler(async (req, res) => {
  const member = await loadMember(req);
  await User.updateOne({ _id: member._id }, { $set: { twoStep: { enabled: false, failures: 0 } } });
  await endConsoleSessions(member._id);
  await auditFromReq(req, {
    action: 'team.two_step_reset',
    summary: `Reset 2-step for ${member.name || member.email}`,
    tone: 'warning',
    category: 'team',
    target: { type: 'admin', id: String(member._id), label: member.name || member.email },
  });
  notify({ userId: member._id, type: 'security.two_step_disabled', preview: 'Two-step verification was reset by the console owner' });
  res.status(200).json({
    success: true,
    message: `2-step reset. ${member.name || member.email} will set up a new authenticator at next sign-in.`,
    data: { id: String(member._id) },
  });
});

// --- accepting an invite (no session; the link is the proof) -----------------

const loadInviteByToken = async (token) => {
  const invite = await AdminInvite.findOne({ tokenHash: hashToken(token), status: 'pending' });
  if (!invite) throw new ApiError(404, 'This invite link is not valid any more. Ask for a new one.', undefined, 'INVITE_INVALID');
  if (invite.expiresAt < new Date()) {
    throw new ApiError(410, 'This invite has expired. Ask the console owner to resend it.', undefined, 'INVITE_EXPIRED');
  }
  return invite;
};

/** GET /auth/admin/invites/:token — what the accept screen shows. */
export const previewInvite = asyncHandler(async (req, res) => {
  const invite = await loadInviteByToken(req.params.token);
  const [inviter, account] = await Promise.all([
    User.findById(invite.invitedBy).select('name email'),
    User.findOne({ email: invite.email, deletedAt: { $exists: false } }).select('+password'),
  ]);
  res.status(200).json({
    success: true,
    data: {
      email: invite.email,
      adminRole: invite.role,
      roleLabel: ADMIN_ROLE_LABELS[invite.role],
      invitedBy: inviter?.name || inviter?.email || null,
      expiresAt: invite.expiresAt,
      // true: "Enter the password of your Chum account"; false: "Choose a password".
      accountExists: Boolean(account?.hasPassword()),
    },
  });
});

/**
 * POST /auth/admin/invites/:token/accept { name, password }
 *
 * New address: the account is made with this password (the emailed link
 * proves the address). Existing Chum account: the password must be that
 * account's — accepting never resets someone's password. Either way the
 * answer is a setup challenge: next step is adding the authenticator app.
 */
export const acceptInvite = asyncHandler(async (req, res) => {
  const invite = await loadInviteByToken(req.params.token);
  const { name, password } = req.body;

  let user = await User.findOne({ email: invite.email, deletedAt: { $exists: false } }).select(
    `+password ${SECRET_FIELDS}`
  );
  if (user) {
    if (!user.isActive) throw accountDisabled();
    if (!user.hasPassword()) {
      const provider = user.providers.find((entry) => entry !== 'local') || 'social';
      throw accountUsesSocialLogin(provider);
    }
    if (!(await user.comparePassword(password))) throw invalidCredentials();
    if (user.role === 'admin') {
      throw new ApiError(409, 'This account is already on the team.', undefined, 'ALREADY_ON_TEAM');
    }
    user.role = 'admin';
    user.adminRole = invite.role;
    if (!user.name) user.name = name;
    await user.save({ validateBeforeSave: false });
  } else {
    user = await User.create({
      email: invite.email,
      password,
      name,
      role: 'admin',
      adminRole: invite.role,
      providers: ['local'],
      emailVerifiedAt: new Date(),
    });
  }

  invite.status = 'accepted';
  invite.acceptedAt = new Date();
  invite.acceptedUser = user._id;
  await invite.save();
  await recordAudit({
    actorId: user._id,
    action: 'team.joined',
    summary: `Joined the team as ${ADMIN_ROLE_LABELS[invite.role]}`,
    tone: 'success',
    category: 'team',
    target: { type: 'admin', id: String(user._id), label: name },
    request: requestInfo(req),
  });

  const enabled = Boolean(user.twoStep?.enabled);
  res.status(200).json({
    success: true,
    message: enabled
      ? 'You are on the team. Enter the code from your authenticator app.'
      : 'You are on the team. Add the authenticator app to finish.',
    data: {
      ...(enabled ? { twoStepRequired: true } : { twoStepSetupRequired: true }),
      challengeToken: signAdminChallenge(user, enabled ? CHALLENGE_TYPES.verify : CHALLENGE_TYPES.setup),
      expiresIn: env.twoStep.challengeExpiresIn,
      email: user.email,
      adminRole: user.adminRole,
    },
  });
});
