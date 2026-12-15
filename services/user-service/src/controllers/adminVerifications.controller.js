import { auditReq } from '../middlewares/adminAudit.js';
import { Country, DocumentType } from '../models/catalog.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { Profile } from '../models/profile.model.js';
import { getAuthAccount, getConsoleSettings } from '../services/adminUsers.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl, buildSignedUrl } from '../utils/storage.js';

/**
 * AD-9 Identity verification — the console's ID check page.
 *
 * The app sends one submission: the front of an ID, and the back when that
 * document has one (POST /users/me/kyc). It is stored as one KycDocument row per
 * side with the same userId + submittedAt. The old per-row queue
 * (/admin/kyc) let a reviewer approve one side and forget the other; this works
 * on the whole submission. Its id is the front row's id.
 *
 * Status on this page:
 *   waiting   pending / in_review, one side decided and the other not, or the
 *             team asked for a clearer photo and the user has not sent it yet
 *   approved  every side verified
 *   rejected  rejected (not a clearer-photo request)
 *
 * The app takes no selfie, so there is no face match: `selfieMatch` is null and
 * the face check says so. Nothing reads the document's text either, so name,
 * number and expiry are checked by eye against the profile.
 *
 * "Ask for a clearer photo" is sent to the app as a rejection with that reason
 * (kyc_rejected: the app already shows the reason and lets the user upload
 * again). The console keeps it in Waiting until the new upload arrives.
 */

const OVERDUE_HOURS = 24;
const TABS = ['waiting', 'approved', 'rejected'];
const RETAKE_REASON = 'Please upload a clearer photo of your ID. We could not read it.';
const H = 3_600_000;

const refOf = (id) => `IDV-${String(id).slice(-6).toUpperCase()}`;

// --- submissions ------------------------------------------------------------------

/** KycDocument rows -> submissions (same user + submittedAt), front first. */
const groupSubmissions = (rows) => {
  const map = new Map();
  for (const r of rows) {
    const key = `${r.userId}|${r.submittedAt ? new Date(r.submittedAt).getTime() : String(r._id)}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  return [...map.values()].map((docs) => docs.sort((a, b) => (a.side === 'front' ? -1 : b.side === 'front' ? 1 : 0)));
};

const stateOf = (docs) => {
  const statuses = docs.map((d) => d.status);
  const retake = docs.some((d) => d.status === 'rejected' && d.console?.retakeRequestedAt);
  if (retake) return { status: 'waiting', retakeRequested: true, partlyApproved: false };
  if (statuses.includes('rejected')) return { status: 'rejected', retakeRequested: false, partlyApproved: false };
  if (statuses.every((s) => s === 'verified')) return { status: 'approved', retakeRequested: false, partlyApproved: false };
  return { status: 'waiting', retakeRequested: false, partlyApproved: statuses.includes('verified') };
};

const ageOn = (dob, now = new Date()) => {
  if (!dob) return null;
  const d = new Date(dob);
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age;
};

const normName = (s) => String(s ?? '').toLowerCase().replace(/[^a-zऀ-ॿ ]/g, '').replace(/\s+/g, ' ').trim();
const dayKey = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** Verified accounts with the same name and date of birth as this person. */
const findLookalikes = async (profiles) => {
  const wanted = profiles.filter((p) => p?.fullName && p?.dateOfBirth);
  if (!wanted.length) return new Map();
  const dobs = [...new Set(wanted.map((p) => new Date(p.dateOfBirth).getTime()))].map((t) => new Date(t));
  const sameDob = await Profile.find({ dateOfBirth: { $in: dobs } }).select('userId fullName dateOfBirth username').lean();
  if (!sameDob.length) return new Map();
  const verified = new Set(await KycDocument.distinct('userId', { status: 'verified', userId: { $in: sameDob.map((p) => p.userId) } }));
  const out = new Map();
  for (const p of wanted) {
    const hits = sameDob.filter(
      (o) => o.userId !== p.userId && verified.has(o.userId) && dayKey(o.dateOfBirth) === dayKey(p.dateOfBirth) && normName(o.fullName) === normName(p.fullName)
    );
    if (hits.length) out.set(p.userId, hits.map((h) => ({ userId: h.userId, username: h.username ?? null })));
  }
  return out;
};

const loadContext = async (subs) => {
  const userIds = [...new Set(subs.map((docs) => docs[0].userId))];
  const [profiles, types, countries] = await Promise.all([
    Profile.find({ userId: { $in: userIds } }).select('userId fullName displayName username avatarKey dateOfBirth location createdAt').lean(),
    DocumentType.find({}).select('countryCode slug label requiresBackSide').lean(),
    Country.find({}).select('code name').lean(),
  ]);
  const byUser = new Map(profiles.map((p) => [p.userId, p]));
  const reviewerIds = [...new Set(subs.flatMap((docs) => docs.map((d) => d.console?.retakeRequestedBy ?? d.reviewedBy)).filter(Boolean))].slice(0, 30);
  const reviewerRows = await Promise.all(reviewerIds.map((id) => getAuthAccount(id)));
  const reviewers = new Map(reviewerIds.map((id, i) => [id, reviewerRows[i].ok ? (reviewerRows[i].data?.name ?? reviewerRows[i].data?.email ?? null) : null]));
  return {
    byUser,
    typeOf: (cc, slug) => types.find((t) => t.countryCode === cc && t.slug === slug) ?? null,
    countryName: (cc) => countries.find((c) => c.code === cc)?.name ?? cc,
    reviewers,
    lookalikes: await findLookalikes(profiles),
  };
};

const flagsOf = (row) => {
  const flags = [];
  if (row.lookalikes.length) flags.push('possible_duplicate');
  if (row.age !== null && row.age < row.minimumAge) flags.push('under_age');
  if (row.age === null) flags.push('no_birth_date');
  if (row.missingBack) flags.push('missing_back');
  if (row.partlyApproved) flags.push('half_approved');
  if (row.retakeRequested) flags.push('clearer_photo_asked');
  if (row.status === 'waiting' && !row.retakeRequested && row.submittedHours >= OVERDUE_HOURS) flags.push('over_24h');
  return flags;
};

export const FLAG_LABELS = {
  possible_duplicate: 'Possible duplicate',
  under_age: 'Under age',
  no_birth_date: 'No birth date',
  missing_back: 'Back side missing',
  half_approved: 'One side approved',
  clearer_photo_asked: 'Clearer photo asked',
  over_24h: 'Over 24h',
};

const rowOf = (docs, ctx, minimumAge) => {
  const front = docs[0];
  const p = ctx.byUser.get(front.userId) ?? null;
  const type = ctx.typeOf(front.countryCode, front.documentType);
  const state = stateOf(docs);
  const decided = docs.find((d) => d.status === 'verified' || d.status === 'rejected');
  const reviewerId = docs.find((d) => d.console?.retakeRequestedBy)?.console.retakeRequestedBy ?? decided?.reviewedBy ?? null;
  const submittedAt = front.submittedAt ?? front.createdAt;
  const row = {
    id: String(front._id),
    ref: refOf(front._id),
    user: p
      ? { userId: p.userId, name: p.fullName || p.displayName || null, username: p.username ?? null, avatarUrl: buildPublicUrl(p.avatarKey) }
      : { userId: front.userId, name: null, username: null, avatarUrl: null },
    document: {
      countryCode: front.countryCode,
      country: ctx.countryName(front.countryCode),
      type: front.documentType,
      label: type?.label ?? front.documentType,
      sides: docs.map((d) => d.side),
      requiresBackSide: Boolean(type?.requiresBackSide),
    },
    submittedAt,
    submittedHours: Math.max(0, Math.floor((Date.now() - new Date(submittedAt).getTime()) / H)),
    status: state.status,
    retakeRequested: state.retakeRequested,
    partlyApproved: state.partlyApproved,
    selfieMatch: null,
    age: ageOn(p?.dateOfBirth),
    minimumAge,
    missingBack: Boolean(type?.requiresBackSide) && !docs.some((d) => d.side === 'back'),
    lookalikes: ctx.lookalikes.get(front.userId) ?? [],
    reviewedBy: reviewerId ? { id: reviewerId, name: ctx.reviewers.get(reviewerId) ?? null } : null,
    reviewedAt: state.retakeRequested ? docs.find((d) => d.console?.retakeRequestedAt)?.console.retakeRequestedAt : (decided?.reviewedAt ?? null),
    rejectionReason: state.status === 'rejected' ? (docs.find((d) => d.rejectionReason)?.rejectionReason ?? null) : null,
    retakeNote: state.retakeRequested ? (docs.find((d) => d.console?.note)?.console.note ?? null) : null,
  };
  const flags = flagsOf(row);
  return {
    ...row,
    flags: flags.map((key) => ({ key, label: FLAG_LABELS[key] })),
    actions: {
      approve: row.status === 'waiting',
      reject: row.status === 'waiting',
      askClearerPhoto: row.status === 'waiting' && !row.retakeRequested,
      undo: row.status !== 'waiting' || row.retakeRequested,
    },
  };
};

const minimumAgeNow = async () => {
  const r = await getConsoleSettings();
  const v = Number(r.ok ? r.data?.minimumAge : NaN);
  return Number.isFinite(v) ? v : 18;
};

const loadAllSubmissions = async () => {
  const rows = await KycDocument.find({ status: { $ne: 'draft' } }).lean();
  return groupSubmissions(rows);
};

/** AD-15 export: every submission as a list row (all tabs). */
export const allVerificationRows = async () => {
  const subs = await loadAllSubmissions();
  const [ctx, minimumAge] = await Promise.all([loadContext(subs), minimumAgeNow()]);
  return subs.map((docs) => rowOf(docs, ctx, minimumAge));
};

// --- list + stats --------------------------------------------------------------------

/**
 * GET /admin/verifications?tab=waiting|approved|rejected&q=&document=&flag=&page&limit
 * Waiting: oldest first (who has waited longest). Approved / rejected: newest decision first.
 */
export const listVerifications = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'waiting');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const q = String(req.query.q ?? '').trim().toLowerCase();
  const doc = req.query.document ? String(req.query.document) : null;
  const flag = req.query.flag ? String(req.query.flag) : null;

  const subs = await loadAllSubmissions();
  const [ctx, minimumAge] = await Promise.all([loadContext(subs), minimumAgeNow()]);
  let rows = subs.map((docs) => rowOf(docs, ctx, minimumAge));
  rows = rows.filter(
    (r) =>
      (!q || [r.user.name, r.user.username, r.ref, r.document.label].filter(Boolean).join(' ').toLowerCase().includes(q)) &&
      (!doc || r.document.type === doc) &&
      (!flag || r.flags.some((f) => f.key === flag))
  );
  const counts = Object.fromEntries(TABS.map((t) => [t, rows.filter((r) => r.status === t).length]));
  rows = rows.filter((r) => r.status === tab);
  rows.sort((a, b) =>
    tab === 'waiting'
      ? new Date(a.submittedAt) - new Date(b.submittedAt)
      : new Date(b.reviewedAt ?? 0) - new Date(a.reviewedAt ?? 0)
  );
  res.status(200).json({
    success: true,
    data: rows.slice((page - 1) * limit, page * limit),
    meta: { page, limit, total: rows.length, totalPages: Math.max(1, Math.ceil(rows.length / limit)), counts, tab },
  });
});

/** GET /admin/verifications/stats — header numbers and the sidebar badge. */
export const verificationStats = asyncHandler(async (req, res) => {
  const subs = await loadAllSubmissions();
  const states = subs.map((docs) => ({ docs, ...stateOf(docs), submittedAt: docs[0].submittedAt ?? docs[0].createdAt, reviewedAt: docs.find((d) => d.reviewedAt)?.reviewedAt }));
  const week = Date.now() - 7 * 24 * H;
  const waiting = states.filter((s) => s.status === 'waiting');
  const decided30 = states.filter((s) => s.status === 'approved' && s.reviewedAt && new Date(s.reviewedAt).getTime() >= Date.now() - 30 * 24 * H);
  const waits = decided30.map((s) => (new Date(s.reviewedAt) - new Date(s.submittedAt)) / H).filter((h) => h >= 0);
  res.status(200).json({
    success: true,
    data: {
      waiting: waiting.length,
      waitingForUser: waiting.filter((s) => s.retakeRequested).length,
      overdue: waiting.filter((s) => !s.retakeRequested && Date.now() - new Date(s.submittedAt).getTime() >= OVERDUE_HOURS * H).length,
      approved: states.filter((s) => s.status === 'approved').length,
      rejected: states.filter((s) => s.status === 'rejected').length,
      approvedLast7Days: states.filter((s) => s.status === 'approved' && new Date(s.reviewedAt ?? 0).getTime() >= week).length,
      rejectedLast7Days: states.filter((s) => s.status === 'rejected' && new Date(s.reviewedAt ?? 0).getTime() >= week).length,
      averageWaitHours: waits.length ? Math.round((waits.reduce((a, b) => a + b, 0) / waits.length) * 10) / 10 : null,
      overdueAfterHours: OVERDUE_HOURS,
    },
  });
});

// --- one submission ------------------------------------------------------------------

const loadSubmission = async (id) => {
  const front = await KycDocument.findById(id).catch(() => null);
  if (!front || front.status === 'draft') throw new ApiError(404, 'Verification not found', undefined, 'VERIFICATION_NOT_FOUND');
  const docs = await KycDocument.find({ userId: front.userId, submittedAt: front.submittedAt });
  const [first] = groupSubmissions(docs.map((d) => d.toObject()));
  if (String(first[0]._id) !== String(front._id)) {
    // Asked by the back row's id: answer with the submission's own id.
    throw new ApiError(404, 'Verification not found', { id: String(first[0]._id) }, 'VERIFICATION_NOT_FOUND');
  }
  return { docs, rows: first };
};

const checksOf = (row) => {
  const name = row.user.name;
  return [
    { key: 'face', label: 'Face match', value: 'Not available: the app does not take a selfie yet', tone: 'neutral' },
    { key: 'name', label: 'Name', value: name ? `Check by eye: profile name is "${name}"` : 'No name on the profile', tone: name ? 'neutral' : 'warning' },
    row.age === null
      ? { key: 'age', label: 'Age', value: 'No birth date on the profile', tone: 'warning' }
      : row.age < row.minimumAge
        ? { key: 'age', label: 'Age', value: `${row.age} by the profile, under ${row.minimumAge}`, tone: 'danger' }
        : { key: 'age', label: 'Age', value: `${row.age} by the profile (${row.minimumAge}+)`, tone: 'success' },
    row.missingBack
      ? { key: 'document', label: 'Document', value: `${row.document.label}: back side missing`, tone: 'danger' }
      : { key: 'document', label: 'Document', value: `${row.document.label} (${row.document.country}): ${row.document.sides.join(' + ')}. Check it is readable and not expired.`, tone: 'neutral' },
    row.lookalikes.length
      ? { key: 'duplicates', label: 'Duplicates', value: `Same name and birth date as ${row.lookalikes.length} verified account${row.lookalikes.length === 1 ? '' : 's'}`, tone: 'danger' }
      : { key: 'duplicates', label: 'Duplicates', value: 'No verified account with the same name and birth date', tone: 'success' },
  ];
};

/**
 * GET /admin/verifications/:id — the submission, its scans (signed links, 5 min,
 * opened with the console token: fetch them as a blob), the checks and the profile.
 * Opening it does not lock the user's upload (the old /admin/kyc/:id does).
 */
export const getVerification = asyncHandler(async (req, res) => {
  const { docs, rows } = await loadSubmission(req.params.id);
  const [ctx, minimumAge] = await Promise.all([loadContext([rows]), minimumAgeNow()]);
  const row = rowOf(rows, ctx, minimumAge);
  const p = ctx.byUser.get(rows[0].userId);
  res.status(200).json({
    success: true,
    data: {
      ...row,
      files: docs.map((d) => ({
        side: d.side,
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        url: buildSignedUrl(d.fileKey, `/api/v1/admin/kyc/${d.id}/file`),
      })),
      checks: checksOf(row),
      profile: p
        ? { fullName: p.fullName ?? null, displayName: p.displayName ?? null, dateOfBirth: p.dateOfBirth ?? null, city: p.location?.city ?? null, joinedAt: p.createdAt ?? null }
        : null,
      document: { ...row.document, number: null, expiry: null, note: 'Nothing reads the document text: compare it with the profile by eye.' },
      privacy: 'ID scans are private: the links expire in a few minutes and every decision is in the audit log. Scans are deleted with the account.',
    },
  });
});

const audit = (req, res, row, entry) => {
  auditReq(req, {
    category: 'verification',
    target: { type: 'kyc', id: row.id, label: `${row.ref} · ${row.user.name ?? row.user.username ?? row.user.userId}` },
    caseId: row.ref,
    service: 'user-service',
    ...entry,
  });
  res.locals.audited = true;
};

const answer = async (req, res, message) => {
  const { rows } = await loadSubmission(req.params.id);
  const [ctx, minimumAge] = await Promise.all([loadContext([rows]), minimumAgeNow()]);
  const row = rowOf(rows, ctx, minimumAge);
  return { row, send: () => res.status(200).json({ success: true, message, data: row }) };
};

const requireWaiting = (row) => {
  if (row.status !== 'waiting') {
    throw new ApiError(409, `This verification is already ${row.status}. Undo it first.`, undefined, 'ALREADY_DECIDED');
  }
};

const current = async (req) => {
  const { docs, rows } = await loadSubmission(req.params.id);
  const [ctx, minimumAge] = await Promise.all([loadContext([rows]), minimumAgeNow()]);
  return { docs, row: rowOf(rows, ctx, minimumAge) };
};

/** POST /admin/verifications/:id/approve — every side verified; the user gets kyc_verified. */
export const approveVerification = asyncHandler(async (req, res) => {
  const { docs, row } = await current(req);
  requireWaiting(row);
  const now = new Date();
  await KycDocument.updateMany(
    { _id: { $in: docs.map((d) => d._id) } },
    { $set: { status: 'verified', reviewedAt: now, reviewedBy: String(req.user.id), console: null }, $unset: { rejectionReason: 1 } }
  );
  notify({
    userId: row.user.userId,
    type: 'kyc_verified',
    subject: { kind: 'connection', id: row.id, preview: 'Your identity has been verified.' },
    deepLink: null,
  });
  const out = await answer(req, res, 'Verification approved.');
  audit(req, res, out.row, { action: 'kyc.approved', summary: `Approved ID verification (${row.document.label})`, tone: 'success', reversible: true });
  out.send();
});

/** POST /admin/verifications/:id/reject { reason } — the user is told why (kyc_rejected) and can upload again. */
export const rejectVerification = asyncHandler(async (req, res) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new ApiError(400, 'Give a reason the user can act on', { reason: '3 to 500 characters' }, 'VALIDATION_FAILED');
  }
  const { docs, row } = await current(req);
  requireWaiting(row);
  const now = new Date();
  await KycDocument.updateMany(
    { _id: { $in: docs.map((d) => d._id) } },
    { $set: { status: 'rejected', reviewedAt: now, reviewedBy: String(req.user.id), rejectionReason: reason, console: null } }
  );
  notify({
    userId: row.user.userId,
    type: 'kyc_rejected',
    subject: { kind: 'connection', id: row.id, preview: reason },
    deepLink: '/profile/verification',
  });
  const out = await answer(req, res, 'Verification rejected. The user is told why.');
  audit(req, res, out.row, { action: 'kyc.rejected', summary: `Rejected ID verification (${row.document.label})`, tone: 'danger', reversible: true, reason });
  out.send();
});

/**
 * POST /admin/verifications/:id/request-photo { note? } — "Ask for a clearer
 * photo". The app gets a rejection with the reason (its existing re-upload
 * flow); the console keeps it in Waiting until the new upload replaces it.
 */
export const requestClearerPhoto = asyncHandler(async (req, res) => {
  const note = req.body?.note ? String(req.body.note).trim().slice(0, 500) : null;
  const { docs, row } = await current(req);
  requireWaiting(row);
  if (row.retakeRequested) throw new ApiError(409, 'A clearer photo was already asked for', undefined, 'ALREADY_REQUESTED');
  const now = new Date();
  const reason = note ? `${RETAKE_REASON} ${note}`.slice(0, 500) : RETAKE_REASON;
  await KycDocument.updateMany(
    { _id: { $in: docs.map((d) => d._id) } },
    {
      $set: {
        status: 'rejected',
        reviewedAt: now,
        reviewedBy: String(req.user.id),
        rejectionReason: reason,
        console: { retakeRequestedAt: now, retakeRequestedBy: String(req.user.id), note },
      },
    }
  );
  notify({
    userId: row.user.userId,
    type: 'kyc_rejected',
    subject: { kind: 'connection', id: row.id, preview: reason },
    deepLink: '/profile/verification',
  });
  const out = await answer(req, res, 'Asked for a clearer photo. It stays in Waiting until the user uploads again.');
  audit(req, res, out.row, { action: 'kyc.photo_requested', summary: 'Asked for a clearer photo of the ID', tone: 'warning', reversible: true, reason: note ?? undefined });
  out.send();
});

/**
 * POST /admin/verifications/:id/undo — puts a decision (or a clearer-photo
 * request) back to waiting. The user is not notified; an undone approval
 * removes the verified badge at once.
 */
export const undoVerification = asyncHandler(async (req, res) => {
  const { docs, row } = await current(req);
  if (row.status === 'waiting' && !row.retakeRequested) {
    throw new ApiError(409, 'This verification is waiting already', undefined, 'NOT_DECIDED');
  }
  await KycDocument.updateMany(
    { _id: { $in: docs.map((d) => d._id) } },
    { $set: { status: 'pending', console: null }, $unset: { reviewedAt: 1, reviewedBy: 1, rejectionReason: 1 } }
  );
  const out = await answer(req, res, 'Back in Waiting.');
  audit(req, res, out.row, {
    action: 'kyc.undone',
    summary: row.retakeRequested ? 'Withdrew the clearer-photo request' : `Undid ID verification decision (was ${row.status})`,
    tone: 'neutral',
    reversible: true,
  });
  out.send();
});
