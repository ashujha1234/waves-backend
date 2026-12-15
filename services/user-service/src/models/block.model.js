import mongoose from 'mongoose';

/**
 * One person blocking another — Settings → Privacy & safety → Blocked users.
 *
 * **Directed**, unlike a connection. A connection is mutual so it is stored once
 * as a sorted pair; a block is something one person did to another, and the
 * Blocked users list is "the people *I* blocked", so who did it is the whole
 * point of the row. If both people block each other that is two rows, and
 * either one unblocking leaves the other's block standing.
 *
 * Enforcement, on the other hand, is **symmetric**: a block in either direction
 * hides each from the other (profile, search, suggestions, cards, connect). That
 * is the only version that works — if blocking only hid *me* from *them*, the
 * person I blocked could still find my profile through their own search, and
 * the block would protect nothing. `utils/blocks.js` is where the union is
 * computed, and `GET /internal/users/{userId}/blocked-ids` hands the same union
 * to other services.
 *
 * Blocking removes any connection or pending request between the two;
 * unblocking does **not** bring it back ("Unblocking doesn't restore a previous
 * connection. You'll both need to connect again.").
 */
const blockSchema = new mongoose.Schema(
  {
    blockerId: { type: String, required: true },
    blockedId: { type: String, required: true, index: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform: (doc, ret) => {
        ret.id = ret._id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// One row per direction, and the Blocked users list (newest first) off the same index.
blockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });
blockSchema.index({ blockerId: 1, createdAt: -1, _id: -1 });

export const Block = mongoose.model('Block', blockSchema);
