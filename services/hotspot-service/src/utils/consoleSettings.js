import { env } from '../config/env.js';
import { logger } from './logger.js';

/**
 * Console settings this service applies (AD-6), read from auth-service
 * GET /internal/settings and cached for a minute.
 *
 *   holdHours        -> how long after a hotspot ends the host's money is held
 *                       (was PAYOUT_DELAY_HOURS only). New payments only: a
 *                       transfer already made keeps the date it was given.
 *   autoHoldOnReport -> hold the payout while a report is open (utils/reportHold.js).
 *
 * If auth-service cannot be reached, the last value read is kept, and before
 * the first read the .env values are used, so behaviour never jumps.
 */
const AUTH_URL = (process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:4001').replace(/\/+$/, '');
const TTL_MS = 60_000;

let cache = null;
let loadedAt = 0;
let inflight = null;

const defaults = () => ({ holdHours: env.hotspot.payoutDelayHours, autoHoldOnReport: true });

const load = async () => {
  if (!env.internalApiKey) return cache;
  try {
    const res = await fetch(`${AUTH_URL}${env.apiPrefix}/internal/settings`, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(4000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.data) {
      const d = json.data;
      cache = {
        holdHours: Number.isFinite(d.holdHours) ? d.holdHours : defaults().holdHours,
        autoHoldOnReport: typeof d.autoHoldOnReport === 'boolean' ? d.autoHoldOnReport : true,
      };
      loadedAt = Date.now();
    }
  } catch (error) {
    logger.warn(`Console settings not read (using last known): ${error.message}`);
  }
  return cache;
};

/** Fresh enough settings (awaits a read when the cache is old). */
export const consoleSettings = async () => {
  if (!cache || Date.now() - loadedAt > TTL_MS) {
    inflight ??= load().finally(() => { inflight = null; });
    await inflight;
  }
  return cache ?? defaults();
};

/** Last known value, no waiting (for sync code paths); refreshes in the background. */
export const consoleSettingsNow = () => {
  if (!cache || Date.now() - loadedAt > TTL_MS) {
    inflight ??= load().finally(() => { inflight = null; });
  }
  return cache ?? defaults();
};

export const payoutDelayHours = () => consoleSettingsNow().holdHours;

// Kept fresh in the background, so sync readers (payoutDelayHours()) never
// lag a request behind a change made in the console.
load();
setInterval(load, TTL_MS).unref?.();

/** Tests / after a settings change: read again on next use. */
export const forgetConsoleSettings = () => { loadedAt = 0; };
