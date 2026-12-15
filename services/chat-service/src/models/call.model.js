import mongoose from 'mongoose';

/**
 * Slice 9: one call, from the first ring to the end, and afterwards the row
 * every participant's call history reads.
 *
 * Signalling only. Audio and video travel phone ↔ Agora; this row says who was
 * rung, who is in, and how it ended. Everyone rung is a participant from the
 * start (13 Oct decision #6: a group call rings every member), so the history
 * of each of them is a query on `participants.userId`.
 *
 * A participant's `state` moves:
 *
 *   ringing → joined → left
 *   ringing → declined | missed (30 s, or the caller gave up)
 *   busy    (already on another call when rung; never rang)
 *   full    (accepted when 8 were already in)
 *
 * A group participant who declined, missed or left may join again while the
 * call goes on.
 */
export const CALL_MEDIA = ['voice', 'video'];
export const CALL_STATUSES = ['ringing', 'ongoing', 'ended'];
export const PARTICIPANT_STATES = ['ringing', 'joined', 'left', 'declined', 'missed', 'busy', 'full'];
/**
 * How a call ended, for everyone: `completed` (it was answered), `cancelled`
 * (the caller hung up before anyone answered), `no_answer`, `declined`,
 * `busy`, `blocked` (a block between the two people of a 1:1).
 */
export const END_REASONS = ['completed', 'cancelled', 'no_answer', 'declined', 'busy', 'blocked'];

const participantSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    // The number this person joins the Agora channel with. Unique within the
    // call; the app maps a video tile back to a person with it.
    agoraUid: { type: Number, required: true },
    state: { type: String, enum: PARTICIPANT_STATES, required: true },
    invitedBy: { type: String, default: null },
    invitedAt: { type: Date, default: Date.now },
    // When the ring stops by itself. Null once it is not ringing.
    ringUntil: { type: Date, default: null },
    // The first time this person was in, and when they last left.
    joinedAt: { type: Date, default: null },
    leftAt: { type: Date, default: null },
    // Since when they are in this time (a group call can be left and rejoined);
    // "the first 8 in" ranks by it.
    inSince: { type: Date, default: null },
    // The app's last heartbeat while in. A phone that crashed or lost its
    // network stops sending, and is taken out after CALL_STALE_SECONDS so
    // nobody stays "busy" for ever.
    lastSeenAt: { type: Date, default: null },
    // Name and photo when they were rung, for events (no viewer token there)
    // and for history search. Reads with a token show the current ones.
    displayName: { type: String, default: null },
    avatarUrl: { type: String, default: null },
    // 1–5 from the Call Ended screen. Optional; one per person.
    rating: { type: Number, default: null },
    ratedAt: { type: Date, default: null },
  },
  { _id: false }
);

const callSchema = new mongoose.Schema(
  {
    // The chat it was started from: the 1:1 or the group. Redial goes here.
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    conversationKind: { type: String, enum: ['direct', 'group', 'hotspot'], required: true },
    // A group chat's call, or a 1:1 call someone added people to.
    isGroup: { type: Boolean, default: false },
    // Group title and photo when the call started (a 1:1 has neither).
    title: { type: String, default: null },
    avatarKey: { type: String, default: null },
    // Hotspot group: the hotspot cover URL (a hotspot chat has no avatarKey).
    avatarUrl: { type: String, default: null },

    media: { type: String, enum: CALL_MEDIA, required: true },
    // The Agora channel name: "call_<id>".
    channel: { type: String, required: true },
    initiatorId: { type: String, required: true },
    status: { type: String, enum: CALL_STATUSES, default: 'ringing' },
    endReason: { type: String, enum: [...END_REASONS, null], default: null },
    // The first answer; duration counts from here.
    answeredAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    durationSec: { type: Number, default: 0 },

    participants: { type: [participantSchema], default: [] },
    // The next agoraUid to hand out.
    nextUid: { type: Number, default: 1 },

    // Made by the app, so a retried "start call" does not ring twice.
    clientCallId: { type: String, default: undefined },
    // "Delete" / "Clear call log" — per person, the call itself stays for the others.
    hiddenFor: { type: [String], default: undefined },
  },
  { timestamps: true }
);

// History: one person's calls, newest first.
callSchema.index({ 'participants.userId': 1, createdAt: -1, _id: -1 });
// Live calls: busy checks, ring timeouts.
callSchema.index({ status: 1, 'participants.ringUntil': 1 });
callSchema.index({ conversationId: 1, status: 1 });
callSchema.index(
  { initiatorId: 1, clientCallId: 1 },
  { unique: true, partialFilterExpression: { clientCallId: { $type: 'string' } } }
);

export const Call = mongoose.model('Call', callSchema);

/** "Remind me" on an incoming call: one push to call back, an hour later. */
const reminderSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    callId: { type: mongoose.Schema.Types.ObjectId, ref: 'Call', required: true },
    conversationId: { type: mongoose.Schema.Types.ObjectId, required: true },
    // Who to call back: the caller, as they were on the call.
    callerId: { type: String, required: true },
    callerName: { type: String, default: null },
    callerAvatarUrl: { type: String, default: null },
    media: { type: String, enum: CALL_MEDIA, required: true },
    isGroup: { type: Boolean, default: false },
    title: { type: String, default: null },
    remindAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'sent', 'cancelled'], default: 'pending' },
    sentAt: { type: Date, default: null },
    lockedUntil: { type: Date, default: null },
  },
  { timestamps: true }
);

reminderSchema.index({ status: 1, remindAt: 1 });
reminderSchema.index({ userId: 1, status: 1, remindAt: 1 });
// One reminder per person per call.
reminderSchema.index({ userId: 1, callId: 1 }, { unique: true });

export const CallReminder = mongoose.model('CallReminder', reminderSchema);
