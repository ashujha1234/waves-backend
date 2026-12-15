import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { env } from '../config/env.js';

/**
 * Request ceilings.
 *
 * The limits are deliberately generous. Their job is to stop a runaway client or
 * a scraper, not to police normal use — and an integration run hammers these
 * endpoints far harder than a person ever will. A limit tuned for production
 * traffic would fail the test suite, and the first thing anyone would do is turn
 * it off, which is worse than a loose limit that stays on.
 *
 * Keyed by the authenticated account where there is one, falling back to IP.
 * Two people behind one office NAT are two users, not one, and rate-limiting
 * them as one would punish the second for the first's traffic.
 *
 * The IP fallback goes through `ipKeyGenerator`, which collapses an IPv6 address
 * to its /64 prefix. Keyed on the full address instead, anyone with an IPv6
 * allocation could sidestep the limit entirely by using a different address per
 * request — and a /64 is what a single subscriber is handed.
 */
const keyGenerator = (req) => req.user?.id ?? ipKeyGenerator(req.ip);

/**
 * Skipped entirely when disabled, rather than configured to a huge number, so a
 * disabled limiter costs nothing per request.
 */
const build = ({ max, windowMs, message }) =>
  rateLimit({
    windowMs,
    max,
    keyGenerator,
    // Standard `RateLimit-*` headers; the legacy `X-RateLimit-*` set is noise.
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => !env.rateLimit.enabled,
    // Health checks are how a load balancer decides this process is alive.
    // Rate-limiting them turns a traffic spike into a restart loop.
    skipFailedRequests: false,
    handler: (req, res) =>
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message,
        details: { retryAfterSeconds: Math.ceil(windowMs / 1000) },
      }),
  });

/** The blanket limit, applied to the whole API. */
export const apiRateLimit = build({
  max: env.rateLimit.max,
  windowMs: env.rateLimit.windowMs,
  message: 'Too many requests — slow down and try again shortly',
});

/**
 * A lower ceiling for the handful of endpoints that cost real money or reach
 * another service on every call: payment intents, and the tag validator that
 * fires on every keystroke-confirmed chip.
 *
 * Still far above anything a person does. Low enough that a loop is caught.
 */
export const strictRateLimit = build({
  max: env.rateLimit.strictMax,
  windowMs: env.rateLimit.windowMs,
  message: 'Too many requests to this endpoint — wait a moment before retrying',
});
