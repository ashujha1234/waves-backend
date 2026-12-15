import mongoose from 'mongoose';

/**
 * The Work email badge (BE-5). A badge proves one thing: the holder could read
 * mail at a domain when they last checked. The company name on the card stays
 * self-declared.
 *
 * Three collections, each doing one job:
 *
 * - `WorkEmail` — an address proven by a code, and which account holds it. One
 *   account per address (unique), which is what makes "this address is already
 *   verified on another account" and "move the badge here" possible.
 * - `WorkEmailCode` — the one code in flight per user, plus that user's lockout.
 *   A new code replaces the old one; the lockout survives a new code, so asking
 *   for another code is not a way round five wrong guesses.
 * - `WorkEmailSend` — one row per mail sent, kept a day, for the daily limits.
 */

// Same rules as the app (work_email_service.dart).
export const WORK_EMAIL_RULES = Object.freeze({
  codeLength: 6,
  codeLifetimeMs: 10 * 60 * 1000,
  triesPerCode: 5,
  lockoutMs: 15 * 60 * 1000,
  resendAfterMs: 60 * 1000,
  maxCodesPerUserPerDay: 10,
  maxCodesPerAddressPerDay: 5,
  // Yearly re-check: a badge older than this shows as expired.
  validForMs: 365 * 24 * 60 * 60 * 1000,
  // A right code for an address held elsewhere allows a move for this long.
  moveWindowMs: 10 * 60 * 1000,
});

/** Personal mailboxes anyone can open — they can't prove an employer. Same list as the app. */
export const FREE_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'outlook.com',
  'outlook.in',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'rediffmail.com',
  'zoho.com',
]);

export const domainOf = (email) => {
  const at = String(email).lastIndexOf('@');
  return at < 0 ? '' : String(email).slice(at + 1).trim().toLowerCase();
};

/**
 * The app's text check between the address's domain and the typed company:
 * "anshul@zerodha.com" fits "Zerodha", "anshul@infosys.com" doesn't. No company
 * directory behind it. Either side empty counts as a fit.
 */
export const domainFitsCompany = (email, company) => {
  const norm = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const label = norm(domainOf(email).split('.')[0]);
  const name = norm(company);
  if (!label || !name) return true;
  return name.includes(label) || label.includes(name);
};

const workEmailSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, unique: true },
    domain: { type: String, required: true, lowercase: true },
    userId: { type: String, required: true, index: true },
    verifiedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

const workEmailCodeSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    email: { type: String, lowercase: true, default: null },
    // HMAC of the code, never the code itself.
    codeHash: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    wrongTries: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lastSentAt: { type: Date, default: null },
    // Set when a right code was entered for an address another account holds.
    provenEmail: { type: String, default: null },
    provenAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const workEmailSendSchema = new mongoose.Schema({
  userId: { type: String, required: true },
  email: { type: String, required: true, lowercase: true },
  // Rows clear themselves after a day and a bit; the limits look back 24 hours.
  createdAt: { type: Date, default: Date.now, expires: 26 * 60 * 60 },
});
workEmailSendSchema.index({ userId: 1, createdAt: -1 });
workEmailSendSchema.index({ email: 1, createdAt: -1 });

export const WorkEmail = mongoose.model('WorkEmail', workEmailSchema);
export const WorkEmailCode = mongoose.model('WorkEmailCode', workEmailCodeSchema);
export const WorkEmailSend = mongoose.model('WorkEmailSend', workEmailSendSchema);
