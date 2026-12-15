import mongoose from 'mongoose';

const refreshTokenSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    token: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    revokedAt: Date,
    // Minted by the admin console sign-in (AD-1): a refresh keeps the console
    // claims; a normal app session never gets them.
    console: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Mongo drops the document once it expires, so revoked/stale tokens do not pile up.
refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshToken = mongoose.model('RefreshToken', refreshTokenSchema);
