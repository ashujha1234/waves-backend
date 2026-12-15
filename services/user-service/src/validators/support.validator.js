import { z } from 'zod';

import {
  MESSAGE_MAX_LENGTH,
  REPORT_CATEGORIES,
  SUPPORT_TOPICS,
  TICKET_KINDS,
  TICKET_STATUSES,
} from '../models/support.model.js';

/**
 * Multipart sends every field as a string, so "true" has to read as true and
 * `device` may arrive as JSON text, as `device[appVersion]` (which multer folds
 * into an object), or as three flat fields. All three are accepted, because
 * which one a client's HTTP library produces is not something the screen
 * decides.
 */
const boolish = z.preprocess((value) => {
  if (value === 'true' || value === '1' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'off' || value === '') return false;
  return value;
}, z.boolean());

const emptyToUndefined = (value) => (value === '' || value === null ? undefined : value);

const deviceSchema = z
  .object({
    appVersion: z.string().trim().max(40).optional(),
    deviceModel: z.string().trim().max(80).optional(),
    osVersion: z.string().trim().max(40).optional(),
  })
  .strip();

const deviceInput = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}, deviceSchema);

/**
 * `POST /support/tickets`.
 *
 * `replyTo` is deliberately **not** a field. The design locks it; it is read
 * from auth-service when the ticket is filed. Anything a client sends under that
 * name is dropped with the rest of the unknown keys — a client that could set
 * it could make support email a stranger.
 */
export const createTicketSchema = z
  .object({
    kind: z.enum(TICKET_KINDS),
    topic: z.preprocess(emptyToUndefined, z.enum(SUPPORT_TOPICS.map((t) => t.key)).optional()),
    category: z.preprocess(emptyToUndefined, z.enum(REPORT_CATEGORIES.map((c) => c.key)).optional()),
    message: z
      .string()
      .trim()
      .min(1, 'Tell us what happened')
      .max(MESSAGE_MAX_LENGTH, `Keep it to ${MESSAGE_MAX_LENGTH} characters`),
    hotspotId: z.preprocess(
      emptyToUndefined,
      z.string().trim().regex(/^[a-f\d]{24}$/i, 'hotspotId must be a hotspot id').optional()
    ),
    // AD-14: "Report" on someone's profile — the user it is about (kind "report").
    reportedUserId: z.preprocess(
      emptyToUndefined,
      z.string().trim().regex(/^[a-f\d]{24}$/i, 'reportedUserId must be a user id').optional()
    ),
    // "Send device details" — on by default on the screen, so absent means on.
    sendDevice: z.preprocess(emptyToUndefined, boolish.optional()),
    device: z.preprocess(emptyToUndefined, deviceInput.optional()),
    appVersion: z.preprocess(emptyToUndefined, z.string().trim().max(40).optional()),
    deviceModel: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
    osVersion: z.preprocess(emptyToUndefined, z.string().trim().max(40).optional()),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'email') {
      if (!value.topic) ctx.addIssue({ code: 'custom', path: ['topic'], message: "Pick what it's about" });
      if (value.category) {
        ctx.addIssue({ code: 'custom', path: ['category'], message: 'category is for kind "report"' });
      }
    } else {
      if (!value.category) {
        ctx.addIssue({ code: 'custom', path: ['category'], message: 'Pick what kind of problem it is' });
      }
      if (value.topic) ctx.addIssue({ code: 'custom', path: ['topic'], message: 'topic is for kind "email"' });
      if (value.hotspotId) {
        ctx.addIssue({ code: 'custom', path: ['hotspotId'], message: 'hotspotId is for kind "email"' });
      }
    }
    if (value.reportedUserId && value.kind !== 'report') {
      ctx.addIssue({ code: 'custom', path: ['reportedUserId'], message: 'reportedUserId is for kind "report"' });
    }
  });

// --- admin ------------------------------------------------------------------

export const adminTicketUpdateSchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    internalNote: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Send status and/or internalNote' });

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug must be lowercase words separated by hyphens');

export const articleCreateSchema = z.object({
  slug: slug.optional(),
  title: z.string().trim().min(2).max(140),
  topic: z.enum(SUPPORT_TOPICS.map((t) => t.key)).default('other'),
  body: z.string().trim().min(1).max(20000),
  icon: z.string().trim().max(40).nullable().optional(),
  popular: z.boolean().default(false),
  order: z.number().int().min(0).max(10000).default(0),
  published: z.boolean().default(true),
});

export const articleUpdateSchema = z
  .object({
    slug: slug.optional(),
    title: z.string().trim().min(2).max(140).optional(),
    topic: z.enum(SUPPORT_TOPICS.map((t) => t.key)).optional(),
    body: z.string().trim().min(1).max(20000).optional(),
    icon: z.string().trim().max(40).nullable().optional(),
    popular: z.boolean().optional(),
    order: z.number().int().min(0).max(10000).optional(),
    published: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'At least one field must be provided' });
