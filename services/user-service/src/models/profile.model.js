import mongoose from 'mongoose';

export const ONBOARDING_STEPS = {
  PHOTO: 1,
  BASIC: 2,
  PROFESSIONAL: 3,
  IDENTITY: 4,
  INTERESTS: 5,
};

// Steps 1, 3 and 4 carry a "Skip for now" button in the design. Steps 2 and 5
// do not, so they are the only ones that gate completion.
export const REQUIRED_STEPS = [ONBOARDING_STEPS.BASIC, ONBOARDING_STEPS.INTERESTS];
export const SKIPPABLE_STEPS = [
  ONBOARDING_STEPS.PHOTO,
  ONBOARDING_STEPS.PROFESSIONAL,
  ONBOARDING_STEPS.IDENTITY,
];

export const EXPERIENCE_BANDS = ['0-2', '3-5', '6-10', '10+'];
export const GENDERS = ['male', 'female', 'other'];

// "Who can send me join requests / messages" on Privacy & safety.
export const AUDIENCE_LEVELS = ['everyone', 'connections', 'nobody'];

// `deleted` is terminal: set by the Delete account flow, never undone.
export const PROFILE_STATUSES = ['active', 'deactivated', 'deleted'];

/** What `/users/bulk` and every other name slot prints for a deleted account. */
export const DELETED_DISPLAY_NAME = 'Deleted user';

/**
 * `userId` is the auth-service account id, stored as a plain string.
 * It is deliberately NOT an ObjectId ref: the accounts collection lives in a
 * different database owned by a different service, so a populate() would be a
 * lie. Cross-service reads go over HTTP, never over Mongo.
 */
const profileSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: [true, 'userId is required'],
      unique: true,
      index: true,
    },

    // --- step 1: photo ---
    avatarKey: { type: String, default: null },

    // --- step 2: tell us about you ---
    fullName: { type: String, trim: true, maxlength: 120 },
    displayName: { type: String, trim: true, maxlength: 120 },
    // Stored lowercase so "Aman_Sharma" and "aman_sharma" cannot both be taken.
    // sparse: profiles created before a username was chosen must not collide on null.
    username: {
      type: String,
      trim: true,
      lowercase: true,
      minlength: 3,
      /**
       * 30 here, 20 everywhere a value is accepted (validators/user.validator.js).
       *
       * The limit dropped to 20 on 1 Oct 2026 and existing longer handles are
       * grandfathered — so the *model* still has to accept a 25-character
       * username that was legal when it was chosen, or the next unrelated save
       * on that profile (a bio edit) would fail validation. Only new values are
       * checked against 20, and that happens before anything reaches the model.
       */
      maxlength: 30,
      unique: true,
      sparse: true,
      index: true,
    },

    /**
     * "Set 12 Mar 2026" under CURRENT on the Change Username screen, and the
     * once-every-30-days rule beneath it.
     *
     * Two dates because they answer different questions. `usernameSetAt` is when
     * the current value was written, by anything — the wizard included — and is
     * what the screen prints. `usernameChangedAt` is when it last *changed* in a
     * way that counts towards the cooldown: the first pick during onboarding does
     * not (ruling, 1 Oct 2026), so someone who finishes the wizard can still fix
     * a typo the next day. See utils/username.js.
     *
     * Both null on profiles written before these existed; `usernameMeta` falls
     * back to `createdAt` for the printed date and treats a null change date as
     * "may change now".
     */
    usernameSetAt: { type: Date, default: null },
    usernameChangedAt: { type: Date, default: null },
    dateOfBirth: { type: Date, default: null },
    gender: { type: String, enum: [...GENDERS, null], default: null },
    location: {
      address: { type: String, trim: true, maxlength: 250, default: null },
      address: { type: String, trim: true, maxlength: 250, default: null },
      city: { type: String, trim: true, maxlength: 120, default: null },
      country: { type: String, trim: true, maxlength: 2, default: null },
      coordinates: {
        lat: { type: Number, default: null },
        lng: { type: Number, default: null },
      },
      /**
       * GeoJSON copy of the coordinates above, kept in sync by the pre-save hook
       * below.
       *
       * The plain lat/lng stays because it is what the API accepts and returns —
       * clients should not have to think in [lng, lat] arrays. But a 2dsphere
       * index can only be built on GeoJSON, and without one "people near me" is a
       * calculation over every profile in the database rather than a query.
       *
       * Two representations of one fact is a smell, so the hook is the only thing
       * allowed to write this one. Nothing accepts it from a request.
       */
      point: {
        type: { type: String, enum: ['Point'], default: undefined },
        coordinates: { type: [Number], default: undefined }, // [lng, lat]
      },
      // "Auto-detected" chip on the screen vs. the user typing over it.
      source: { type: String, enum: ['auto', 'manual', null], default: null },
    },
    // The counter on the design reads 0/140.
    bio: { type: String, trim: true, maxlength: 140, default: '' },

    // --- step 3: professional info ---
    professional: {
      jobTitle: { type: String, trim: true, maxlength: 120, default: null },
      company: { type: String, trim: true, maxlength: 120, default: null },
      industries: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Industry' }],
      experienceBand: { type: String, enum: [...EXPERIENCE_BANDS, null], default: null },
      skills: [{ type: String, trim: true, maxlength: 60 }],
      portfolioUrl: { type: String, trim: true, default: null },
    },

    /**
     * Who may see this profile and its posts.
     *
     * **Private by default**, deliberately. A new account has not decided yet,
     * and defaulting to public would publish someone's first posts to strangers
     * before they knew there was a setting. Opening up is a choice the user
     * makes; it should never be the one made for them.
     *
     * feed-service keeps a copy of this on every post so Explore can exclude
     * private accounts without reaching into this database. When it changes,
     * user-service notifies feed-service, which downgrades that author's public
     * posts to connections — see services/feedService.client.js.
     */
    visibility: { type: String, enum: ['private', 'public'], default: 'private', index: true },

    /**
     * The three switches in the Privacy block of Edit Profile.
     *
     * Separate from `visibility` rather than folded into it, because they answer
     * a different question. `visibility` decides **who** can see the profile at
     * all; these decide **what** a permitted viewer sees. Collapsing the two into
     * one enum would mean a public profile could not hide its city, which is
     * exactly the combination somebody who wants to be findable but not locatable
     * is asking for.
     *
     * Each default is the more open one, because that matches the design's
     * initial state — and because these three only ever *narrow* what a viewer
     * already had a right to see. `discoverableNearby` is the exception worth
     * noting: it feeds proximity search, so turning it off removes you from other
     * people's results rather than only hiding a line on your card.
     */
    privacy: {
      // "Others see your city, never your exact spot" — the exact point is never
      // published to a client regardless, so this governs the city line.
      showLocation: { type: Boolean, default: true },
      // "Let people find you on the hotspot map."
      discoverableNearby: { type: Boolean, default: true, index: true },
      // "Hide the number on your public profile." The connections themselves stay
      // listable — hiding the count is not the same as hiding who they are, and
      // the list has its own rule based on `visibility`.
      showConnectionCount: { type: Boolean, default: true },

      /**
       * Settings → Privacy & safety → MESSAGES (13 Oct 2026).
       *
       * Enforced by whichever service owns chat, which reads them through
       * `GET /internal/users/{userId}/privacy`. Stored here because this is where
       * the person's settings live, and one settings screen should not have to
       * write to two services.
       *
       * `showJoinedHotspots`, `gatePhone`, `gateEmail` and `joinRequestsFrom`
       * (1 Oct 2026) were removed on 13 Oct: the design has no rows for them.
       * Phone/email on a card are now always for connections (card.controller),
       * and who can request a hotspot is the hotspot's own Visibility.
       */
      messagesFrom: { type: String, enum: AUDIENCE_LEVELS, default: 'everyone' },
      // "Read receipts — Let people see when you've read their messages"
      // (Privacy & safety → MESSAGES). Enforced by chat, read through the same
      // internal privacy endpoint. Open by default, as in the design.
      readReceipts: { type: Boolean, default: true },
    },

    /**
     * The green dot on the avatar.
     *
     * A timestamp rather than a boolean, because "online" is a question about how
     * long ago, and the threshold is a product decision that will change. Storing
     * `isOnline` would bake today's threshold into the data and need a job to
     * flip it back off; a timestamp needs neither.
     *
     * `lastSeenAt` is never published directly — see `presenceOf`. "Last seen
     * 4 minutes ago" on a stranger's profile is a surveillance feature nobody
     * asked for; a dot that is on or off is not.
     */
    presence: {
      lastSeenAt: { type: Date, default: null },
      // Lets someone use the app without appearing to. Not in the current design,
      // but the dot cannot ship without it: being visibly online is not something
      // to impose on people with no way out.
      shareStatus: { type: Boolean, default: true },
    },

    /**
     * "Deactivate account", which is not "delete account".
     *
     * `DELETE /users/me` erases the profile. Deactivating hides it — the account,
     * its posts, its hotspot history and its connections all survive, and signing
     * back in restores them. The design's red footer link says deactivate, and
     * wiring that to a destructive delete would be the single worst mistranslation
     * available on this screen.
     */
    status: { type: String, enum: PROFILE_STATUSES, default: 'active', index: true },
    deactivatedAt: { type: Date, default: null },

    /**
     * Delete account — the permanent one (ruling, 1 Oct 2026).
     *
     * The row is kept, scrubbed, rather than removed. Reviews, payments, refunds
     * and payouts in other services still carry this userId and have to render
     * *something*; `/users/bulk` answers "Deleted user" for it, and that needs a
     * row to read. Everything personal is gone: name, username (freed for
     * someone else), photo, bio, birthday, location, job, interests.
     *
     * `deletion` is the step log that makes the flow resumable. Five services are
     * involved and any of them can be down; each step that succeeded is stamped,
     * and a retry starts at the first unstamped one. `runningSince` is a lock so
     * two taps on "Delete my account" cannot run the sequence twice at once.
     */
    deletedAt: { type: Date, default: null },
    deletion: {
      status: { type: String, enum: ['in_progress', 'completed', null], default: null },
      requestedAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      runningSince: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
      lastError: { type: String, default: null },
      lastFailedStep: { type: String, default: null },
      steps: {
        hotspot: { type: Date, default: null },
        feed: { type: Date, default: null },
        notifications: { type: Date, default: null },
        local: { type: Date, default: null },
        auth: { type: Date, default: null },
      },
      // What each service reported back, for support to read later.
      results: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    },

    // --- step 5: interests ---
    // Category level only — the "Music / Sports / Tech" section headings, not
    // the tiles beneath them. Individual Interest rows still exist, but they
    // serve the hotspot category and activity-type pickers; a profile never
    // stores one.
    interests: [{ type: mongoose.Schema.Types.ObjectId, ref: 'InterestCategory' }],

    // --- wizard state ---
    onboarding: {
      currentStep: { type: Number, default: ONBOARDING_STEPS.PHOTO },
      completedSteps: { type: [Number], default: [] },
      skippedSteps: { type: [Number], default: [] },
      completedAt: { type: Date, default: null },
      // Derived on every write — never accepted from the client.
      completenessScore: { type: Number, default: 0 },
      missing: { type: [String], default: [] },
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        // Storage keys are an implementation detail; controllers add avatarUrl.
        delete ret.avatarKey;
        return ret;
      },
    },
  }
);

/** Weightings sum to 100. Required steps are worth more than skippable ones. */
/**
 * Keeps location.point in step with location.coordinates.
 *
 * Derived rather than accepted: a client sends lat/lng and this builds the
 * GeoJSON, so the two can never disagree. Clearing the coordinates clears the
 * point too, otherwise a profile that removed its location would still turn up
 * in a proximity search.
 */
profileSchema.pre('save', function syncGeoPoint(next) {
  const { lat, lng } = this.location?.coordinates ?? {};

  if (typeof lat === 'number' && typeof lng === 'number') {
    this.location.point = { type: 'Point', coordinates: [lng, lat] };
  } else if (this.location?.point) {
    this.location.point = undefined;
  }

  next();
});

// Sparse: most profiles have no coordinates yet, and a 2dsphere index over
// documents without a point would reject them on write.
profileSchema.index({ 'location.point': '2dsphere' }, { sparse: true });

const SCORE_WEIGHTS = { photo: 15, basic: 30, professional: 25, identity: 15, interests: 15 };

/**
 * Recomputes completeness from the document itself, so the score cannot drift
 * from reality and cannot be spoofed by a client sending its own number.
 * `identityVerified` comes from the KYC collection, which this model cannot see.
 */
profileSchema.methods.recomputeCompleteness = function recomputeCompleteness(identitySubmitted = false) {
  const missing = [];
  let score = 0;

  if (this.avatarKey) score += SCORE_WEIGHTS.photo;
  else missing.push('photo');

  if (this.fullName && this.username) score += SCORE_WEIGHTS.basic;
  else missing.push('basic');

  if (this.professional?.jobTitle) score += SCORE_WEIGHTS.professional;
  else missing.push('professional');

  if (identitySubmitted) score += SCORE_WEIGHTS.identity;
  else missing.push('identity');

  // One category is enough to count. There are only a handful of them, so the
  // old "at least three" rule would have meant picking most of the list.
  if (this.interests?.length > 0) score += SCORE_WEIGHTS.interests;
  else missing.push('interests');

  this.onboarding.completenessScore = score;
  this.onboarding.missing = missing;
  return score;
};

/**
 * How long after a heartbeat somebody still counts as online.
 *
 * Five minutes rather than one: a phone that locked mid-scroll should not blink
 * offline, and the dot is a rough signal of "around now", not a presence
 * protocol. Long enough to survive a tunnel, short enough that it is not a lie.
 */
export const ONLINE_WINDOW_MS = 5 * 60 * 1000;

/**
 * The green dot, as a boolean, from a timestamp nobody else gets to see.
 *
 * Returns `false` rather than `null` when presence is unknown or opted out of.
 * A tri-state would leak the difference between "offline" and "has turned this
 * off", which is precisely what turning it off is meant to hide.
 */
export const presenceOf = (profile) => {
  if (!profile?.presence?.shareStatus) return false;
  const lastSeenAt = profile.presence?.lastSeenAt;
  if (!lastSeenAt) return false;
  return Date.now() - new Date(lastSeenAt).getTime() < ONLINE_WINDOW_MS;
};

export const Profile = mongoose.model('Profile', profileSchema);
