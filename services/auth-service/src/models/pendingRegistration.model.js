import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';

import { env } from '../config/env.js';

/**
 * Registrations that have been submitted but not yet proven.
 *
 * `POST /auth/register` no longer creates an account — it parks the details here
 * and emails a code. The account is only created once that code comes back to
 * `POST /auth/otp/verify` with `purpose=register`. Until then nothing exists in
 * `users`, so an unverified address cannot log in, cannot be found by search,
 * and cannot receive a password reset.
 *
 * The password is stored **already bcrypt-hashed**, never in the clear. This
 * collection is shorter-lived and less guarded than `users`, so a plaintext
 * password sitting here would be the weakest link in the system — and the reason
 * to hash at rest does not go away just because the row is temporary.
 *
 * Rows expire on their own via a TTL index. An abandoned registration should not
 * hold an email address hostage forever.
 */
const pendingRegistrationSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    // Already hashed by stagePassword below. The User model's own pre-save hook
    // is bypassed when this value is transferred, or it would be hashed twice.
    passwordHash: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    // How many codes have been requested for this registration. The OTP service
    // throttles separately; this is here so an abandoned-then-resumed signup can
    // be told apart from a fresh one when reading the collection.
    attempts: {
      type: Number,
      default: 0,
    },
    // The terms box on the register screen, when it was ticked. Applied to the
    // account when it is created, if these are still the versions in force —
    // otherwise the account simply sees the Terms & Consent screen.
    consent: {
      termsVersion: String,
      privacyVersion: String,
      marketingOptIn: Boolean,
    },
  },
  { timestamps: true }
);

// Mongo removes the row once it expires, so no cleanup job is needed. The TTL
// monitor runs roughly once a minute, meaning a row can outlive expiresAt by up
// to that long — which is why the read paths check expiresAt themselves rather
// than trusting the row's existence.
pendingRegistrationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const hashPassword = (password) => bcrypt.hash(password, env.bcryptRounds);

/**
 * Parks a registration, replacing any earlier attempt for the same address.
 *
 * Upsert rather than insert: someone who mistyped their password and started
 * over should end up with the newer one, not a duplicate-key error.
 */
export const stageRegistration = async ({ email, password, consent = null }) => {
  const passwordHash = await hashPassword(password);

  return PendingRegistration.findOneAndUpdate(
    { email },
    {
      $set: {
        email,
        passwordHash,
        expiresAt: new Date(Date.now() + env.pendingRegistration.ttlSeconds * 1000),
        // A restarted signup replaces the earlier answer, including "not ticked".
        ...(consent ? { consent } : {}),
      },
      ...(consent ? {} : { $unset: { consent: 1 } }),
      $inc: { attempts: 1 },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
};

/** Live row for this address, or null if there is none or it has lapsed. */
export const findLivePendingRegistration = (email) =>
  PendingRegistration.findOne({ email, expiresAt: { $gt: new Date() } });

export const PendingRegistration = mongoose.model(
  'PendingRegistration',
  pendingRegistrationSchema
);
