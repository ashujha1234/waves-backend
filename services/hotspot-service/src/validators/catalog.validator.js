import { z } from 'zod';

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(60)
  .regex(/^[a-z0-9-]+$/, 'Slug may contain only lowercase letters, numbers and hyphens');

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/**
 * Which activities a requirement applies to, and whether it is optional for each.
 *
 * Values are Interest slugs from user-service — `football`, `cricket`, `yoga`.
 * A bare string is accepted as shorthand for "required for this activity", so an
 * admin tool that does not care about the flag can send `['football']` instead of
 * `[{ slug: 'football', isOptional: false }]`.
 *
 * An empty array is meaningful, not a missing value: it is how a requirement is
 * marked universal, so the schema must accept `[]` rather than treating it as
 * "unset".
 */
const activities = z
  .array(
    z.union([
      slug.transform((value) => ({ slug: value, isOptional: false })),
      z.object({ slug, isOptional: z.boolean().default(false) }),
    ])
  )
  .max(60)
  // Two entries for the same activity would make `isOptional` depend on which one
  // the reader happened to find first.
  .refine((list) => new Set(list.map((entry) => entry.slug)).size === list.length, {
    message: 'Each activity may appear only once',
  });

export const requirementCreateSchema = z.object({
  slug: slug.optional(),
  label: z.string().trim().min(1).max(60),
  activities: activities.optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional(),
});

export const requirementUpdateSchema = requirementCreateSchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

/** Body of PUT /admin/requirements/{id}/activities — replaces the mapping wholesale. */
export const requirementActivitiesSchema = z.object({ activities });

/**
 * Tag admin bodies.
 *
 * Shape and wordlist checks are **not** here — they live in `checkTag`, which the
 * controllers call, so the host-facing write path and the admin path apply
 * exactly the same rules from one place. Duplicating the wordlist into a zod
 * refinement would be a second copy to keep in sync.
 */
export const tagCreateSchema = z.object({
  slug: slug.optional(),
  label: z.string().trim().min(1).max(40),
});

export const tagUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(40).optional(),
    status: z.enum(['pending', 'approved', 'rejected']).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export const reorderSchema = z.object({
  items: z
    .array(
      z.object({
        id: objectId,
        sortOrder: z.number().int(),
      })
    )
    .min(1, 'Provide at least one item'),
});
