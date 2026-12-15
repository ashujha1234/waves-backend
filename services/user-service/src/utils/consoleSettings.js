import { env } from '../config/env.js';
import { FREE_MAIL_DOMAINS, WORK_EMAIL_RULES } from '../models/workEmail.model.js';
import { logger } from './logger.js';

/**
 * Console settings this service applies (AD-12, Settings → Card verification
 * and the free-mail blocklist), read from auth-service GET /internal/settings
 * and cached for 15 seconds.
 *
 *   orgThreshold     -> people before a company page goes live
 *   subdomainsCount  -> team.zerodha.com counts toward zerodha.com
 *   lookalikes       -> blocked (no codes) | flagged (console only) | allowed
 *   recheckMonths    -> how long a new work-email check lasts
 *   codeMinutes, triesPerCode, codesPerDay (per address)
 *   freeMailDomains  -> personal mailboxes refused on send / verify
 *
 * If auth-service cannot be reached the last value read is kept; before the
 * first read the old fixed rules are used, so behaviour never jumps.
 */
const TTL_MS = 15_000;

export const defaultCardSettings = () => ({
  orgThreshold: 3,
  subdomainsCount: false,
  lookalikes: 'flagged',
  recheckMonths: 12,
  codeMinutes: WORK_EMAIL_RULES.codeLifetimeMs / 60_000,
  triesPerCode: WORK_EMAIL_RULES.triesPerCode,
  codesPerDay: WORK_EMAIL_RULES.maxCodesPerAddressPerDay,
  freeMailDomains: new Set(FREE_MAIL_DOMAINS),
});

let cache = null;
let loadedAt = 0;
let inflight = null;

const pick = (d, key, ok) => (ok(d[key]) ? d[key] : defaultCardSettings()[key]);
const int = (v) => Number.isInteger(v) && v > 0;

const load = async () => {
  if (!env.internalApiKey) return cache;
  try {
    const res = await fetch(`${env.authService.url}${env.apiPrefix}/internal/settings`, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(4000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.data) {
      const d = json.data;
      cache = {
        orgThreshold: pick(d, 'orgThreshold', int),
        subdomainsCount: pick(d, 'subdomainsCount', (v) => typeof v === 'boolean'),
        lookalikes: pick(d, 'lookalikes', (v) => ['blocked', 'flagged', 'allowed'].includes(v)),
        recheckMonths: pick(d, 'recheckMonths', int),
        codeMinutes: pick(d, 'codeMinutes', int),
        triesPerCode: pick(d, 'triesPerCode', int),
        codesPerDay: pick(d, 'codesPerDay', int),
        freeMailDomains: Array.isArray(d.freeMailDomains) ? new Set(d.freeMailDomains.map((x) => String(x).toLowerCase())) : new Set(FREE_MAIL_DOMAINS),
      };
      loadedAt = Date.now();
    }
  } catch (error) {
    logger.warn(`Console settings not read (using last known): ${error.message}`);
  }
  return cache;
};

/** Fresh enough settings (awaits a read when the cache is old). */
export const cardSettings = async () => {
  if (!cache || Date.now() - loadedAt > TTL_MS) {
    inflight ??= load().finally(() => {
      inflight = null;
    });
    await inflight;
  }
  return cache ?? defaultCardSettings();
};

/** Tests / after a settings change: read again on next use. */
export const forgetCardSettings = () => {
  loadedAt = 0;
};
