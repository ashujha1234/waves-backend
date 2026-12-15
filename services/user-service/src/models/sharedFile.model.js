import mongoose from 'mongoose';

/**
 * QR file share (QR module, 8 Dec 2026): "Share a document", "Share a photo"
 * and "Share a link" with an expiry. The owner uploads once and gets a QR that
 * holds `{PUBLIC_BASE_URL}/f/<code>`; whoever scans it sees the file's name,
 * size and owner, and can open / download it until it expires or the owner
 * stops sharing.
 *
 * `code` is the public id in the QR. "Generate a new QR" gives the same row a
 * new code (the old QR stops working at once) and a new expiry; the bytes stay.
 *
 * Bytes live under uploads/private/files — never served statically. They are
 * reachable only through GET /files/code/:code/download (signed-in) and the
 * gateway's /f/:code/download (browser), both of which check the row first.
 */
export const FILE_TYPES = ['document', 'photo', 'link'];
export const FILE_EXPIRY = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3, never: null };
// Live (not expired, not stopped) shares one person may hold at once.
export const ACTIVE_FILE_LIMIT = 50;
// After expiry the bytes are kept this long, so "Generate a new QR" still works;
// then they are deleted and the row says `purged`.
export const PURGE_AFTER_MS = 7 * 86400e3;

const sharedFileSchema = new mongoose.Schema(
  {
    ownerId: { type: String, required: true, index: true },
    code: { type: String, required: true, unique: true },
    type: { type: String, enum: FILE_TYPES, required: true },
    // Original file name, or the link itself for type "link".
    name: { type: String, trim: true, maxlength: 200, required: true },
    size: { type: Number, default: 0 },
    mime: { type: String, default: null },
    // uploads/private key; null for a link, and after the bytes are purged.
    storageKey: { type: String, default: null },
    url: { type: String, default: null },
    expiresIn: { type: String, enum: Object.keys(FILE_EXPIRY), required: true },
    expiresAt: { type: Date, default: null },
    stoppedAt: { type: Date, default: null },
    purgedAt: { type: Date, default: null },
    // Times the QR / link was opened (app or browser).
    opens: { type: Number, default: 0 },
    lastOpenedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

sharedFileSchema.index({ ownerId: 1, createdAt: -1 });
sharedFileSchema.index({ expiresAt: 1, purgedAt: 1 });

/** active | expired | stopped */
export const fileStatus = (row, now = new Date()) => {
  if (row.stoppedAt) return 'stopped';
  if (row.expiresAt && row.expiresAt <= now) return 'expired';
  return 'active';
};

export const SharedFile = mongoose.model('SharedFile', sharedFileSchema);
