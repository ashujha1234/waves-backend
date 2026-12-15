/**
 * Console settings (AD-2) — Settings screen: General, Card verification,
 * Payments, Notifications.
 *
 * Defaults = what the backend does TODAY (read from the code / .env), so
 * saving the page unchanged changes nothing.
 *
 * `applied: false` means the service that owns the rule still uses its own
 * fixed value; the console shows the setting but it has no effect yet. Each
 * one is switched on in the AD step that owns it (and flipped to true here),
 * so app behaviour never changes silently:
 *   - card verification → AD-12 (organisations / work email): applied except
 *     codeDigits (the app's code box is fixed at 6), badgeText (the app writes
 *     its own badge text) and reminderDays (no reminder job yet)
 *   - payments          → AD-6
 *   - notifications     → AD-15
 */
export const SETTING_TABS = ['general', 'card_verification', 'payments', 'notifications'];

export const SETTINGS = [
  // --- General
  { key: 'minimumAge', tab: 'general', label: 'Minimum age', type: 'int', min: 13, max: 21, unit: 'years', default: 18 },
  { key: 'supportEmail', tab: 'general', label: 'Support email', type: 'email', default: 'support@chum.app' },
  { key: 'timeZone', tab: 'general', label: 'Time zone', type: 'enum', options: ['Asia/Kolkata'], default: 'Asia/Kolkata' },
  { key: 'reportsBeforeReview', tab: 'general', label: 'Reports before a hotspot goes to review', type: 'int', min: 1, max: 20, default: 3 },

  // --- Card verification (design: Card verification tab)
  { key: 'orgThreshold', tab: 'card_verification', label: 'People needed before an organisation page appears', type: 'int', min: 1, max: 50, default: 3, applied: true },
  { key: 'subdomainsCount', tab: 'card_verification', label: 'Subdomains count as the company', type: 'bool', default: false, applied: true }, // AD-12: off = today (each subdomain its own page)
  { key: 'lookalikes', tab: 'card_verification', label: 'Lookalike domains', type: 'enum', options: ['blocked', 'flagged', 'allowed'], default: 'flagged', applied: true }, // AD-12: flagged = shown in the console only; blocked = no codes
  { key: 'badgeText', tab: 'card_verification', label: 'Work email badge text', type: 'text', maxLength: 60, mustContain: '{domain}', default: 'Work email · {domain}' },
  { key: 'recheckMonths', tab: 'card_verification', label: 'Work email re-check', type: 'int', min: 1, max: 36, unit: 'months', default: 12, applied: true },
  { key: 'reminderDays', tab: 'card_verification', label: 'Reminder before expiry', type: 'int', min: 1, max: 90, unit: 'days', default: 30 },
  { key: 'codeDigits', tab: 'card_verification', label: 'Code length', type: 'int', min: 4, max: 8, unit: 'digits', default: 6 },
  { key: 'codeMinutes', tab: 'card_verification', label: 'Code expiry', type: 'int', min: 2, max: 60, unit: 'minutes', default: 10, applied: true },
  { key: 'triesPerCode', tab: 'card_verification', label: 'Tries per code', type: 'int', min: 1, max: 10, default: 5, applied: true },
  { key: 'codesPerDay', tab: 'card_verification', label: 'Codes per day', type: 'int', min: 1, max: 20, default: 5, applied: true }, // per address; per account = max(10, 2x)

  // --- Payments (PAYOUT_DELAY_HOURS=24, PLATFORM_FEE_PERCENT=0 in hotspot-service today)
  { key: 'holdHours', tab: 'payments', label: 'Hold after a hotspot ends', type: 'int', min: 0, max: 336, unit: 'hours', default: 24, applied: true }, // AD-6: new payments use it (hotspot-service reads it)
  { key: 'chumFeePercent', tab: 'payments', label: 'chum fee', type: 'number', min: 0, max: 30, unit: '%', default: 0 },
  { key: 'autoHoldOnReport', tab: 'payments', label: 'Hold payments when reported', type: 'bool', default: true, applied: true }, // AD-6: utils/reportHold.js
  { key: 'payoutSchedule', tab: 'payments', label: 'Payout schedule', type: 'enum', options: ['daily', 'weekly'], default: 'daily' },

  // --- Notifications (to the console team)
  { key: 'notifyHighReports', tab: 'notifications', label: 'Email on high-severity reports', type: 'bool', default: true },
  { key: 'notifyOverdueVerification', tab: 'notifications', label: 'Email when a verification waits over 24h', type: 'bool', default: true },
  { key: 'notifyKycFailed', tab: 'notifications', label: 'Email when a host payout KYC fails', type: 'bool', default: true },
  { key: 'dailySummary', tab: 'notifications', label: 'Daily summary email', type: 'bool', default: false },
].map((s) => ({ applied: false, ...s }));

export const SETTINGS_BY_KEY = Object.fromEntries(SETTINGS.map((s) => [s.key, s]));

/** Free-mail blocklist default = user-service FREE_MAIL_DOMAINS today. */
export const DEFAULT_FREE_MAIL_DOMAINS = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'outlook.in',
  'hotmail.com', 'hotmail.co.uk', 'live.com', 'icloud.com', 'me.com', 'aol.com',
  'proton.me', 'protonmail.com', 'rediffmail.com', 'zoho.com',
];
// AD-12: user-service reads it (send code / verify).
export const FREE_MAIL_APPLIED = true;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const DOMAIN = /^(?=.{3,120}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/** Clean value or an error message. */
export const checkSetting = (def, raw) => {
  switch (def.type) {
    case 'int':
    case 'number': {
      const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
      if (typeof n !== 'number' || !Number.isFinite(n)) return { error: 'must be a number' };
      if (def.type === 'int' && !Number.isInteger(n)) return { error: 'must be a whole number' };
      if (n < def.min || n > def.max) return { error: `must be between ${def.min} and ${def.max}` };
      return { value: n };
    }
    case 'bool':
      return typeof raw === 'boolean' ? { value: raw } : { error: 'must be true or false' };
    case 'enum':
      return def.options.includes(raw) ? { value: raw } : { error: `must be one of: ${def.options.join(', ')}` };
    case 'email': {
      const v = String(raw ?? '').trim().toLowerCase();
      return EMAIL.test(v) ? { value: v } : { error: 'must be an email address' };
    }
    case 'text': {
      const v = String(raw ?? '').trim();
      if (!v) return { error: 'cannot be empty' };
      if (v.length > def.maxLength) return { error: `at most ${def.maxLength} characters` };
      if (def.mustContain && !v.includes(def.mustContain)) return { error: `must contain ${def.mustContain}` };
      return { value: v };
    }
    default:
      return { error: 'unknown setting' };
  }
};
