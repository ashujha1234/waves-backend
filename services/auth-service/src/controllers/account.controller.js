import { env } from '../config/env.js';
import { User } from '../models/user.model.js';
import { verifyFirebasePhoneToken } from '../services/firebasePhone.service.js';
import { notify } from '../services/notification.client.js';
import { applyConsent, consentVersionsCurrent, consentView } from '../services/session.service.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  consentVersionOutdated,
  phoneNotSet,
  phoneSameAsCurrent,
  phoneTaken,
} from '../utils/errors.js';
import { loadSignedInUser } from './auth.controller.js';

/**
 * Terms & Consent, and the phone number on the account.
 */

// --- terms & consent --------------------------------------------------------

/**
 * "Agree and continue" on the Terms & Consent screen. Records the versions in
 * force and the optional "Send me updates about hotspots near me" box.
 * Calling it again (a new Terms version) simply records the newer agreement.
 */
export const acceptConsent = asyncHandler(async (req, res) => {
  const { termsVersion, privacyVersion, marketingOptIn } = req.body;

  if (!consentVersionsCurrent({ termsVersion, privacyVersion })) {
    throw consentVersionOutdated(env.consent.termsVersion, env.consent.privacyVersion);
  }

  const user = await loadSignedInUser(req.user.id);
  applyConsent(user, { marketingOptIn });
  await user.save({ validateBeforeSave: false });

  res.status(200).json({ success: true, message: 'Thanks for agreeing.', data: consentView(user) });
});

/** The marketing box on its own, later — e.g. a toggle in notification settings. */
export const updateMarketingConsent = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id);

  user.set('consents.marketingOptIn', req.body.marketingOptIn);
  user.set('consents.marketingUpdatedAt', new Date());
  await user.save({ validateBeforeSave: false });

  res.status(200).json({ success: true, data: consentView(user) });
});

// --- phone ------------------------------------------------------------------

const phoneBody = (user) => ({
  phone: user.phone ?? null,
  phoneVerifiedAt: user.phoneVerifiedAt ?? null,
});

/**
 * Add or change the phone number. The app proves the number with Firebase
 * Phone Auth first and sends the Firebase ID token; the number is read from
 * that token, never taken from the request body.
 */
export const setPhone = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id);
  const phone = await verifyFirebasePhoneToken(req.body.idToken);

  if (user.phone === phone) throw phoneSameAsCurrent();
  if (await User.exists({ phone, _id: { $ne: user._id }, deletedAt: { $exists: false } })) {
    throw phoneTaken();
  }

  user.phone = phone;
  user.phoneVerifiedAt = new Date();
  try {
    await user.save({ validateBeforeSave: false });
  } catch (error) {
    // Another account claimed it between the check and the save.
    if (error?.code === 11000) throw phoneTaken();
    throw error;
  }

  // Critical type. Only the last digits — the bell row is not the place for
  // the full number.
  notify({
    userId: user._id,
    type: 'security.phone_changed',
    preview: `Your phone number was changed to one ending ${phone.slice(-4)}`,
  });

  res.status(200).json({ success: true, message: 'Phone number updated.', data: phoneBody(user) });
});

export const removePhone = asyncHandler(async (req, res) => {
  const user = await loadSignedInUser(req.user.id);
  if (!user.phone) throw phoneNotSet();

  await User.updateOne({ _id: user._id }, { $unset: { phone: 1, phoneVerifiedAt: 1 } });

  notify({ userId: user._id, type: 'security.phone_changed', preview: 'Your phone number was removed' });

  res.status(200).json({
    success: true,
    message: 'Phone number removed.',
    data: { phone: null, phoneVerifiedAt: null },
  });
});
