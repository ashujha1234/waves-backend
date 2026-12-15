import crypto from 'node:crypto';

/**
 * Authenticator-app codes (TOTP, RFC 6238) — the same 6 digits Google
 * Authenticator, Microsoft Authenticator and Authy show.
 *
 * Written here rather than pulled from npm because it is forty lines of
 * standard HMAC and the defaults every authenticator app expects are fixed:
 * SHA-1, 6 digits, 30-second steps. Nothing is sent anywhere — the app and this
 * server compute the same number from the shared secret and the clock.
 */

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const base32Encode = (buffer) => {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
};

export const base32Decode = (input) => {
  const clean = input.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

/** 160 random bits, the size RFC 4226 recommends for SHA-1. */
export const generateTotpSecret = () => base32Encode(crypto.randomBytes(20));

const currentStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);

const codeForStep = (secret, step) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
};

/**
 * The time step the code belongs to, or null when it matches none.
 *
 * One step either side is accepted so a phone clock a few seconds off, or a
 * code typed just as it rolled over, still works. The step is returned (not a
 * boolean) so the caller can refuse a code that was already used.
 */
export const matchTotpStep = (secret, code, now = Date.now()) => {
  const step = currentStep(now);
  const given = Buffer.from(String(code));
  for (const candidate of [step, step - 1, step + 1]) {
    const expected = Buffer.from(codeForStep(secret, candidate));
    if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) {
      return candidate;
    }
  }
  return null;
};

/**
 * The link an authenticator app understands. Opening it on the same phone adds
 * the account directly; shown as a QR code it can be scanned from another
 * device.
 */
export const totpUri = ({ secret, issuer, accountName }) => {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
};
