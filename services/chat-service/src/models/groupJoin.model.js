import mongoose from 'mongoose';

/**
 * Slice 8: the two ways into a group besides an admin adding you.
 *
 * GroupInvite — an admin invited a person by name; they accept or decline.
 * Unlike "Add members" (slice 4) nobody joins without saying yes.
 *
 * GroupJoinRequest — someone opened a Private group's invite link; admins
 * approve or decline (13 Oct decision #21). One pending request per person
 * per group.
 */
export const INVITE_STATUSES = ['pending', 'accepted', 'declined', 'cancelled'];
export const JOIN_REQUEST_STATUSES = ['pending', 'approved', 'declined', 'withdrawn'];

const groupInviteSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    inviterId: { type: String, required: true },
    inviteeId: { type: String, required: true },
    status: { type: String, enum: INVITE_STATUSES, default: 'pending' },
    // Moves on a resend ("Invited · tap to resend").
    sentAt: { type: Date, default: Date.now },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
groupInviteSchema.index({ inviteeId: 1, status: 1, sentAt: -1 });
groupInviteSchema.index(
  { conversationId: 1, inviteeId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

const joinRequestSchema = new mongoose.Schema(
  {
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    userId: { type: String, required: true },
    status: { type: String, enum: JOIN_REQUEST_STATUSES, default: 'pending' },
    via: { type: String, default: 'link' },
    resolvedBy: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
joinRequestSchema.index({ conversationId: 1, status: 1, createdAt: 1 });
// "My join requests" (GET /chat/join-requests).
joinRequestSchema.index({ userId: 1, status: 1, createdAt: -1 });
joinRequestSchema.index(
  { conversationId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } }
);

export const GroupInvite = mongoose.model('GroupInvite', groupInviteSchema);
export const GroupJoinRequest = mongoose.model('GroupJoinRequest', joinRequestSchema);
