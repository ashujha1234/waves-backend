import mongoose from 'mongoose';

const jsonTransform = {
  transform: (doc, ret) => {
    ret.id = ret._id;
    delete ret._id;
    delete ret.__v;
    return ret;
  },
};

/**
 * The icon tiles under "Requirements" — Football, Athletic shoes, Shin guards,
 * Cricket bat and so on.
 * Owned by this service because nothing else uses them.
 */
const requirementSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 60 },
    iconKey: { type: String, default: null },

    /**
     * Which activities this requirement belongs to, and whether it is required
     * or merely suggested for each — `football` needs a ball, but gloves there
     * are optional, while for cricket the batting gloves are not.
     *
     * `slug` is the Interest **slug** owned by user-service. Slugs rather than
     * ids, even though the client sends an id, for two reasons. The seed in this
     * repo has to write the mapping offline and cannot open waves_user to
     * translate "football" into an ObjectId. And an id is only stable for as long
     * as that row survives — reseeding user-service mints new ObjectIds and would
     * silently orphan every mapping here, where a slug survives it. The id the
     * client sends is translated once, against the interest catalog this service
     * already caches.
     *
     * `isOptional` lives on the pairing rather than on the requirement, because
     * it is a property of the combination: the same Gloves row is optional for
     * football and required for cricket. Hanging one flag off the requirement
     * would force a duplicate row per answer.
     *
     * An **empty array means universal**. A water bottle applies to every
     * activity, and naming all 29 interests on it would mean editing that row
     * every time an activity is added. Absence is the cheaper encoding, and the
     * safer default too: a requirement created without a mapping shows up
     * everywhere rather than nowhere.
     */
    activities: {
      type: [
        {
          _id: false,
          slug: { type: String, required: true, lowercase: true, trim: true },
          isOptional: { type: Boolean, default: false },
          /**
           * This activity's own artwork for the requirement. The designer draws
           * a Microphone for Karaoke and a different one for Singing, while the
           * row (and so the id a hotspot stores) stays shared. Null falls back to
           * the row's `iconKey`, then to the shared placeholder.
           */
          iconKey: { type: String, default: null },
        },
      ],
      default: [],
    },

    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

requirementSchema.index({ 'activities.slug': 1 });

/**
 * Everything valid for one activity: its own rows plus the universal ones.
 *
 * One place for the rule, because the public catalog reads it to build the
 * dropdown and hotspot writes read it to reject a stale selection. Two copies of
 * this `$or` would be two chances for the list a host sees and the list the
 * server accepts to drift apart.
 *
 * An unknown slug is **not** the same as no slug: it must match the specific
 * rows and the universal ones, which is exactly what this returns.
 */
requirementSchema.statics.filterForActivity = function filterForActivity(activitySlug) {
  if (!activitySlug) return {};
  return {
    $or: [
      { 'activities.slug': String(activitySlug).toLowerCase() },
      { activities: { $size: 0 } },
    ],
  };
};

/**
 * Whether this requirement is merely suggested for the given activity.
 *
 * Universal rows are optional everywhere: a water bottle is a good idea at any
 * hotspot, but refusing to publish one because the host did not tick it would be
 * absurd. A row mapped to the activity answers with the flag on that pairing.
 */
requirementSchema.methods.isOptionalFor = function isOptionalFor(activitySlug) {
  if (!this.activities.length) return true;
  const match = this.activities.find(
    (entry) => entry.slug === String(activitySlug ?? '').toLowerCase()
  );
  return match ? match.isOptional : true;
};

/**
 * The icon to draw for this requirement under the given activity: the pairing's
 * own artwork when it has one, else the row's. Without an activity (the
 * unfiltered catalog) the row's icon is the only honest answer.
 */
requirementSchema.methods.iconKeyFor = function iconKeyFor(activitySlug) {
  const slug = String(activitySlug ?? '').toLowerCase();
  const match = slug ? this.activities.find((entry) => entry.slug === slug) : null;
  return match?.iconKey || this.iconKey || null;
};

export const Requirement = mongoose.model('Requirement', requirementSchema);

/**
 * Suggestion chips for the Tags row. "+ Add tag" writes unknown values back here
 * with a usage counter, the same approach used for skills in user-service, so
 * popular custom tags become suggestions instead of scattering near-duplicates.
 */
export const TAG_STATUSES = ['pending', 'approved', 'rejected'];

const hotspotTagSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 40 },
    isCustom: { type: Boolean, default: false },
    usageCount: { type: Number, default: 0 },

    /**
     * Whether this tag may be suggested to other hosts.
     *
     * A tag typed into "+ Add tag" is stored on the host's own hotspot straight
     * away — it is their words about their own event. Becoming a **suggestion
     * chip shown to everyone else** is a separate thing, and it starts at
     * `pending`, which the public catalog does not return.
     *
     * `pending` is promoted to `approved` automatically once enough separate
     * hotspots carry it (`TAG_APPROVAL_THRESHOLD`), on the theory that a phrase
     * several unconnected hosts reach for is a real one. An admin can approve
     * earlier or reject outright.
     *
     * `rejected` is terminal and deliberately so: without it, a tag an admin
     * removed would be recreated by the next host who typed it, and moderation
     * would be a treadmill. Seeded chips are born `approved`.
     */
    status: { type: String, enum: TAG_STATUSES, default: 'pending', index: true },

    /** Set when a human decides, left null when the threshold promotes. */
    moderatedBy: { type: String, default: null },
    moderatedAt: { type: Date, default: null },

    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform }
);

/** What the public suggestion list is allowed to show. */
hotspotTagSchema.statics.publicFilter = function publicFilter() {
  return { isActive: true, status: 'approved' };
};

export const HotspotTag = mongoose.model('HotspotTag', hotspotTagSchema);
