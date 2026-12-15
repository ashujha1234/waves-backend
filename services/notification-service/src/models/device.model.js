import mongoose from 'mongoose';

/**
 * A phone this service may push to.
 *
 * The app registers its FCM token after login (and again whenever Firebase
 * hands it a new one), and on iOS also its PushKit VoIP token, which is what
 * rings a phone for a call with the app closed. A token belongs to one account
 * at a time: logging in as someone else on the same phone moves it.
 */
export const DEVICE_PLATFORMS = ['android', 'ios'];
// fcm: Firebase Cloud Messaging (both platforms). apns_voip: iOS PushKit, calls only.
export const DEVICE_PROVIDERS = ['fcm', 'apns_voip'];

const deviceSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    token: { type: String, required: true },
    platform: { type: String, enum: DEVICE_PLATFORMS, required: true },
    provider: { type: String, enum: DEVICE_PROVIDERS, default: 'fcm' },
    appVersion: { type: String, default: null },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

deviceSchema.index({ token: 1 }, { unique: true });
deviceSchema.index({ userId: 1 });
// The app re-registers on every launch, so lastSeenAt is "last opened". 270 days
// untouched is when FCM itself expires a token — drop the row then, not sooner,
// so someone who comes back after months can still be reached.
deviceSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: 270 * 24 * 3600 });

export const Device = mongoose.model('Device', deviceSchema);
