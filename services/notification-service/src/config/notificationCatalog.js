import { NOTIFICATION_TYPES } from '../models/notification.model.js';
import { logger } from '../utils/logger.js';

/**
 * What every notification type *is*, for the two screens that ask:
 *
 *   - the Notifications list, whose chips (All · Hotspots · Cards · Chat) filter
 *     by **category**, and
 *   - Settings → Notifications, whose toggles decide by **preference** whether a
 *     type is written at all (in-app only, so "off" means "never created").
 *
 * Both maps live in this one file, next to each other, on purpose. A new
 * `notify()` type in another service has to be added to NOTIFICATION_TYPES (or
 * it is a 400), and the moment it is, the warning at the bottom of this file
 * fires until it is given a category here. One place to look, one place to edit.
 */

/** Every category a row can carry. `other` is the fallback for an unmapped type. */
export const CATEGORIES = ['hotspots', 'payments', 'cards', 'chat', 'social', 'account', 'other'];

/**
 * type → category. Exactly one each.
 *
 * - **payments** is its own category, so a row can say "this is money" and get
 *   the wallet icon, and so it has its own toggle. But the design has **no
 *   Payments chip** — "Payment received · ₹200" sits in the list next to the join
 *   requests it came from. So the *Hotspots chip* (`?category=hotspots`) includes
 *   payments; see CATEGORY_FILTERS.
 * - **social** is the feed and connections: likes, comments, tags, story likes,
 *   connection requests. No chip — they show under All only.
 * - **account** is KYC decisions and security alerts. No chip either.
 */
export const TYPE_CATEGORY = Object.freeze({
  // hotspot lifecycle, requests, invites, the room
  hotspot_join_request: 'hotspots',
  hotspot_request_approved: 'hotspots',
  hotspot_request_declined: 'hotspots',
  hotspot_request_unapproved: 'hotspots',
  hotspot_waitlisted: 'hotspots',
  hotspot_waitlist_promoted: 'hotspots',
  hotspot_joined: 'hotspots',
  hotspot_left: 'hotspots',
  hotspot_full: 'hotspots',
  hotspot_cancelled: 'hotspots',
  hotspot_starting_soon: 'hotspots',
  hotspot_spots_reopened: 'hotspots',
  hotspot_spot_reopened_invitee: 'hotspots',
  hotspot_host_new_hotspot: 'hotspots',
  hotspot_invite: 'hotspots',
  hotspot_invite_accepted: 'hotspots',
  hotspot_host_message: 'hotspots',
  hotspot_reviewed: 'hotspots',

  // money: payments, the hold window, refunds, the host's payout account
  hotspot_payment_confirmed: 'payments',
  hotspot_payment_received: 'payments',
  hotspot_payment_reminder: 'payments',
  hotspot_hold_expiring: 'payments',
  hotspot_hold_expired: 'payments',
  hotspot_refunded: 'payments',
  hotspot_refund_processed: 'payments',
  hotspot_refund_failed: 'payments',
  payout_account_activated: 'payments',
  payout_account_needs_clarification: 'payments',
  payout_account_setup_resumed: 'payments',

  // DID cards
  card_scanned: 'cards',
  // No toggle of its own: it is rare and says a badge on your card is gone.
  card_badge_moved: 'cards',
  // BE-6. Answers the owner is waiting for (like kyc_*), so no toggle.
  card_business_verified: 'cards',
  card_business_needs_changes: 'cards',
  // BE-7 team cards.
  card_team_invite: 'cards',
  card_team_joined: 'cards',
  card_team_declined: 'cards',
  card_team_left: 'cards',
  card_team_removed: 'cards',
  // BE-9 card reports.
  card_removed: 'cards',
  card_restored: 'cards',
  // BE-12 activity suggestions.
  card_activity_approved: 'cards',
  card_activity_rejected: 'cards',

  // chat (sent by chat-service)
  chat_new_message: 'chat',
  chat_group_activity: 'chat',
  chat_message_request: 'chat',
  chat_missed_call: 'chat',
  chat_call_reminder: 'chat',
  chat_group_invite: 'chat',
  chat_group_join_request: 'chat',
  chat_group_request_decided: 'chat',

  // feed + connections
  post_liked: 'social',
  post_commented: 'social',
  comment_replied: 'social',
  comment_liked: 'social',
  post_tagged: 'social',
  story_viewed: 'social',
  story_liked: 'social',
  connection_request: 'social',
  connection_accepted: 'social',

  // account
  kyc_verified: 'account',
  kyc_rejected: 'account',
  'security.password_changed': 'account',
  'security.email_changed': 'account',
  'security.two_step_enabled': 'account',
  'security.two_step_disabled': 'account',
  'security.backup_codes_regenerated': 'account',
  'security.phone_changed': 'account',
  // AD-3 admin console decisions on the account.
  account_warning: 'account',
  account_hosting_suspended: 'account',
  account_restored: 'account',
});

/**
 * The toggles on Settings → Notifications, with the design's defaults. Group
 * activity starts off (a busy group chat is noise most people do not want on
 * their bell); everything else starts on. `paused` is the master switch.
 */
export const PREFERENCE_DEFAULTS = Object.freeze({
  paused: false,
  joinRequests: true,
  requestDecisions: true,
  hotspotCancelled: true,
  startingSoon: true,
  newMessages: true,
  groupActivity: false,
  messageRequests: true,
  cardScanned: true,
  paymentUpdates: true,
  // Feed + connections (26 Oct 2026). Not on the current design yet; all start
  // on, so an app that does not know them behaves exactly as before.
  likes: true,
  comments: true,
  tags: true,
  connectionRequests: true,
});

/** The individual toggles — every preference except the master switch. */
export const PREFERENCE_TOGGLES = Object.keys(PREFERENCE_DEFAULTS).filter((key) => key !== 'paused');

/**
 * type → the toggle that governs it.
 *
 * A type **not** listed here has no toggle of its own: it is still silenced by
 * "Pause all", but cannot be switched off individually — the screen offers no
 * switch for it (a host message, a review, a story view). That is a
 * product gap if anyone asks for one, not an accident.
 *
 * `hotspot_joined` sits under Join requests: for an open hotspot nobody asks,
 * they just join, and that is the same "someone wants into my hotspot" event a
 * host who turned requests off has said they do not want to hear about.
 * Waitlisted / promoted / un-approved are outcomes of a request, so they follow
 * "Request approved or declined".
 */
export const TYPE_PREFERENCE = Object.freeze({
  hotspot_join_request: 'joinRequests',
  hotspot_joined: 'joinRequests',

  hotspot_request_approved: 'requestDecisions',
  hotspot_request_declined: 'requestDecisions',
  hotspot_request_unapproved: 'requestDecisions',
  hotspot_waitlisted: 'requestDecisions',
  hotspot_waitlist_promoted: 'requestDecisions',

  hotspot_cancelled: 'hotspotCancelled',

  hotspot_starting_soon: 'startingSoon',

  chat_new_message: 'newMessages',
  chat_group_activity: 'groupActivity',
  chat_message_request: 'messageRequests',
  // 24 Nov 2026. An invite is a request addressed to you, like a message
  // request; a group join request / its outcome mirror the hotspot ones. None
  // of them sit under Group activity, which starts off.
  chat_group_invite: 'messageRequests',
  chat_group_join_request: 'joinRequests',
  chat_group_request_decided: 'requestDecisions',

  card_scanned: 'cardScanned',

  hotspot_payment_confirmed: 'paymentUpdates',
  hotspot_payment_received: 'paymentUpdates',
  hotspot_payment_reminder: 'paymentUpdates',
  hotspot_hold_expiring: 'paymentUpdates',
  hotspot_hold_expired: 'paymentUpdates',
  hotspot_refunded: 'paymentUpdates',
  hotspot_refund_processed: 'paymentUpdates',
  hotspot_refund_failed: 'paymentUpdates',
  payout_account_activated: 'paymentUpdates',
  payout_account_needs_clarification: 'paymentUpdates',
  payout_account_setup_resumed: 'paymentUpdates',

  post_liked: 'likes',
  comment_liked: 'likes',
  story_liked: 'likes',

  post_commented: 'comments',
  comment_replied: 'comments',

  post_tagged: 'tags',

  connection_request: 'connectionRequests',
  connection_accepted: 'connectionRequests',
});

/**
 * Always delivered — through "Pause all" and regardless of any toggle. The
 * screen promises it: "You'll always get critical security alerts, even when
 * notifications are paused." Someone changing your password is the one thing you
 * cannot be allowed to mute.
 */
export const CRITICAL_TYPES = Object.freeze(
  new Set([
    'security.password_changed',
    'security.email_changed',
    // Two-step and phone (25 Oct 2026): a stranger turning off your second
    // factor is exactly what this set exists to report.
    'security.two_step_enabled',
    'security.two_step_disabled',
    'security.backup_codes_regenerated',
    // AD-3: a warning or a hosting pause from the chum team must reach the
    // person even with notifications paused.
    'account_warning',
    'account_hosting_suspended',
    'account_restored',
    'security.phone_changed',
  ])
);

export const categoryOf = (type) => TYPE_CATEGORY[type] ?? 'other';

/**
 * What `?category=` means, as a set of row categories. Identity for everything
 * except `hotspots`, which is the **chip** and so also takes payments (the design
 * has no Payments chip; see TYPE_CATEGORY). `?category=payments` still narrows
 * to money alone.
 */
export const CATEGORY_FILTERS = Object.freeze({
  hotspots: ['hotspots', 'payments'],
  payments: ['payments'],
  cards: ['cards'],
  chat: ['chat'],
  social: ['social'],
  account: ['account'],
  other: ['other'],
});

const MAPPED_TYPES = Object.keys(TYPE_CATEGORY);

/**
 * The Mongo condition on `type` for a `?category=` value. `other` cannot be a
 * list of types — it is "anything not mapped" — so it is a `$nin`.
 */
export const typeConditionFor = (filterKey) => {
  const categories = CATEGORY_FILTERS[filterKey];
  if (categories.includes('other')) return { $nin: MAPPED_TYPES };
  return { $in: MAPPED_TYPES.filter((type) => categories.includes(TYPE_CATEGORY[type])) };
};

/**
 * Should this type be written for somebody with these preferences?
 * Returns `null` to go ahead, or the name of the switch that muted it.
 */
export const mutedBy = (type, prefs) => {
  if (CRITICAL_TYPES.has(type)) return null;
  if (prefs.paused) return 'paused';
  const toggle = TYPE_PREFERENCE[type];
  if (toggle && prefs[toggle] === false) return toggle;
  return null;
};

// Loud at boot rather than silent forever: a type with no category reads as
// "other" and never shows under a chip.
const unmapped = NOTIFICATION_TYPES.filter((type) => !TYPE_CATEGORY[type]);
if (unmapped.length) {
  logger.warn(`Notification types with no category (will read as 'other'): ${unmapped.join(', ')}`);
}
