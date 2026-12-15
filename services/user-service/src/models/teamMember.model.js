import mongoose from 'mongoose';

/**
 * Team cards (BE-7). A verified Business card's owner gives staff — stylists,
 * say — a card showing the business. One row per person per business.
 *
 * The owner sets everything on a team card: the person's name and role, and the
 * business name, logo and contact rows come from the Business card itself, so a
 * logo change reaches every team card at once. The member fills in nothing.
 * A team card is not one of the member's own cards and does not use one of
 * their five slots.
 *
 * Two ways in:
 * - by phone (`via: 'phone'`): invited → joined, or declined / cancelled /
 *   expired. The invite reaches whoever holds that verified phone on Chum, now
 *   or after they sign up with it.
 * - by the business's 24-hour invite QR (`via: 'qr'`), scanned at the business:
 *   joined straight away, named from the scanner's profile.
 *
 * Ends: removed by the owner, left by the member, closed with the business.
 */
export const TEAM_STATUSES = ['invited', 'joined', 'declined', 'cancelled', 'removed', 'left', 'closed'];
export const ACTIVE_TEAM_STATUSES = ['invited', 'joined'];
export const TEAM_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
export const TEAM_RESEND_AFTER_MS = 60 * 1000;
export const MAX_TEAM_SIZE = 100;

const teamMemberSchema = new mongoose.Schema(
  {
    businessCardId: { type: mongoose.Schema.Types.ObjectId, ref: 'Card', required: true, index: true },
    ownerId: { type: String, required: true, index: true },
    // E.164. Null only for a QR join by someone with no verified phone.
    phone: { type: String, default: null },
    memberUserId: { type: String, default: null, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    role: { type: String, trim: true, maxlength: 60, default: 'Team member' },
    via: { type: String, enum: ['phone', 'qr'], default: 'phone' },
    status: { type: String, enum: TEAM_STATUSES, default: 'invited' },
    invitedAt: { type: Date, default: null },
    inviteExpiresAt: { type: Date, default: null },
    joinedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    // The team card's public handle (scan / link), like a card's slug.
    slug: { type: String, unique: true, sparse: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = String(ret._id);
        ret.businessCardId = String(ret.businessCardId);
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One live row per person per business — by phone, and by account.
teamMemberSchema.index(
  { businessCardId: 1, phone: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ACTIVE_TEAM_STATUSES }, phone: { $type: 'string' } } }
);
teamMemberSchema.index(
  { businessCardId: 1, memberUserId: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ACTIVE_TEAM_STATUSES }, memberUserId: { $type: 'string' } } }
);
teamMemberSchema.index({ phone: 1, status: 1 });

/**
 * "+91 98220 41567", "9822041567", "919822041567" → "+919822041567". A bare
 * 10-digit number is taken as Indian (the app's hint and audience). Null when it
 * cannot be a phone number.
 */
export const normalizePhone = (raw) => {
  const text = String(raw ?? '').trim();
  const digits = text.replace(/\D/g, '');
  if (text.startsWith('+')) return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  return null;
};

export const TeamMember = mongoose.model('TeamMember', teamMemberSchema);
