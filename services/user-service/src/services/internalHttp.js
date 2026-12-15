import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * One service-to-service call, carrying INTERNAL_API_KEY.
 *
 * **Never throws.** It answers with what happened and leaves the decision to
 * the caller, because the same failure means opposite things in different
 * places: a missing hidden-hotspot count on Privacy & safety is a dash (fail
 * soft), while a missing deletion-blocker check is a 503 (fail closed — the
 * contract's rule for safety checks). Throwing here would make every caller
 * write a try/catch just to get back to that decision.
 *
 *   { ok: true,  status, data }                   2xx
 *   { ok: false, status, data, message }          the service answered non-2xx
 *   { ok: false, status: null, reason }           unreachable / timed out /
 *                                                 not configured
 *
 * `data` is the response body's `data` (the envelope every service here uses);
 * on a non-2xx it is the body's `details`, so a 409 with a blockers payload
 * survives the trip.
 */
export const callInternal = async ({ service, baseUrl, path, method = 'GET', body, timeoutMs }) => {
  if (!baseUrl || !env.internalApiKey) {
    logger.warn(`${service} not configured (URL or INTERNAL_API_KEY missing); ${method} ${path} skipped`);
    return { ok: false, status: null, reason: 'not_configured' };
  }

  try {
    const response = await fetch(`${baseUrl}${env.apiPrefix}${path}`, {
      method,
      headers: {
        'x-internal-key': env.internalApiKey,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      logger.warn(`${service} returned ${response.status} for ${method} ${path}`);
      return {
        ok: false,
        status: response.status,
        data: parsed?.details ?? null,
        message: parsed?.message ?? null,
      };
    }

    return { ok: true, status: response.status, data: parsed?.data ?? null };
  } catch (error) {
    logger.warn(`Could not reach ${service} for ${method} ${path}:`, error.message);
    return { ok: false, status: null, reason: error.name === 'TimeoutError' ? 'timeout' : error.message };
  }
};
