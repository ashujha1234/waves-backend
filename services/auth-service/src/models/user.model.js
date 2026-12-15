import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';

import { env } from '../config/env.js';
import { ADMIN_ROLES } from '../middlewares/adminAccess.js';

export const AUTH_PROVIDERS = ['local', 'google', 'apple'];

const userSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    // Optional: the register screen collects email + password only, and social
    // accounts have no password at all. Display name is captured later, in the
    // profile creation wizard owned by user-service.
    password: {
      type: String,
      minlength: 8,
      // Never returned unless a query explicitly asks with .select('+password')
      select: false,
    },
    name: {
      type: String,
      trim: true,
      maxlength: 120,
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
    },
    /**
     * Admin console role (AD-1). Set only while role is admin; see
     * middlewares/adminAccess.js for what each one may do. An admin without
     * one cannot sign in to the console until the owner gives them a role.
     */
    adminRole: {
      type: String,
      enum: ADMIN_ROLES,
    },
    // "Last active" on Team & roles: console sign-in and every console refresh.
    adminActiveAt: Date,
    providers: {
      type: [{ type: String, enum: AUTH_PROVIDERS }],
      default: ['local'],
    },
    googleId: {
      type: String,
      index: true,
      sparse: true,
    },
    emailVerifiedAt: Date,
    /**
     * The hash this account's password had *before* the current one.
     *
     * Kept so "Different from your last password" on the Change password screen
     * can actually be enforced — and enforced on the reset flow too, or a user
     * told "pick something new" in settings could cycle straight back through
     * Forgot Password. One generation only: the screen promises "your last
     * password", not a history. Never selected by default, same as `password`.
     */
    previousPasswordHash: {
      type: String,
      select: false,
    },
    // Stamped on every password set after creation (change and reset alike).
    // Null means the password is still the one the account was created with.
    passwordChangedAt: Date,
    /**
     * Wrong "current password" guesses on Settings → Change password. Without
     * it a signed-in session — or a stolen access token — could brute-force the
     * password through that screen. `failures` counts consecutive misses; at
     * PASSWORD_CHANGE_MAX_ATTEMPTS the screen locks until `lockedUntil` and the
     * count starts again. Cleared by a right guess and by any new password
     * (change or reset). Never sent to clients.
     */
    passwordChangeGuard: {
      failures: { type: Number, default: 0 },
      lockedUntil: Date,
    },
    /**
     * An address the user asked to move to but has not proven yet.
     *
     * The live `email` is untouched until the code sent here comes back to
     * POST /auth/email/change/verify — "Your old email keeps working until the
     * new one is verified". Deliberately not unique: a pending address reserves
     * nothing, and uniqueness is checked again at the moment of the swap.
     */
    pendingEmail: {
      type: String,
      lowercase: true,
      trim: true,
    },
    pendingEmailRequestedAt: Date,
    // When the current address became this account's address via a change.
    // Absent means it is the address the account was created with, so
    // "Added <date>" on the Email screen falls back to createdAt.
    emailChangedAt: Date,
    /**
     * Phone number in E.164 ("+919876543210"), proven through Firebase Phone
     * Auth. Unique across live accounts; absent until someone adds one.
     */
    phone: {
      type: String,
      trim: true,
    },
    phoneVerifiedAt: Date,
    /**
     * Terms & Consent screen. `acceptedAt` + the two versions say what was
     * agreed to; an account whose versions are behind env.consent is asked
     * again. Kept after account deletion — it is the record of what was agreed.
     */
    consents: {
      termsVersion: String,
      privacyVersion: String,
      acceptedAt: Date,
      marketingOptIn: { type: Boolean, default: false },
      marketingUpdatedAt: Date,
    },
    /**
     * Two-step verification with an authenticator app. Never sent to clients
     * (toJSON drops it) — GET /auth/2fa and GET /auth/me say what they need.
     *
     *   - `secret` / `pendingSecret` are AES-GCM sealed (utils/secretBox.js),
     *     because the server must read them back to check a code.
     *   - `lastUsedStep` refuses the same 6 digits twice.
     *   - `backupCodes` are SHA-256 hashes; each works once.
     *   - `failures` / `lockedUntil` stop guessing, like passwordChangeGuard.
     */
    twoStep: {
      enabled: { type: Boolean, default: false },
      enabledAt: Date,
      secret: { type: String, select: false },
      pendingSecret: { type: String, select: false },
      pendingCreatedAt: Date,
      lastUsedStep: Number,
      backupCodes: {
        type: [{ hash: String, usedAt: Date, _id: false }],
        select: false,
      },
      failures: { type: Number, default: 0 },
      lockedUntil: Date,
    },
    /**
     * Set once, by the internal account-deleted call from user-service. The
     * email is scrubbed to a non-routable placeholder at the same moment, so the
     * real address is free to sign up again; every sign-in path also checks this
     * field so a stale refresh token or Google id can never revive the row.
     */
    deletedAt: Date,
    isActive: {
      type: Boolean,
      default: true,
    },
    lastLoginAt: Date,
    // Admin console "Ban account" (AD-3). isActive goes false with it; unban
    // puts both back. Kept apart from deletion (deletedAt).
    bannedAt: Date,
    banReason: { type: String, trim: true, maxlength: 500 },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        delete ret.password;
        delete ret.googleId;
        delete ret.previousPasswordHash;
        delete ret.passwordChangeGuard;
        delete ret.twoStep;
        delete ret.consents;
        return ret;
      },
    },
  }
);

userSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: 'string' } } }
);

userSchema.pre('save', async function hashPassword(next) {
  if (!this.isModified('password') || !this.password) return next();

  /**
   * A password that arrives already hashed is left alone.
   *
   * Registration hashes at the moment the details are parked in
   * `pendingRegistration`, so by the time the account is actually created the
   * value is a bcrypt digest. Hashing it again would produce a hash of a hash,
   * and the user's real password would never match.
   *
   * Set via `user.$locals.passwordAlreadyHashed = true` — a per-document flag
   * that cannot be reached from request input, unlike a schema field.
   */
  if (this.$locals.passwordAlreadyHashed) return next();

  this.password = await bcrypt.hash(this.password, env.bcryptRounds);
  return next();
});

userSchema.methods.comparePassword = function comparePassword(candidate) {
  if (!this.password) return Promise.resolve(false);
  return bcrypt.compare(candidate, this.password);
};

userSchema.methods.hasPassword = function hasPassword() {
  return Boolean(this.password);
};

/**
 * Needs `.select('+password +previousPasswordHash')` on the query, like
 * comparePassword. False when there is no previous password to compare with.
 */
userSchema.methods.matchesPreviousPassword = function matchesPreviousPassword(candidate) {
  if (!this.previousPasswordHash) return Promise.resolve(false);
  return bcrypt.compare(candidate, this.previousPasswordHash);
};

/**
 * The one way a password is replaced after the account exists — used by both
 * change and reset, so neither can forget to remember the outgoing hash.
 *
 * The current hash (if any) moves to `previousPasswordHash` before the new
 * plaintext is assigned; the pre-save hook then hashes the new value. Requires
 * `+password` to have been selected — without it the outgoing hash is unknown
 * and the stored previous one is left as it was rather than wiped.
 */
userSchema.methods.setPassword = function setPassword(plain) {
  if (this.password) this.previousPasswordHash = this.password;
  this.password = plain;
  this.passwordChangedAt = new Date();
  // A new password ends any lock on guessing the old one.
  this.passwordChangeGuard = { failures: 0 };
};

userSchema.methods.isDeleted = function isDeleted() {
  return Boolean(this.deletedAt);
};

export const User = mongoose.model('User', userSchema);
