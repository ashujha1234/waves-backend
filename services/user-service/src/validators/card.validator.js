import { z } from 'zod';

import { CARD_REPORT_REASONS } from '../models/cardReport.model.js';

import {
  CARD_COLOURS,
  CARD_ELEMENTS,
  CARD_FIELD_KINDS,
  CARD_FORMATS,
  CARD_KINDS,
  CARD_REACH,
  CARD_STATUSES,
  CARD_SURFACES,
  FIELD_VISIBILITIES,
  MAX_CARD_FIELDS,
} from '../models/card.model.js';

// Work details whose Public / On connect / Hidden choice is kept per card.
const DETAIL_KEYS = ['company', 'department', 'profession', 'industry', 'experience', 'city'];

const text = (max) => z.string().trim().max(max).nullable().optional();

/**
 * One row on a card. `visibility` is the current way to say who sees it;
 * `isPrivate` is still accepted from older clients and means `hidden`. The two are
 * written back in step so either reading of the stored row is right.
 */
const cardField = z
  .object({
    kind: z.enum(CARD_FIELD_KINDS),
    label: z.string().trim().min(1, 'Give the field a label').max(40),
    value: z.string().trim().min(1, 'A field needs a value').max(300),
    visibility: z.enum(FIELD_VISIBILITIES).optional(),
    isPrivate: z.boolean().optional(),
  })
  .transform(({ visibility, isPrivate, ...rest }) => {
    const v = visibility ?? (isPrivate ? 'hidden' : 'public');
    return { ...rest, visibility: v, isPrivate: v === 'hidden' };
  });

const theme = z
  .object({
    preset: z.string().trim().max(40).optional(),
    // A token or a hex value — validated for shape, not for taste.
    accent: z.string().trim().max(20).nullable().optional(),
    format: z.enum(CARD_FORMATS).optional(),
    colour: z.enum(CARD_COLOURS).optional(),
    surface: z.enum(CARD_SURFACES).optional(),
    element: z.enum(CARD_ELEMENTS).optional(),
  });

const general = z
  .object({
    categoryId: text(40),
    categorySlug: text(60),
    categoryLabel: text(60),
    activityId: text(40),
    activity: text(60),
    activityPending: z.boolean().optional(),
    team: text(80),
    tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
  });

const work = z
  .object({
    company: text(80),
    domain: z.string().trim().toLowerCase().max(120).nullable().optional(),
    department: text(80),
    profession: text(80),
    industry: text(80),
    experience: text(40),
    openToWork: z.boolean().optional(),
  });

/**
 * Everything a client may set. `badge`, `slug`, counters and dates are the
 * server's: they are not listed, so zod drops them if a client sends them
 * (the same silent strip every validator here uses).
 */
const cardBody = {
  kind: z.enum(CARD_KINDS),
  status: z.enum(CARD_STATUSES),
  title: z.string().trim().min(1, 'Give the card a name').max(60),
  name: text(80),
  role: text(80),
  headline: text(120),
  bio: text(300),
  city: text(60),
  general: general.nullable(),
  work: work.nullable(),
  fields: z.array(cardField).max(MAX_CARD_FIELDS, `A card holds at most ${MAX_CARD_FIELDS} rows`),
  theme,
  reach: z.enum(CARD_REACH),
  showInHotspots: z.boolean(),
  listOnCompanyPage: z.boolean(),
  detailVisibility: z
    .record(z.enum(DETAIL_KEYS), z.enum(FIELD_VISIBILITIES))
    .nullable(),
  isPrimary: z.boolean(),
};

export const createCardSchema = z
  .object({
    ...cardBody,
    kind: cardBody.kind.default('general'),
    status: cardBody.status.default('published'),
    // Optional here: the controller names an untitled card after its activity or company.
    title: cardBody.title.optional(),
    general: cardBody.general.optional(),
    work: cardBody.work.optional(),
    fields: cardBody.fields.default([]),
    theme: theme.optional(),
    reach: cardBody.reach.optional(),
    showInHotspots: cardBody.showInHotspots.optional(),
    listOnCompanyPage: cardBody.listOnCompanyPage.optional(),
    detailVisibility: cardBody.detailVisibility.optional(),
    isPrimary: cardBody.isPrimary.optional(),
  });

export const updateCardSchema = z
  .object(cardBody)
  .extend({ isActive: z.boolean() })
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

// --- Work email badge (BE-5) ---------------------------------------------------
const workEmail = z.string().trim().toLowerCase().email('Enter your full work email address').max(254);
const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Not a card id');

export const sendWorkEmailSchema = z.object({
  email: workEmail,
  // When sent, the address's domain must fit it (422 DOMAIN_MISMATCH). Leave it
  // out after the person chose "use the domain's name" or "keep my company".
  company: z.string().trim().max(120).nullable().optional(),
});

export const verifyWorkEmailSchema = z.object({
  email: workEmail,
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  cardId: objectId.optional(),
});

export const moveWorkEmailSchema = z.object({
  email: workEmail,
  cardId: objectId.optional(),
});

export const attachBadgeSchema = z.object({ email: workEmail });

// --- Business verification (BE-6) ---------------------------------------------
export const businessCheckSchema = z.object({
  businessName: z.string().trim().min(1, 'Add the business name').max(80),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9 ()-]{5,24}$/, 'Add the business phone'),
  // "instagram.com/yourbusiness" is fine; a scheme is optional. No javascript: etc.
  link: z
    .string()
    .trim()
    .min(4, 'Add a public page')
    .max(300)
    .refine((value) => !/^[a-z][a-z0-9+.-]*:/i.test(value) || /^https?:\/\//i.test(value), 'Use a web link'),
});

export const businessCheckUpdateSchema = z.object({ recheckReminder: z.boolean() });

export const businessRejectSchema = z.object({
  note: z.string().trim().min(3, 'Tell the owner what to fix').max(500),
});

// --- Team cards (BE-7) ---------------------------------------------------------
export const teamInviteSchema = z.object({
  // Normalised to E.164 in the controller ("+91 98220 41567" → "+919822041567").
  phone: z.string().trim().min(10, 'Add a 10-digit phone number').max(20),
  name: z.string().trim().min(1, 'Add their name').max(80),
  role: z.string().trim().max(60).nullable().optional(),
});

export const teamMemberUpdateSchema = z.object({
  role: z.string().trim().min(1, 'Add their role').max(60),
});

// --- Received / saved cards (BE-8) ----------------------------------------------
const savedWhere = z.string().trim().max(80, 'Keep it under 80 characters').nullable().optional();
const savedNote = z.string().trim().max(300, 'Keep the note under 300 characters').nullable().optional();

export const saveCardSchema = z
  .object({
    // The slug, or the whole scanned code / link — the server finds the slug in it.
    slug: z.string().trim().min(1).max(300).optional(),
    code: z.string().trim().min(1).max(300).optional(),
    via: z.enum(['qr', 'link', 'hotspot', 'nearby', 'chat']).optional(),
    where: savedWhere,
    note: savedNote,
  })
  .refine((body) => body.slug || body.code, { message: 'Provide the card slug or scanned code', path: ['slug'] });

export const updateSavedCardSchema = z
  .object({ note: savedNote, where: savedWhere })
  .refine((body) => body.note !== undefined || body.where !== undefined, {
    message: 'Nothing to change',
    path: ['note'],
  });

// --- Report a card (BE-9) ---------------------------------------------------------
export const cardReportSchema = z.object({
  reason: z.enum(CARD_REPORT_REASONS),
  note: z.string().trim().max(500, 'Keep it under 500 characters').nullable().optional(),
});

export const cardReportReviewSchema = z.object({
  status: z.enum(['actioned', 'dismissed']),
  reviewNote: z.string().trim().max(500).nullable().optional(),
});

export const cardRemoveSchema = z.object({
  reason: z.string().trim().min(3, 'Tell the owner why').max(300),
});
