import mongoose from 'mongoose';

/**
 * Admin audit log (AD-2) — "Every moderator action, permanent and exportable.
 * Retained for 7 years · exports are logged."
 *
 * Written by auth-service itself (console sign-in, team, settings) and by the
 * other services through POST /internal/audit (utils/auditClient.js there).
 * Append-only: the model refuses updates and deletes, there is no TTL and no
 * API to change an entry. "Reversible" is information for the reader (can the
 * action be undone from its own screen), not an undo button.
 */
export const AUDIT_CATEGORIES = [
  'refunds', // money back, releases, holds
  'enforcement', // warn, strike, suspend, ban, restore
  'verification', // KYC, business, payout KYC
  'moderation', // reports, takedowns, card hide/restore
  'catalog', // industries, interests, activities, tags, requirements
  'support', // tickets, help articles
  'team', // invites, roles, 2-step resets
  'settings', // console settings
  'access', // console sign-in
  'export', // CSV exports
  'other',
];
export const AUDIT_TONES = ['danger', 'success', 'warning', 'neutral', 'system'];

const auditLogSchema = new mongoose.Schema(
  {
    actor: {
      type: { type: String, enum: ['admin', 'system'], required: true },
      id: String,
      // Snapshots: the log must still read right after a rename or removal.
      name: String,
      email: String,
      adminRole: String,
    },
    action: { type: String, required: true, trim: true, maxlength: 80 }, // e.g. kyc.approved
    summary: { type: String, required: true, trim: true, maxlength: 300 }, // "Approved verification"
    tone: { type: String, enum: AUDIT_TONES, default: 'neutral' },
    category: { type: String, enum: AUDIT_CATEGORIES, default: 'other', index: true },
    target: {
      type: { type: String, trim: true, maxlength: 40 }, // user, hotspot, card, kyc, …
      id: { type: String, trim: true, maxlength: 120 },
      label: { type: String, trim: true, maxlength: 300 }, // "Football match · Rahul Mehta"
    },
    caseId: { type: String, trim: true, maxlength: 60 }, // R-4471, SP-2291 …
    reversible: { type: Boolean, default: false },
    amountMinor: Number,
    reason: { type: String, trim: true, maxlength: 1000 },
    changes: [
      {
        _id: false,
        field: String,
        label: String,
        from: mongoose.Schema.Types.Mixed,
        to: mongoose.Schema.Types.Mixed,
      },
    ],
    meta: mongoose.Schema.Types.Mixed,
    service: { type: String, default: 'auth-service' },
    request: { ip: String, userAgent: String, method: String, path: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ category: 1, createdAt: -1 });
auditLogSchema.index({ 'actor.id': 1, createdAt: -1 });
auditLogSchema.index({ 'target.id': 1, createdAt: -1 });
auditLogSchema.index({ caseId: 1 });

const refuse = function refuse(next) {
  next(new Error('The audit log is append-only.'));
};
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'findOneAndReplace']) {
  auditLogSchema.pre(op, refuse);
}
auditLogSchema.pre('save', function onlyNew(next) {
  if (!this.isNew) return next(new Error('The audit log is append-only.'));
  return next();
});

export const AuditLog = mongoose.model('AuditLog', auditLogSchema);
