import mongoose from 'mongoose';

import { env } from '../config/env.js';

/**
 * Every kind of notification the platform can produce.
 *
 * Kept as one flat list rather than per-source enums, because the client renders
 * from this value and needs to know them all. The source service is implied by
 * the prefix.
 */
export const NOTIFICATION_TYPES = [
  // user-service
  'connection_request',
  'connection_accepted',
  'kyc_verified',
  'kyc_rejected',
  // feed-service
  'post_liked',
  'post_commented',
  'comment_replied',
  'comment_liked',
  'post_tagged',
  'story_viewed',
  'story_liked',
  /**
   * hotspot-service
   *
   * This list was five entries while hotspot-service was sending nineteen, and
   * the other fourteen were answered with a 400 that nobody saw — `notify()` is
   * fire-and-forget by design, so a rejected type cost one `logger.warn` and then
   * vanished. The effect was that essentially the whole hotspot notification
   * story was dead: no join request reached a host, no approval or decline
   * reached the person who asked, no payment confirmation, no warning that a hold
   * was about to lapse.
   *
   * **Adding a `notify()` call in hotspot-service means adding its type here.**
   * There is no way for the sending service to find out on its own that a type is
   * unknown, because it never waits for the answer.
   */
  'hotspot_joined',
  'hotspot_left',
  'hotspot_cancelled',
  'hotspot_starting_soon',
  'hotspot_full',
  // Requests — the host's inbox and the asker's status screen.
  'hotspot_join_request',
  'hotspot_request_approved',
  'hotspot_request_declined',
  'hotspot_request_unapproved',
  // Money.
  'hotspot_payment_confirmed',
  'hotspot_payment_received',
  'hotspot_payment_reminder',
  'hotspot_refunded',
  // The payment window, and what happens when it runs out.
  'hotspot_hold_expiring',
  'hotspot_hold_expired',
  /**
   * A seat came back. Two audiences, deliberately separate: the host, who is the
   * only one who can approve somebody waiting, and anybody holding an unopened
   * invite, who can take it in one tap without asking anyone.
   */
  'hotspot_spots_reopened',
  'hotspot_spot_reopened_invitee',
  'hotspot_waitlist_promoted',
  // Approved by the host while every seat was taken — queued, not declined.
  'hotspot_waitlisted',
  // Refund progress after the money has left — the Refund Status screen's stages.
  'hotspot_refund_processed',
  'hotspot_refund_failed',
  // Host payout setup (Razorpay Route linked account) — live, or Razorpay wants a field fixed.
  'payout_account_activated',
  'payout_account_needs_clarification',
  // Support linked the Razorpay account a lost response left behind — the host can Continue setup.
  'payout_account_setup_resumed',
  // "Notify me for future dates": a host the viewer follows published a hotspot.
  'hotspot_host_new_hotspot',
  // Invites.
  'hotspot_invite',
  'hotspot_invite_accepted',
  // The host talking to the room, and the review afterwards.
  'hotspot_host_message',
  'hotspot_reviewed',
  /**
   * Reserved — accepted here, sent by nobody yet.
   *
   * The Settings → Notifications screen has a toggle for each of these, and a
   * toggle that governs a type this service would answer with a 400 could never
   * do anything. Listing them now means the day user-service sends a card scan,
   * chat-backend starts writing here, or auth-service raises a security alert,
   * the only change is in the sender. Their category and toggle live in
   * config/notificationCatalog.js.
   */
  // user-service, when someone scans your DID card.
  'card_scanned',
  // user-service BE-5 (3 Dec 2026): your Work email badge was moved to another
  // account that proved the same mailbox.
  'card_badge_moved',
  // user-service BE-6: a reviewer decided a Business card check.
  'card_business_verified',
  'card_business_needs_changes',
  // user-service BE-7: team cards.
  'card_team_invite',
  'card_team_joined',
  'card_team_declined',
  'card_team_left',
  'card_team_removed',
  // user-service BE-9: a reviewer took a card down / put it back.
  'card_removed',
  'card_restored',
  // user-service BE-12: an activity someone typed was added / not added.
  'card_activity_approved',
  'card_activity_rejected',
  // chat-backend — it does not call this service today.
  'chat_new_message',
  'chat_group_activity',
  'chat_message_request',
  // chat-service slice 9: a call nobody answered, and "Remind me" to call back.
  'chat_missed_call',
  'chat_call_reminder',
  // chat-service, 24 Nov 2026: group invite / join request / request decided got
  // their own types (they rode on chat_group_activity, which is off by default).
  'chat_group_invite',
  'chat_group_join_request',
  'chat_group_request_decided',
  // auth-service. Critical: these get through even when everything is paused.
  'security.password_changed',
  'security.email_changed',
  'security.two_step_enabled',
  'security.two_step_disabled',
  'security.backup_codes_regenerated',
  'security.phone_changed',
  // user-service AD-3: the chum team acted on the account (admin console).
  'account_warning',
  'account_hosting_suspended',
  'account_restored',
];

/**
 * One notification for one recipient.
 *
 * **Fan-out on write.** A like on a post writes one row for the post's author,
 * not a row per potential reader — so the collection grows with events, and the
 * unread badge is a single indexed count rather than a join across three
 * databases.
 *
 * `actor` and `subject` are **denormalised copies**, not references. This service
 * owns none of that data: the name and avatar belong to user-service, the post
 * belongs to feed-service. Storing a copy means rendering a notification list
 * needs no cross-service calls at all, and a notification stays readable even
 * after the thing it points at is deleted — which is the honest behaviour, since
 * "Rahul liked your post" was true when it happened.
 */
const notificationSchema = new mongoose.Schema(
  {
    // Who this is for. The auth-service account id.
    userId: { type: String, required: true, index: true },

    type: { type: String, enum: NOTIFICATION_TYPES, required: true },

    /**
     * Who caused it, copied at write time. Null for system notifications like
     * KYC decisions, which have no user behind them worth naming.
     */
    actor: {
      userId: { type: String, default: null },
      displayName: { type: String, default: null },
      username: { type: String, default: null },
      avatarUrl: { type: String, default: null },
    },

    /** What it is about — the post, hotspot, story or comment. */
    subject: {
      kind: { type: String, default: null }, // post | comment | story | hotspot | connection | conversation
      id: { type: String, default: null },
      // A short excerpt or title, so the row reads as a sentence without a lookup.
      preview: { type: String, trim: true, maxlength: 160, default: null },
      imageUrl: { type: String, default: null },
    },

    /**
     * Where tapping it should go. Built by the emitting service, because only it
     * knows its own routes.
     */
    deepLink: { type: String, trim: true, maxlength: 300, default: null },

    /** Display-only extras for the row's copy (amount, startsAt, venue, groupName). */
    meta: { type: mongoose.Schema.Types.Mixed, default: null },

    /**
     * How many events this row stands for — every grouped ingest adds one, where
     * groupCount counts distinct people. "3 new messages" from one sender is
     * eventCount 3, groupCount 1.
     */
    eventCount: { type: Number, default: 1 },

    /**
     * Collapses repeats: "5 people liked your post" is one row with a count, not
     * five rows. The emitter chooses the key — typically type + subject id — and
     * a matching unread row is incremented instead of a new one being inserted.
     */
    groupKey: { type: String, default: null, index: true },
    /**
     * How many **distinct people**, not how many events.
     *
     * The difference matters: someone who unlikes and likes again has not
     * become two people, and a row reading "3 people liked your post" when two
     * did is simply wrong. So this is derived from groupActorIds rather than
     * incremented blindly.
     */
    groupCount: { type: Number, default: 1, min: 1 },
    /**
     * Who has already been counted. Internal — stripped in toJSON, because the
     * client has no use for a list of ids and it can grow past anything worth
     * sending.
     */
    groupActorIds: { type: [String], default: [] },
    // Names to render "Rahul, Priya and 3 others". Capped, because a list of two
    // hundred names is not something any screen shows.
    groupActors: { type: [String], default: [] },

    readAt: { type: Date, default: null },

    // Notifications are not archives. Old ones expire so the collection stays
    // proportional to recent activity rather than to all history.
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        delete ret.expiresAt;
        delete ret.groupActorIds;
        return ret;
      },
    },
  }
);

// The list: newest first for one person.
notificationSchema.index({ userId: 1, createdAt: -1 });
// The badge: unread count for one person. Sparse on readAt would not help here
// because the query is an equality on null.
notificationSchema.index({ userId: 1, readAt: 1 });
// Grouping looks for an existing unread row with the same key.
notificationSchema.index({ userId: 1, groupKey: 1, readAt: 1 });
// The chip badges: unread count for one person narrowed to a set of types. Type
// last so the same index also answers the plain badge by prefix.
notificationSchema.index({ userId: 1, readAt: 1, type: 1 });
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

notificationSchema.statics.expiryFromNow = () =>
  new Date(Date.now() + env.notification.ttlDays * 24 * 60 * 60 * 1000);

export const Notification = mongoose.model('Notification', notificationSchema);
