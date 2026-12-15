import mongoose from 'mongoose';

import { Hotspot } from '../models/hotspot.model.js';
import { ACTIVE_REPORT_STATUSES, HOTSPOT_REPORT_REASONS, HOTSPOT_REPORT_STATUSES, HotspotReport, MAX_REPORT_EVIDENCE, severityForReason } from '../models/hotspotReport.model.js';
import { newCaseRef } from '../utils/reportCase.js';
import { readEvidence, sniffImage, storeEvidence, verifyEvidenceLink } from '../utils/reportEvidence.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readPagination } from '../utils/pagination.js';

const reasonLabel = (key) => HOTSPOT_REPORT_REASONS.find((r) => r.key === key)?.label ?? key;

/**
 * "Report" on a hotspot. First report is a 201, a repeat by the same person is a
 * 200 that updates the reason and note — the person changed their mind about
 * why, which is worth keeping, but it is still one report.
 *
 * A draft is a 404 for everybody but its host, and the host cannot report their
 * own hotspot, so a draft is simply never reportable.
 */
export const reportHotspot = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Hotspot not found');

  const hotspot = await Hotspot.findById(req.params.id).select('hostUserId status name').lean();
  if (!hotspot || hotspot.status === 'draft') throw new ApiError(404, 'Hotspot not found');
  if (hotspot.hostUserId === req.user.id) {
    throw new ApiError(400, 'You cannot report your own hotspot', undefined, 'CANNOT_REPORT_OWN');
  }

  const { reason, note } = req.body;
  const existing = await HotspotReport.findOne({ hotspot: hotspot._id, reporterUserId: req.user.id });

  let report = existing;
  if (existing) {
    existing.reason = reason;
    if (note !== undefined) existing.note = note;
    // A report already closed by an admin reopens when the person reports again —
    // they are telling us the problem is still there.
    // AD-5: the case timeline records it; a closed case reopens.
    const wasClosed = !['open', 'in_review'].includes(existing.status);
    if (wasClosed) {
      existing.status = 'open';
      existing.outcome = null;
    }
    existing.activity.push({ kind: 'refiled', title: wasClosed ? 'Reporter reported again, case reopened' : 'Reporter updated the report', meta: note ?? null, by: req.user.id, at: new Date() });
    await existing.save();
  } else {
    try {
      report = await HotspotReport.create({
        hotspot: hotspot._id,
        hostUserId: hotspot.hostUserId,
        reporterUserId: req.user.id,
        reason,
        note,
        // AD-5 case fields (console only).
        caseRef: await newCaseRef(),
        severity: severityForReason(reason),
        activity: [{ kind: 'filed', title: 'Report filed', meta: null, by: req.user.id, at: new Date() }],
      });
    } catch (error) {
      // Two taps racing past the findOne — the unique index caught the second.
      if (error?.code !== 11000) throw error;
      report = await HotspotReport.findOne({ hotspot: hotspot._id, reporterUserId: req.user.id });
    }
  }

  const alreadyReported = Boolean(existing);
  res.status(alreadyReported ? 200 : 201).json({
    success: true,
    message: alreadyReported ? 'You have already reported this hotspot — we updated your report' : 'Reported for review',
    data: { reportId: String(report._id), reason: report.reason, status: report.status, alreadyReported },
  });
});

/**
 * POST /hotspots/:id/report/evidence (multipart, one image in "file").
 *
 * The reporter adds a screenshot to the report they already sent: send the
 * report first, then upload each photo. Up to 5 per report. Only while the
 * report is still open or in review.
 */
export const addReportEvidence = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Hotspot not found');
  const report = await HotspotReport.findOne({ hotspot: req.params.id, reporterUserId: req.user.id });
  if (!report) {
    throw new ApiError(404, 'Report this hotspot first, then add screenshots', undefined, 'REPORT_NOT_FOUND');
  }
  if (!ACTIVE_REPORT_STATUSES.includes(report.status)) {
    throw new ApiError(409, 'This report is already closed', undefined, 'REPORT_CLOSED');
  }
  if ((report.evidence?.length ?? 0) >= MAX_REPORT_EVIDENCE) {
    throw new ApiError(409, `You can add up to ${MAX_REPORT_EVIDENCE} screenshots`, { max: MAX_REPORT_EVIDENCE }, 'EVIDENCE_LIMIT');
  }
  const mimeType = sniffImage(req.file.buffer);
  if (!mimeType) throw new ApiError(400, 'Only JPG, PNG or WEBP images', undefined, 'UNSUPPORTED_FILE');

  const key = await storeEvidence({ reportId: report._id, buffer: req.file.buffer, mimeType });
  report.evidence.push({ key, mimeType, size: req.file.size ?? req.file.buffer.length, by: req.user.id, uploadedAt: new Date() });
  report.activity.push({ kind: 'evidence', title: 'Reporter added a screenshot', meta: null, by: req.user.id, at: new Date() });
  await report.save();

  res.status(201).json({
    success: true,
    message: 'Screenshot added',
    data: {
      reportId: String(report._id),
      evidence: report.evidence.map((e) => ({ id: String(e._id), uploadedAt: e.uploadedAt })),
      count: report.evidence.length,
      max: MAX_REPORT_EVIDENCE,
    },
  });
});

/** GET /hotspots/report-evidence/:reportId/:evidenceId?exp&sig - signed console link. */
export const serveReportEvidence = asyncHandler(async (req, res) => {
  const { reportId, evidenceId } = req.params;
  if (!verifyEvidenceLink({ reportId, evidenceId, exp: req.query.exp, sig: req.query.sig })) {
    throw new ApiError(403, 'This link has expired. Open the report again.', undefined, 'LINK_EXPIRED');
  }
  if (!mongoose.isValidObjectId(reportId)) throw new ApiError(404, 'Not found');
  const report = await HotspotReport.findById(reportId).select('evidence').lean();
  const item = report?.evidence?.find((e) => String(e._id) === evidenceId);
  const file = item ? await readEvidence(item.key) : null;
  if (!file) throw new ApiError(404, 'Not found');
  res.set({
    'Content-Type': file.mimeType,
    'Cache-Control': 'private, max-age=600',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
  });
  res.status(200).send(file.buffer);
});

/** The reasons, for a client that would rather not hard-code the six rows. */
export const listReportReasons = (req, res) => {
  res.status(200).json({ success: true, data: { reasons: HOTSPOT_REPORT_REASONS } });
};

/**
 * Admin queue: one row per reported hotspot, most-reported first within the
 * status filter, with each report underneath.
 */
export const listHotspotReportsAdmin = asyncHandler(async (req, res) => {
  const status = HOTSPOT_REPORT_STATUSES.includes(req.query.status) ? req.query.status : 'open';
  const q = readPagination(req.query);

  const [groups, [{ total = 0 } = {}]] = await Promise.all([
    HotspotReport.aggregate([
      { $match: { status } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: '$hotspot',
          hostUserId: { $first: '$hostUserId' },
          count: { $sum: 1 },
          latestAt: { $first: '$createdAt' },
          reasons: { $push: '$reason' },
          reports: {
            $push: { id: '$_id', reporterUserId: '$reporterUserId', reason: '$reason', note: '$note', status: '$status', createdAt: '$createdAt' },
          },
        },
      },
      { $sort: { count: -1, latestAt: -1 } },
      { $skip: (q.page - 1) * q.limit },
      { $limit: q.limit },
    ]),
    HotspotReport.aggregate([{ $match: { status } }, { $group: { _id: '$hotspot' } }, { $count: 'total' }]),
  ]);

  const hotspots = await Hotspot.find({ _id: { $in: groups.map((g) => g._id) } })
    .select('name startsAt status hostUserId')
    .lean();
  const byId = new Map(hotspots.map((h) => [String(h._id), h]));

  const items = groups.map((g) => {
    const h = byId.get(String(g._id));
    return {
      hotspotId: String(g._id),
      hotspot: h ? { name: h.name, startsAt: h.startsAt, status: h.status } : null,
      hostUserId: g.hostUserId,
      count: g.count,
      latestAt: g.latestAt,
      reasons: [...new Set(g.reasons)].map((key) => ({ key, label: reasonLabel(key) })),
      reports: g.reports.map((r) => ({ ...r, id: String(r.id), reasonLabel: reasonLabel(r.reason) })),
    };
  });

  res.status(200).json({ success: true, data: items, meta: { ...pageMeta(q, total, req), status } });
});

/** The admin's decision on one report. */
export const reviewHotspotReportAdmin = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Report not found');
  const report = await HotspotReport.findById(req.params.id);
  if (!report) throw new ApiError(404, 'Report not found');

  report.status = req.body.status;
  if (req.body.adminNote !== undefined) report.adminNote = req.body.adminNote ?? undefined;
  report.reviewedBy = req.user.id;
  report.reviewedAt = new Date();
  await report.save();

  res.status(200).json({ success: true, message: 'Report updated', data: report.toJSON() });
});
