import mongoose from 'mongoose';

import { OtpCode } from '../models/otpCode.model.js';
import { RefreshToken } from '../models/refreshToken.model.js';
import { User } from '../models/user.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { sendOtpMail } from '../utils/mailer.js';

/**
 * Service-to-service handlers. Mounted under /internal behind internalAuth; the
 * gateway never routes here, so nothing in this file is reachable by a client.
 */

const findAccount = async (userId) => {
  // A malformed id would otherwise surface as a CastError 400 with copy meant
  // for an end user. The caller is a service — tell it plainly.
  if (!mongoose.isValidObjectId(userId)) {
    throw new ApiError(400, 'userId is not a valid id', undefined, 'INVALID_USER_ID');
  }
  return User.findById(userId);
};

const accountNotFound = () => new ApiError(404, 'No such account', undefined, 'ACCOUNT_NOT_FOUND');

/**
 * Non-routable on purpose: `.invalid` is reserved (RFC 2606) and can never
 * resolve, so no mail sent here by any stale code path reaches a real inbox.
 * The user id keeps it unique under the email index.
 */
const deletedPlaceholderEmail = (userId) => `deleted+${userId}@deleted.invalid`;

/**
 * user-service's account deletion, auth-service's part: the login stops
 * existing.
 *
 * user-service has already checked the blockers (live hosted hotspots with
 * joiners, unwithdrawn balance) and the "DELETE" confirmation before calling,
 * so nothing is re-decided here — this only disables the credentials:
 *
 *   - every refresh token is revoked, so every device is out at its next refresh
 *   - the email is scrubbed to a placeholder, freeing the real address to sign
 *     up again, and any pending email change is dropped
 *   - the password, the previous-password hash and the Google id are cleared,
 *     so neither a password nor "Continue with Google" can find the row again
 *   - outstanding codes for the old address are burned
 *   - `deletedAt` is stamped, which every sign-in path checks
 *
 * The row itself is kept: other services' financial records reference this id
 * and the account is anonymised, never hard-deleted (ruling 2).
 *
 * **Idempotent.** A second call — a retry after a timeout, say — finds
 * `deletedAt` already set, re-revokes any token (harmless) and answers the same
 * 200. Retrying is the caller's only recovery from a lost response, so it must
 * never fail.
 */
export const markAccountDeleted = asyncHandler(async (req, res) => {
  const user = await findAccount(req.params.userId);
  if (!user) throw accountNotFound();

  await RefreshToken.updateMany(
    { user: user._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } }
  );

  if (!user.deletedAt) {
    const realEmail = user.email;

    await User.updateOne(
      { _id: user._id },
      {
        $set: { email: deletedPlaceholderEmail(user._id), deletedAt: new Date() },
        $unset: {
          password: '',
          previousPasswordHash: '',
          googleId: '',
          pendingEmail: '',
          pendingEmailRequestedAt: '',
          name: '',
          // Frees the number for another account; the authenticator secret
          // and backup codes have no use on a deleted account.
          phone: '',
          phoneVerifiedAt: '',
          twoStep: '',
        },
      }
    );

    await OtpCode.updateMany(
      { email: realEmail, consumedAt: { $exists: false } },
      { $set: { consumedAt: new Date() } }
    );

    logger.info(`Account ${user._id} deleted: credentials disabled, email scrubbed`);
  }

  res.status(200).json({ success: true, data: { deleted: true } });
});

/**
 * The address support replies go to — the locked "Reply to" on Email Us and
 * Report a Problem. Read from here, not copied into user-service, because this
 * is the one place the address is guaranteed current (an email change swaps it
 * here and nowhere else).
 *
 * A deleted account answers 404: its address is a placeholder by design and
 * nobody should be mailing it.
 */
export const getContact = asyncHandler(async (req, res) => {
  const user = await findAccount(req.params.userId);
  if (!user || user.deletedAt) throw accountNotFound();

  res.status(200).json({
    success: true,
    data: {
      email: user.email,
      emailVerifiedAt: user.emailVerifiedAt ?? null,
      // BE-7: team-card invites are addressed to a phone. Only a verified number
      // is given out, so an unproven number can never claim somebody's invite.
      phone: user.phoneVerifiedAt ? (user.phone ?? null) : null,
    },
  });
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * BE-5: mails the Work email badge code for user-service. This service owns
 * the mail transport (console driver in development, SMTP otherwise), so the
 * badge flow borrows it rather than every service carrying SMTP settings.
 * user-service generates, stores and checks the code; this only delivers it.
 */
export const sendWorkEmailCode = asyncHandler(async (req, res) => {
  const to = String(req.body?.to ?? '').trim().toLowerCase();
  const code = String(req.body?.code ?? '');
  const ttlSeconds = Number(req.body?.ttlSeconds) || 600;
  if (!EMAIL.test(to) || !/^\d{6}$/.test(code)) {
    throw new ApiError(400, 'to and a 6-digit code are required', undefined, 'VALIDATION_FAILED');
  }

  await sendOtpMail({ to, code, purpose: 'work_email', ttlSeconds });
  res.status(200).json({ success: true, data: { sent: true } });
});

/**
 * BE-7: which live account holds this verified phone (E.164, "+919876543210")?
 * user-service asks when a business owner invites a team member by number, so
 * the invite can reach them in the app. Unverified numbers and deleted accounts
 * answer 404 — the same as nobody.
 */
export const getUserByPhone = asyncHandler(async (req, res) => {
  const phone = String(req.query.phone ?? '').trim();
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
    throw new ApiError(400, 'phone must be E.164, e.g. +919876543210', undefined, 'VALIDATION_FAILED');
  }
  const user = await User.findOne({ phone, phoneVerifiedAt: { $ne: null }, deletedAt: null }).select('_id');
  if (!user) throw accountNotFound();
  res.status(200).json({ success: true, data: { userId: String(user._id) } });
});

// --- Admin console, Users (AD-3) ---------------------------------------------

const accountView = (user) => ({
  id: String(user._id),
  name: user.name ?? null,
  email: user.email,
  phone: user.phone ?? null,
  phoneVerified: Boolean(user.phoneVerifiedAt),
  emailVerifiedAt: user.emailVerifiedAt ?? null,
  lastLoginAt: user.lastLoginAt ?? null,
  createdAt: user.createdAt,
  isActive: Boolean(user.isActive),
  deleted: Boolean(user.deletedAt),
  role: user.role,
  adminRole: user.adminRole ?? null,
  banned: user.bannedAt ? { at: user.bannedAt, reason: user.banReason ?? null } : null,
  twoStep: Boolean(user.twoStep?.enabled),
});

/** GET /internal/users/:userId/account — the console's User Detail header. */
export const getAccount = asyncHandler(async (req, res) => {
  const user = await findAccount(req.params.userId);
  if (!user) throw accountNotFound();
  res.status(200).json({ success: true, data: accountView(user) });
});

/**
 * POST /internal/users/:userId/ban { reason } — the console's "Ban account".
 * Sign-in stops (ACCOUNT_DISABLED, same as any disabled account, so the app
 * needs nothing new) and every session ends at its next refresh — the access
 * token in hand lasts at most 15 minutes. Admin accounts cannot be banned
 * here: remove them from the team first. Idempotent.
 */
export const banAccount = asyncHandler(async (req, res) => {
  const user = await findAccount(req.params.userId);
  if (!user || user.deletedAt) throw accountNotFound();
  if (user.role === 'admin') {
    throw new ApiError(409, 'This is a console team account. Remove it from the team first.', undefined, 'TARGET_IS_ADMIN');
  }
  if (!user.bannedAt) {
    user.bannedAt = new Date();
    user.banReason = String(req.body?.reason ?? '').slice(0, 500) || null;
    user.isActive = false;
    await user.save({ validateBeforeSave: false });
  }
  await RefreshToken.updateMany({ user: user._id, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  res.status(200).json({ success: true, data: accountView(user) });
});

/** POST /internal/users/:userId/unban — undo a ban (not a deletion). */
export const unbanAccount = asyncHandler(async (req, res) => {
  const user = await findAccount(req.params.userId);
  if (!user || user.deletedAt) throw accountNotFound();
  if (user.bannedAt) {
    user.bannedAt = undefined;
    user.banReason = undefined;
    user.isActive = true;
    await user.save({ validateBeforeSave: false });
  }
  res.status(200).json({ success: true, data: accountView(user) });
});
