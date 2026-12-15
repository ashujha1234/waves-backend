import mongoose from 'mongoose';

import { ADMIN_ROLES } from '../middlewares/adminAccess.js';

/**
 * An invite to the admin console (Team & roles → Invite). AD-1.
 *
 * The link in the email carries a random token; only its SHA-256 is stored,
 * so a database read cannot be turned into a working link. Resend makes a new
 * token (the old link stops working). Accepting turns the address into an
 * admin with `role`; the person then sets up the authenticator app on first
 * sign-in.
 */
const adminInviteSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    role: { type: String, enum: ADMIN_ROLES, required: true },
    tokenHash: { type: String, required: true, unique: true },
    status: {
      type: String,
      enum: ['pending', 'accepted', 'cancelled'],
      default: 'pending',
      index: true,
    },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    lastSentAt: { type: Date, required: true },
    sendCount: { type: Number, default: 1 },
    expiresAt: { type: Date, required: true },
    acceptedAt: Date,
    acceptedUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    cancelledAt: Date,
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

// One live invite per address.
adminInviteSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_invite_per_email' }
);

export const AdminInvite = mongoose.model('AdminInvite', adminInviteSchema);
