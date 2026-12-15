import { ApiError } from './ApiError.js';
import { logger } from './logger.js';

/**
 * IFSC → bank and branch, for the Bank account screen's "HDFC Bank · Rohini
 * Sector 9" card and the bank name on every payout account afterwards.
 *
 * Source: Razorpay's public IFSC service (https://ifsc.razorpay.com/<IFSC>) — no
 * key, answers 404 for an IFSC that does not exist. Proxied rather than called
 * from the app so the bank name we store is the one the lookup returned, and so
 * the app has one API to call.
 *
 * Branch data changes rarely, so answers are cached in memory for a day; a
 * "not found" is cached too, for an hour, so a host retyping does not hammer it.
 */
const BASE = 'https://ifsc.razorpay.com';
const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5000;

const cache = new Map();

export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const toBranch = (json) => ({
  ifsc: json.IFSC,
  bank: json.BANK ?? null,
  bankCode: json.BANKCODE ?? null,
  branch: json.BRANCH ?? null,
  address: json.ADDRESS ?? null,
  city: json.CITY ?? null,
  district: json.DISTRICT ?? null,
  state: json.STATE ?? null,
});

/**
 * The branch, or null when the IFSC does not exist. Throws 503 when the lookup
 * service cannot be reached — the caller decides whether that blocks.
 */
export const lookupIfsc = async (raw) => {
  const ifsc = String(raw ?? '').trim().toUpperCase();
  if (!IFSC_PATTERN.test(ifsc)) return null;

  const hit = cache.get(ifsc);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  let res;
  try {
    res = await fetch(`${BASE}/${ifsc}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    logger.warn(`IFSC lookup for ${ifsc} failed: ${error.message}`);
    throw new ApiError(503, "Couldn't check the IFSC right now — try again", { reason: 'lookup_unavailable' });
  }

  if (res.status === 404) {
    cache.set(ifsc, { value: null, expiresAt: Date.now() + MISSING_TTL_MS });
    return null;
  }
  if (!res.ok) {
    logger.warn(`IFSC lookup for ${ifsc} answered ${res.status}`);
    throw new ApiError(503, "Couldn't check the IFSC right now — try again", { reason: 'lookup_unavailable' });
  }

  const value = toBranch(await res.json());
  cache.set(ifsc, { value, expiresAt: Date.now() + FOUND_TTL_MS });
  return value;
};

/** For onboarding: the branch if it can be found, null if not — never throws for an outage. */
export const tryLookupIfsc = async (ifsc) => {
  try {
    return { branch: await lookupIfsc(ifsc), checked: true };
  } catch {
    return { branch: null, checked: false };
  }
};
