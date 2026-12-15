import { env } from '../config/env.js';
import { OtpCode } from '../models/otpCode.model.js';
import {
  otpAttemptsExhausted,
  otpExpired,
  otpIncorrect,
  otpRateLimited,
} from '../utils/errors.js';
import { sendOtpMail } from '../utils/mailer.js';
import { generateOtp, hashOtp, verifyOtp } from '../utils/otp.js';

/**
 * Issues a code and mails it.
 *
 * Any previously outstanding code for the same email+purpose is burned first, so
 * only the newest code in the user's inbox can ever work. Without that, "Resend"
 * would leave several valid codes alive at once and multiply the guess surface.
 */
export const issueOtp = async (email, purpose) => {
  const since = new Date(Date.now() - env.otp.requestWindowSeconds * 1000);
  const recent = await OtpCode.find({ email, purpose, createdAt: { $gte: since } })
    .sort({ createdAt: 1 })
    .select('createdAt')
    .lean();

  if (recent.length >= env.otp.maxRequestsPerWindow) {
    // The window slides, so the cooldown ends when the oldest request in it
    // falls out — not at some fixed interval. Telling the client the real number
    // is what lets it run a countdown instead of guessing.
    const freeAt = recent[0].createdAt.getTime() + env.otp.requestWindowSeconds * 1000;
    throw otpRateLimited(Math.max(Math.ceil((freeAt - Date.now()) / 1000), 1));
  }

  await OtpCode.updateMany(
    { email, purpose, consumedAt: { $exists: false } },
    { $set: { consumedAt: new Date() } }
  );

  const code = generateOtp();

  await OtpCode.create({
    email,
    purpose,
    codeHash: await hashOtp(code),
    expiresAt: new Date(Date.now() + env.otp.ttlSeconds * 1000),
  });

  await sendOtpMail({ to: email, code, purpose, ttlSeconds: env.otp.ttlSeconds });
  return code;
};

/**
 * Consumes a code. Throws on every failure path; returns nothing on success.
 *
 * Attempts are counted on the stored document rather than in memory so the limit
 * survives a restart and applies across every process behind the load balancer.
 */
export const consumeOtp = async (email, purpose, code) => {
  const record = await OtpCode.findOne({
    email,
    purpose,
    consumedAt: { $exists: false },
  }).sort({ createdAt: -1 });

  // No code, already used, or aged out — one message for all three. See
  // otpExpired() in utils/errors.js for why they are deliberately not split.
  if (!record || record.expiresAt.getTime() < Date.now()) throw otpExpired();

  if (record.attempts >= env.otp.maxAttempts) {
    record.consumedAt = new Date();
    await record.save();
    throw otpAttemptsExhausted(429);
  }

  const matches = await verifyOtp(code, record.codeHash);

  if (!matches) {
    record.attempts += 1;
    // Burn the code on the last allowed miss so the attacker does not get a
    // free extra guess on the next request.
    if (record.attempts >= env.otp.maxAttempts) record.consumedAt = new Date();
    await record.save();

    const remaining = Math.max(env.otp.maxAttempts - record.attempts, 0);
    throw remaining > 0 ? otpIncorrect(remaining) : otpAttemptsExhausted(400);
  }

  record.consumedAt = new Date();
  await record.save();
};
