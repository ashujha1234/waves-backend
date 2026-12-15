import { z } from 'zod';

import { HOTSPOT_REPORT_REASON_KEYS, HOTSPOT_REPORT_STATUSES } from '../models/hotspotReport.model.js';

/** The Report screen: one reason chip, and the optional "Tell us more". */
export const reportHotspotSchema = z
  .object({
    reason: z.enum(HOTSPOT_REPORT_REASON_KEYS, {
      errorMap: () => ({ message: `Pick a reason: ${HOTSPOT_REPORT_REASON_KEYS.join(', ')}` }),
    }),
    // "" from an empty text box means no note, not a validation error.
    note: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().trim().max(500).optional()
    ),
  })
  .strict();

/** The admin's decision on one report. */
export const reviewHotspotReportSchema = z
  .object({
    status: z.enum(HOTSPOT_REPORT_STATUSES),
    adminNote: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
