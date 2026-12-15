import dotenv from 'dotenv';

dotenv.config();

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || 'production', // unset = production; local .env says development
  port: toInt(process.env.PORT, 4003),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  mongo: {
    uri: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/waves_hotspot',
    maxPoolSize: toInt(process.env.MONGO_MAX_POOL_SIZE, 10),
    serverSelectionTimeoutMS: toInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 5000),
  },
  jwt: {
    // Verify only. auth-service signs; this service never does.
    accessSecret: process.env.JWT_ACCESS_SECRET,
    issuer: process.env.JWT_ISSUER || 'waves-auth-service',
  },
  // Interests, categories and profiles are owned by user-service. This service
  // reads them over HTTP and never touches that database.
  userService: {
    url: process.env.USER_SERVICE_URL || 'http://127.0.0.1:4002',
    timeoutMs: toInt(process.env.USER_SERVICE_TIMEOUT_MS, 5000),
    /**
     * The block / privacy lookups on join, request and invite (internal routes,
     * x-internal-key). Short, because they sit in front of a tap and fail open —
     * see services/userInternal.client.js.
     */
    internalTimeoutMs: toInt(process.env.USER_SERVICE_INTERNAL_TIMEOUT_MS, 3000),
    catalogCacheSeconds: toInt(process.env.CATALOG_CACHE_SECONDS, 300),
  },
  storage: {
    root: process.env.UPLOAD_ROOT || 'uploads',
    // local (default) or azure. See src/utils/blobStore.js.
    driver: (process.env.STORAGE_DRIVER || 'local').trim().toLowerCase(),
    azure: {
      connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
      publicContainer: process.env.AZURE_PUBLIC_CONTAINER || 'hotspot-media',
      privateContainer: process.env.AZURE_PRIVATE_CONTAINER || 'hotspot-private',
      // Optional CDN or custom domain in front of the public container.
      publicUrl: process.env.AZURE_PUBLIC_URL || '',
    },
    publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://localhost:3000',
    // "JPG, PNG or PDF · Max 10MB" on the cover upload box.
    maxCoverBytes: toInt(process.env.MAX_COVER_BYTES, 10 * 1024 * 1024),
    maxIconBytes: toInt(process.env.MAX_ICON_BYTES, 2 * 1024 * 1024),
    // Report screenshots (one file per upload, up to 5 per report).
    maxEvidenceBytes: toInt(process.env.MAX_EVIDENCE_BYTES, 10 * 1024 * 1024),
    /**
     * Shown for any requirement whose real icon has not been uploaded yet.
     *
     * A fallback at render time rather than a shared `iconKey` on every row: the
     * upload endpoint deletes the key it replaces, so pointing a hundred rows at
     * one file would mean the first real icon upload deleted the placeholder for
     * all the others.
     */
    defaultRequirementIcon:
      process.env.DEFAULT_REQUIREMENT_ICON || 'requirements/requirement-placeholder.svg',
  },
  hotspot: {
    maxSpotsCeiling: toInt(process.env.MAX_SPOTS_CEILING, 500),
    // How far ahead the trending list looks. Unlike a post, a hotspot has an end
    // date, so the window is about how far into the future is still "soon".
    trendingWindowDays: toInt(process.env.HOTSPOT_TRENDING_WINDOW_DAYS, 30),
    recommendedLimit: toInt(process.env.HOTSPOT_RECOMMENDED_LIMIT, 10),
    // Where the "Trending" badge starts. With the score being
    // log10(engagement) x urgency, 1.5 is roughly "a handful of joins on
    // something happening within a couple of days".
    trendingBadgeScore: Number(process.env.HOTSPOT_TRENDING_BADGE_SCORE ?? 1.5),
    /**
     * How many hotspots have to carry a custom tag before it is suggested to
     * everyone else.
     *
     * 3 rather than 1, because one host typing a phrase says nothing about
     * whether anybody else means the same thing by it; three unconnected hosts
     * reaching for it is weak evidence but real. Set to 0 to disable automatic
     * promotion entirely and require an admin for every tag.
     */
    tagApprovalThreshold: toInt(process.env.TAG_APPROVAL_THRESHOLD, 3),

    /**
     * The zone the create form's Date / Start time / End time are read in when
     * the client does not name one.
     *
     * The form sends wall-clock values — `2026-09-20`, `10:00AM` — and a wall
     * clock means nothing without a zone. `timezone` on the request is the real
     * answer and a travelling host should send it; this is the fallback for the
     * clients that do not, and it is deliberately a configured IANA name rather
     * than UTC. Defaulting to UTC would silently shift every Indian hotspot by
     * five and a half hours, which is worse than being explicitly wrong for the
     * one host who is abroad and did not say so.
     */
    defaultTimezone: process.env.HOTSPOT_DEFAULT_TIMEZONE ?? 'Asia/Kolkata',

    /**
     * How long an approved-but-unpaid seat is held before it goes back in the
     * pool.
     *
     * The effective window is `min(now + this, hotspot.startsAt)` — a hold that
     * outlives the match it is for makes no sense. Kept in the environment
     * because the right number comes from watching how long real people take.
     *
     * Six, because the design says six in two places and both are load-bearing
     * copy: "Complete payment within 6 hours" on Request Status, and "Expired —
     * 6 hour window passed" on the screen after it. The client does not hardcode
     * either string — `holdHours` is on the approval response — but a default
     * that disagreed with the mockups is a default that ships wrong.
     */
    paymentHoldHours: toInt(process.env.PAYMENT_HOLD_HOURS, 6),

    /**
     * The window somebody promoted off the waitlist gets to pay, in minutes.
     *
     * Shorter than an approval on purpose: other people are queued behind this
     * seat, so an offer nobody takes up has to move on quickly. Thirty because
     * Hotspot - Waitlist.png says "30 min to confirm". Clamped to kick-off like
     * every hold.
     */
    waitlistOfferMinutes: toInt(process.env.WAITLIST_OFFER_MINUTES, 30),

    /** How long before expiry the "your seat is about to go" nudge is sent. */
    holdReminderHours: toInt(process.env.HOLD_REMINDER_HOURS, 2),

    /**
     * How long after the hotspot ends the host's payout settles — the
     * "Payout settles to your account 24h after the hotspot ends" line.
     *
     * A figure the payments screen prints, so it belongs in configuration rather
     * than in copy: the real number comes from Razorpay's settlement cycle.
     */
    payoutDelayHours: toInt(process.env.PAYOUT_DELAY_HOURS, 24),

    /**
     * The floor between two payment chases to the same person.
     *
     * The design draws one Remind button with no cooldown on it, so the ceiling
     * has to live on the server: a host tapping "Remind all" three times in a
     * minute must not send three notifications. Shares `reminderSentAt` with the
     * automatic T−2h nudge on purpose — a manual chase and an automatic one
     * arriving minutes apart reads as a system that has lost count.
     */
    reminderCooldownHours: toInt(process.env.PAYMENT_REMINDER_COOLDOWN_HOURS, 6),

    /**
     * How close to kick-off "STARTS SOON" appears above the date.
     *
     * 48 rather than 24, because the eyebrow exists to make somebody decide, and
     * a hotspot they have to arrange a Saturday around needs more than a day's
     * notice to be worth flagging. Configuration rather than a constant for the
     * same reason as the hold window: the right number comes from watching when
     * people actually commit.
     */
    startsSoonHours: toInt(process.env.HOTSPOT_STARTS_SOON_HOURS, 48),

    /**
     * How early the door opens. Check-in is accepted from this many hours before
     * `startsAt` until `endsAt`, and refused outside that, so a pass can't be
     * spent the night before or the week after.
     */
    checkInOpensHoursBefore: toInt(process.env.HOTSPOT_CHECK_IN_OPENS_HOURS, 2),

    /**
     * The scheme the app registers, used for the deep links in share payloads,
     * calendar entries and entry passes.
     *
     * Read from the environment rather than hard-coded because it differs between
     * the store build and the internal one, and a link that opens the wrong build
     * on a tester's phone is a long afternoon.
     */
    deepLinkScheme: process.env.DEEP_LINK_SCHEME || 'chum',

    /**
     * Full refund up to this many hours before kick-off, nothing after.
     *
     * Deliberately tight: a seat freed an hour out can still go to someone in
     * the queue. Frozen onto each participant at payment time, so changing it
     * never rewrites terms somebody already accepted.
     */
    refundCutoffHours: toInt(process.env.REFUND_CUTOFF_HOURS, 1),

    /**
     * The "Refunds processing · within 24h" line on a cancelled hotspot.
     *
     * A promise made to sixteen people at once, so it is configuration rather
     * than copy: the real figure is Razorpay's refund SLA. The refund itself is requested
     * immediately — this is how long the money takes to land, not how long the
     * platform sits on it.
     */
    refundProcessingHours: toInt(process.env.REFUND_PROCESSING_HOURS, 24),

    /**
     * The "Expected by 16 Aug" estimate on the Refund Status screen: working days
     * (Mon–Fri) after the refund is sent. Razorpay quotes 5–7 working days for a
     * normal-speed refund, so the default is the pessimistic end — an estimate
     * that arrives early is fine, one that passes with no money is a support call.
     */
    refundExpectedWorkingDays: toInt(process.env.REFUND_EXPECTED_WORKING_DAYS, 7),

    /**
     * The cancel limit on the Cancel Hotspot screen: `cancelLimitCount`
     * cancellations that affected somebody, inside `cancelLimitWindowDays`, block
     * the host from publishing for `cancelBlockDays` after the one that tipped
     * it. `CANCEL_LIMIT_COUNT=0` turns the rule off.
     */
    cancelLimitCount: toInt(process.env.CANCEL_LIMIT_COUNT, 3),
    cancelLimitWindowDays: toInt(process.env.CANCEL_LIMIT_WINDOW_DAYS, 30),
    cancelBlockDays: toInt(process.env.CANCEL_BLOCK_DAYS, 14),
  },

  /**
   * How often the sweeper looks for lapsed holds.
   *
   * Reads are filtered for expiry as well, so this interval decides how quickly
   * rows are *tidied*, never whether a stale hold is visible. Set to 0 to
   * disable it — useful in tests, where the sweeper firing mid-assertion is
   * noise.
   */
  sweeper: {
    intervalSeconds: toInt(process.env.HOLD_SWEEP_INTERVAL_SECONDS, 300),
  },

  /**
   * "Starts in 2 hours" reminders (utils/startingSoon.js). Every interval,
   * published hotspots starting within leadMinutes get one reminder. 0 disables.
   */
  startingSoon: {
    intervalSeconds: toInt(process.env.STARTING_SOON_INTERVAL_SECONDS, 300),
    leadMinutes: toInt(process.env.STARTING_SOON_LEAD_MINUTES, 120),
  },

  /**
   * Retrying refunds the provider refused. Every interval, each failed refund at
   * least `minAgeMinutes` old is tried again, up to `maxAttempts` times by the
   * timer; after that only the host's retry (or support) sends it. 0 disables.
   */
  /**
   * Whether this process runs the background timers above (hold sweeper,
   * starting-soon reminders, refund retrier). They are in-process
   * `setInterval`s with no lock between instances, so with two or more
   * instances every reminder and refund retry would fire once per instance.
   * Run more than one instance → set HOTSPOT_TIMERS_ENABLED=false on all but one.
   */
  timersEnabled: process.env.HOTSPOT_TIMERS_ENABLED !== 'false',

  /**
   * Report payout hold retry (utils/reportHold.js): every interval, holds that
   * Razorpay did not confirm are tried again, and payments captured after a
   * report are held. 0 disables the timer (holds still happen on each report).
   */
  reportHold: {
    intervalSeconds: toInt(process.env.REPORT_HOLD_SWEEP_SECONDS, 600),
  },

  refundRetry: {
    intervalSeconds: toInt(process.env.REFUND_RETRY_INTERVAL_SECONDS, 900),
    maxAttempts: toInt(process.env.REFUND_RETRY_MAX_ATTEMPTS, 8),
    minAgeMinutes: toInt(process.env.REFUND_RETRY_MIN_AGE_MINUTES, 10),
  },
};


// notification-service. Emitting is fire-and-forget: a failure here must never
// fail the operation that triggered it — see services/notification.client.js.
env.notificationService = {
  url: process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:4005',
  timeoutMs: Number.parseInt(process.env.NOTIFICATION_SERVICE_TIMEOUT_MS, 10) || 3000,
};

// chat-service: each hotspot has a group chat (chat slice 8). Seat changes,
// edits, cancellation and host announcements are pushed to it, fire-and-forget
// — see services/chat.client.js.
env.chatService = {
  url: process.env.CHAT_SERVICE_URL || 'http://127.0.0.1:4006',
  timeoutMs: Number.parseInt(process.env.CHAT_SERVICE_TIMEOUT_MS, 10) || 3000,
};

// Shared secret for service-to-service calls that carry no user token.
env.internalApiKey = process.env.INTERNAL_API_KEY;

/**
 * Request rate limiting.
 *
 * The ceilings are set high on purpose. Their job here is to stop a runaway
 * client or a scraper, not to police normal use — and testing hammers these
 * endpoints far harder than a person ever would, so a limit tuned for production
 * traffic would fail the test suite and teach everyone to disable it.
 *
 * Tighten `RATE_LIMIT_MAX` in production once real traffic shows what normal
 * looks like. Set `RATE_LIMIT_ENABLED=false` to turn it off entirely.
 */
/**
 * Payment providers.
 *
 * Two, chosen by the **host's** country, because this is a marketplace payout
 * rather than a shop checkout — the host is who gets paid, and the payout rails
 * are what constrain the choice. India goes through Razorpay for UPI, which
 * carries zero MDR by RBI mandate; at a ₹125 split an international card rail's
 * fixed fee is most of the transaction.
 *
 * Neither is required to boot. A deployment with no keys simply cannot take
 * payments, and says so with a 503 rather than failing at startup — the rest of
 * the service works perfectly well while a provider account is being opened.
 */
env.payments = {
  defaultCountry: process.env.PAYMENTS_DEFAULT_COUNTRY || 'IN',
  timeoutMs: toInt(process.env.PAYMENTS_TIMEOUT_MS, 10_000),
  /** Rejects a webhook whose timestamp is older than this, to stop replays. */
  webhookToleranceSeconds: toInt(process.env.PAYMENTS_WEBHOOK_TOLERANCE_SECONDS, 300),
  /** The platform's cut. Zero while the product is finding its feet. */
  platformFeePercent: Number(process.env.PLATFORM_FEE_PERCENT ?? 0),

  /**
   * The payment processing fee the attendee pays on top of the host's price —
   * the "2%" behind "₹200 + ₹4 fee = ₹204".
   *
   * Distinct from `platformFeePercent`, which is the platform's own margin taken
   * *out of* the host's price and is invisible to the attendee. This one is
   * added to the charge and shown on the screen, and it is the fee that does not
   * come back on a cancellation. See `utils/fees.js`.
   *
   * Zero turns every fee line off, which is the correct rendering for a
   * deployment that absorbs it.
   */
  processingFeePercent: Number(process.env.PAYMENT_PROCESSING_FEE_PERCENT ?? 2),

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
    /**
     * The business category every host's linked account is filed under. One
     * value for all hosts — they run the same kind of thing. `services /
     * event_planning` is the closest fit on Razorpay's list; confirm it with
     * Razorpay before go-live, since it feeds their risk review.
     */
    accountCategory: process.env.RAZORPAY_ACCOUNT_CATEGORY || 'services',
    accountSubcategory: process.env.RAZORPAY_ACCOUNT_SUBCATEGORY || 'event_planning',
    /**
     * UPI ID as a payout destination. Off by default: Razorpay enables VPA
     * settlement per merchant on request, and until then every UPI submit fails
     * with "VPA settlement is not enabled for this merchant". Turn on once
     * Razorpay support confirms.
     */
    upiSettlementEnabled: process.env.RAZORPAY_UPI_SETTLEMENT_ENABLED === 'true',
    /** How often GET /hotspots/me/payout-account may ask Razorpay for a fresher status. */
    accountSyncSeconds: toInt(process.env.RAZORPAY_ACCOUNT_SYNC_SECONDS, 60),
    /** How many payout accounts (linked accounts) one host may keep at once — ruled 3 on 2026-09-27. */
    payoutAccountsMax: toInt(process.env.PAYOUT_ACCOUNTS_MAX, 3),
    /**
     * Timeout for the linked-account create call alone. Longer than
     * PAYMENTS_TIMEOUT_MS on purpose: giving up on a create that Razorpay then
     * completes leaves an account we never recorded, and the host's retry is
     * refused ("already in use") until support attaches it. Waiting longer is
     * much cheaper than that.
     */
    accountCreateTimeoutMs: toInt(process.env.RAZORPAY_ACCOUNT_CREATE_TIMEOUT_MS, 30_000),
    /**
     * A paid hotspot goes live only when the account it pays into is activated
     * (ruled 2026-10-01; the design's "Paid hotspots unlock once verified").
     * Off in development so paid flows can be tested without a verified bank;
     * turn on before launch — otherwise a host who never verifies leaves their
     * share in the platform's balance, owed to them by hand.
     */
    requireActivePayoutForPaid: process.env.REQUIRE_ACTIVE_PAYOUT_FOR_PAID === 'true',
  },
};

env.rateLimit = {
  enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
  windowMs: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  // Generous: roughly 33 requests a second sustained, per client.
  max: toInt(process.env.RATE_LIMIT_MAX, 2000),
  /**
   * A separate, lower ceiling for the endpoints that cost real money or reach
   * another service — payment intents and the tag validator. Still far above
   * anything a person does, but low enough that a loop is caught.
   */
  strictMax: toInt(process.env.RATE_LIMIT_STRICT_MAX, 300),
};

export const isProduction = env.nodeEnv === 'production';

export const assertRequiredEnv = ({ warn = console.warn } = {}) => {
  if (!env.jwt.accessSecret) {
    throw new Error(
      'Missing required environment variable: JWT_ACCESS_SECRET ' +
        '(must be identical to the value set in auth-service)'
    );
  }

  /**
   * Without these, notifications, chat sync and the internal routes switch off
   * in silence — every call is skipped, nothing errors. That is survivable on a
   * laptop and a launch-day outage in production, so production refuses to
   * boot and development says so loudly.
   */
  const missing = [
    !env.internalApiKey && 'INTERNAL_API_KEY',
    !process.env.NOTIFICATION_SERVICE_URL && 'NOTIFICATION_SERVICE_URL',
  ].filter(Boolean);
  if (!missing.length) return;

  if (env.nodeEnv === 'production') {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')} (notifications, chat sync and internal routes need them)`
    );
  }
  warn(
    `[env] ${missing.join(', ')} not set — notifications, chat sync and internal routes are disabled or using defaults. Set them before production.`
  );
};
