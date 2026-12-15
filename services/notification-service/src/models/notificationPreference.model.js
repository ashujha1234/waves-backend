import mongoose from 'mongoose';

import { PREFERENCE_DEFAULTS } from '../config/notificationCatalog.js';

/**
 * One person's Settings → Notifications screen.
 *
 * **Absence means defaults.** Most accounts never open the screen, so no row is
 * written until the first PATCH; every reader falls back to PREFERENCE_DEFAULTS.
 * That keeps the collection proportional to people who changed something, and
 * means a default changed in config applies to everyone who never touched it.
 *
 * These are **creation-time** switches (notifications are in-app only): a type
 * that is switched off is never written, so turning it back on does not reveal
 * anything that happened in between. Which toggle governs which type lives in
 * config/notificationCatalog.js, next to the category map.
 */
const toggle = (key) => ({ type: Boolean, default: PREFERENCE_DEFAULTS[key] });

const preferenceSchema = new mongoose.Schema(
  {
    // The auth-service account id.
    userId: { type: String, required: true, unique: true },

    // "Pause all notifications" — nothing non-critical is created.
    paused: toggle('paused'),

    // Hotspots
    joinRequests: toggle('joinRequests'),
    requestDecisions: toggle('requestDecisions'),
    // Not on the current design, kept as its own switch so a cancellation can be
    // muted separately from the other hotspot updates.
    hotspotCancelled: toggle('hotspotCancelled'),
    startingSoon: toggle('startingSoon'),

    // Chat — stored, but chat-backend does not send through this service yet.
    newMessages: toggle('newMessages'),
    groupActivity: toggle('groupActivity'),
    messageRequests: toggle('messageRequests'),

    // Cards & payments
    cardScanned: toggle('cardScanned'),
    paymentUpdates: toggle('paymentUpdates'),

    // Feed & connections
    likes: toggle('likes'),
    comments: toggle('comments'),
    tags: toggle('tags'),
    connectionRequests: toggle('connectionRequests'),
  },
  { timestamps: true }
);

export const NotificationPreference = mongoose.model('NotificationPreference', preferenceSchema);

/** The preference shape every endpoint answers with — defaults filled in, no internals. */
export const toPreferenceJson = (row) => {
  const out = {};
  for (const key of Object.keys(PREFERENCE_DEFAULTS)) {
    out[key] = typeof row?.[key] === 'boolean' ? row[key] : PREFERENCE_DEFAULTS[key];
  }
  out.updatedAt = row?.updatedAt ?? null;
  return out;
};

/** Lean read with defaults — what ingest calls on every write. */
export const loadPreferences = async (userId) =>
  toPreferenceJson(await NotificationPreference.findOne({ userId }).lean());
