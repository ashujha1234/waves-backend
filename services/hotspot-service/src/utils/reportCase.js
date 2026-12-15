import { nextSequence } from '../models/counter.model.js';
import { HotspotReport, severityForReason } from '../models/hotspotReport.model.js';

/** "R-4401": the case number moderators quote. */
export const newCaseRef = async () => `R-${await nextSequence('hotspot_report_case', 4400)}`;

/**
 * Gives a report its case fields if it has none yet (reports filed before
 * AD-5). Idempotent: only fills what is missing.
 */
export const ensureCaseFields = async (report) => {
  const set = {};
  if (!report.caseRef) set.caseRef = await newCaseRef();
  if (!report.severity) set.severity = severityForReason(report.reason);
  if (!report.activity?.length) set.activity = [{ kind: 'filed', title: 'Report filed', meta: null, by: report.reporterUserId, at: report.createdAt }];
  if (!Object.keys(set).length) return report;
  await HotspotReport.updateOne({ _id: report._id, caseRef: report.caseRef ?? { $exists: false } }, { $set: set });
  return { ...report, ...set };
};
