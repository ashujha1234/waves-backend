import mongoose from 'mongoose';

/**
 * The six rows on the Report screen, in the order the design draws them. Keys,
 * not labels, so a copy change on the app never invalidates stored reports.
 */
export const HOTSPOT_REPORT_REASONS = [
  { key: 'misleading_details', label: 'Misleading or wrong details' },
  { key: 'payment_problem', label: 'Payment or refund problem' },
  { key: 'unsafe_behaviour', label: 'Unsafe or threatening behaviour' },
  { key: 'inappropriate_content', label: 'Inappropriate content' },
  { key: 'never_happened', label: 'It never happened' },
  { key: 'other', label: 'Something else' },
];
export const HOTSPOT_REPORT_REASON_KEYS = HOTSPOT_REPORT_REASONS.map((r) => r.key);

// AD-5: in_review = a moderator took the case (assigned / evidence asked).
// Console tabs: Open = open, In review = in_review, Resolved = actioned (+ old
// reviewed), Dismissed = dismissed.
export const HOTSPOT_REPORT_STATUSES = ['open', 'in_review', 'reviewed', 'dismissed', 'actioned'];
/** Reports still waiting on a decision. */
export const ACTIVE_REPORT_STATUSES = ['open', 'in_review'];
export const REPORT_SEVERITIES = ['high', 'medium', 'low'];
/** Severity a new report starts with; a moderator can change it. */
export const severityForReason = (reason) =>
  ({ unsafe_behaviour: 'high', payment_problem: 'high', misleading_details: 'medium', never_happened: 'medium', inappropriate_content: 'medium' })[reason] ?? 'low';
export const REPORT_OUTCOMES = ['warned', 'refunded', 'removed', 'dismissed'];
export const CASE_ACTIVITY_KINDS = ['filed', 'refiled', 'assigned', 'decision', 'note', 'notified', 'severity', 'reopened', 'evidence'];
/** Screenshots a reporter can attach to one report. */
export const MAX_REPORT_EVIDENCE = 5;

const hotspotReportSchema = new mongoose.Schema(
  {
    hotspot: { type: mongoose.Schema.Types.ObjectId, ref: 'Hotspot', required: true, index: true },
    // Copied off the hotspot so the admin queue can group by host without a join,
    // and so the row still names the host if the hotspot is later deleted.
    hostUserId: { type: String, required: true, index: true },
    reporterUserId: { type: String, required: true, index: true },
    reason: { type: String, enum: HOTSPOT_REPORT_REASON_KEYS, required: true },
    note: { type: String, trim: true, maxlength: 500 },

    status: { type: String, enum: HOTSPOT_REPORT_STATUSES, default: 'open', index: true },
    reviewedBy: String,
    reviewedAt: Date,
    adminNote: { type: String, trim: true, maxlength: 500 },

    /**
     * AD-5 case handling (admin console only, never in app responses).
     * caseRef 'R-4401' is what moderators quote; severity starts from the
     * reason; activity is the case timeline (notes are internal).
     */
    caseRef: { type: String, default: undefined },
    severity: { type: String, enum: [...REPORT_SEVERITIES, null], default: null },
    assignee: { type: String, default: null },
    assignedAt: { type: Date, default: null },
    outcome: { type: String, enum: [...REPORT_OUTCOMES, null], default: null },
    decision: {
      kind: { type: String, default: null },
      reason: { type: String, trim: true, maxlength: 500, default: null },
      by: { type: String, default: null },
      at: { type: Date, default: null },
      strike: { type: Boolean, default: null },
    },
    evidenceRequest: {
      message: { type: String, trim: true, maxlength: 1000, default: null },
      requestedAt: { type: Date, default: null },
      dueAt: { type: Date, default: null },
    },
    /**
     * Screenshots from the reporter. Stored in the private upload folder (not
     * served publicly); the console gets short-lived signed links.
     */
    evidence: [
      {
        key: { type: String, required: true },
        mimeType: { type: String, default: null },
        size: { type: Number, default: 0 },
        by: { type: String, default: null },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    activity: [
      {
        _id: false,
        kind: { type: String, enum: CASE_ACTIVITY_KINDS },
        title: { type: String, maxlength: 300 },
        meta: { type: String, maxlength: 1000, default: null },
        by: { type: String, default: null },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.id = String(ret._id);
        ret.hotspotId = String(ret.hotspot);
        delete ret._id;
        delete ret.__v;
        delete ret.hotspot;
        return ret;
      },
    },
  }
);

// One report per person per hotspot. Reporting again updates the reason and the
// note instead of weighting the queue with duplicates.
hotspotReportSchema.index({ hotspot: 1, reporterUserId: 1 }, { unique: true });
hotspotReportSchema.index({ status: 1, createdAt: -1 });
hotspotReportSchema.index({ caseRef: 1 }, { unique: true, partialFilterExpression: { caseRef: { $type: 'string' } } });

/**
 * Every save (new report, re-report, any admin decision, reopen) tells the
 * listeners which hotspot changed. utils/reportHold.js listens and holds or
 * releases the host's payout. A listener, not an import, to avoid a cycle.
 */
const savedListeners = new Set();
export const onReportSaved = (fn) => savedListeners.add(fn);
hotspotReportSchema.post('save', (doc) => {
  for (const fn of savedListeners) {
    try { fn(doc.hotspot); } catch { /* a listener never breaks the save */ }
  }
});

export const HotspotReport = mongoose.model('HotspotReport', hotspotReportSchema);
