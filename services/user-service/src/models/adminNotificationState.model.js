import mongoose from 'mongoose';

/**
 * Admin console bell (AD-15): which items each console user has marked read.
 *
 * Items are not stored: they are worked out from the queues on every request
 * (high-severity reports, IDs waiting, ...). An item's key changes when what it
 * says changes ("3 IDs waiting" → "4 IDs waiting"), so a read mark only hides
 * that exact version. Old keys drop off (last READ_KEEP kept).
 */
export const READ_KEEP = 300;

const adminNotificationStateSchema = new mongoose.Schema(
  {
    adminId: { type: String, required: true, unique: true },
    read: {
      type: [{ _id: false, key: { type: String, required: true, maxlength: 200 }, at: { type: Date, default: Date.now } }],
      default: [],
    },
  },
  { timestamps: true }
);

export const AdminNotificationState = mongoose.model('AdminNotificationState', adminNotificationStateSchema);
