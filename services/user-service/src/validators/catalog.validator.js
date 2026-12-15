import { z } from 'zod';

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(60)
  .regex(/^[a-z0-9-]+$/, 'Slug may contain only lowercase letters, numbers and hyphens');

const label = z.string().trim().min(1).max(80);
const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

export const industryCreateSchema = z.object({
  slug: slug.optional(),
  label,
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const industryUpdateSchema = industryCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

export const countryCreateSchema = z.object({
  code: z.string().trim().length(2, 'code must be ISO 3166-1 alpha-2, e.g. IN').toUpperCase(),
  name: label,
  flagEmoji: z.string().trim().max(8).nullable().optional(),
  dialCode: z.string().trim().max(8).nullable().optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const countryUpdateSchema = countryCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

export const documentTypeCreateSchema = z.object({
  countryCode: z.string().trim().length(2).toUpperCase(),
  slug: slug.optional(),
  label,
  isMandatory: z.boolean().optional(),
  requiresBackSide: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const documentTypeUpdateSchema = documentTypeCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

export const interestCategoryCreateSchema = z.object({
  slug: slug.optional(),
  label,
  color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #RRGGBB hex value')
    .nullable()
    .optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const interestCategoryUpdateSchema = interestCategoryCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

export const interestCreateSchema = z.object({
  slug: slug.optional(),
  label,
  category: objectId,
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const interestUpdateSchema = interestCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

export const reorderSchema = z.object({
  items: z
    .array(z.object({ id: objectId, sortOrder: z.number().int() }))
    .min(1, 'Provide at least one item'),
});

export const kycRejectSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason the user can act on').max(500),
});

// --- Activity suggestions (BE-12) -------------------------------------------------
export const interestSuggestionSchema = z.object({
  name: z.string().trim().min(2, 'Name the activity').max(60),
  categoryId: objectId,
});

export const suggestionApproveSchema = z
  .object({
    interestId: objectId.optional(),
    label: z.string().trim().min(2).max(60).optional(),
    slug: slug.optional(),
    sortOrder: z.number().int().optional(),
  })
  .refine((v) => !(v.interestId && (v.label || v.slug)), { message: 'Either merge (interestId) or add (label/slug), not both', path: ['interestId'] });

export const suggestionRejectSchema = z.object({
  note: z.string().trim().min(3, 'Say why').max(300),
});
