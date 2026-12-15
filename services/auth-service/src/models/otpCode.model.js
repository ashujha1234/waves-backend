import mongoose from 'mongoose';

/**
 * `email_change` is issued only by POST /auth/email/change (to the NEW address)
 * and spent only by POST /auth/email/change/verify. It is deliberately left out
 * of PUBLIC_OTP_PURPOSES, which is all the /auth/otp/* validators accept —
 * otherwise /auth/otp/verify would happily turn an email-change code into a
 * login.
 */
export const PUBLIC_OTP_PURPOSES = ['login', 'password_reset', 'register'];
// `two_step` is the "Email me a code instead" fallback at the two-step sign-in
// step — spent only by POST /auth/2fa/verify, so it is not public either.
export const OTP_PURPOSES = [...PUBLIC_OTP_PURPOSES, 'email_change', 'two_step'];

const otpCodeSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    // The code itself is never stored. Only its bcrypt hash, so a database dump
    // does not hand out live login codes.
    codeHash: {
      type: String,
      required: true,
    },
    purpose: {
      type: String,
      enum: OTP_PURPOSES,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    consumedAt: Date,
  },
  { timestamps: true }
);

otpCodeSchema.index({ email: 1, purpose: 1, consumedAt: 1 });

// Mongo removes the document once it expires. Codes are short-lived by design,
// so the collection stays small without a cleanup job.
otpCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OtpCode = mongoose.model('OtpCode', otpCodeSchema);
