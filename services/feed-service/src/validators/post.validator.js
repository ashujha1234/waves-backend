import { z } from 'zod';

import { env } from '../config/env.js';
import { POST_VISIBILITIES } from '../models/post.model.js';
import { REPORT_REASONS } from '../models/report.model.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/**
 * Multipart bodies arrive as strings, so arrays and numbers have to be coerced
 * before validation rather than after. `taggedUserIds` may come through as a
 * JSON array, a comma-separated list, or repeated fields — all three are what a
 * real client ends up sending.
 */
const idList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((value) => {
    if (!value) return [];
    const raw = Array.isArray(value) ? value : String(value).split(',');
    return raw
      .flatMap((entry) => {
        const trimmed = String(entry).trim();
        if (!trimmed.startsWith('[')) return [trimmed];
        try {
          return JSON.parse(trimmed);
        } catch {
          return [trimmed];
        }
      })
      .map((entry) => String(entry).trim())
      .filter(Boolean);
  })
  .pipe(z.array(objectId).max(30, 'At most 30 people per post'));

const coordinate = z
  .union([z.string(), z.number()])
  .optional()
  .transform((value) => (value === undefined || value === '' ? undefined : Number(value)));

export const createPostSchema = z
  .object({
    body: z.string().trim().max(env.post.bodyMaxChars).optional().default(''),
    visibility: z.enum(POST_VISIBILITIES).optional(),
    categoryId: objectId.optional(),
    locationName: z.string().trim().max(160).optional(),
    lat: coordinate,
    lng: coordinate,
    taggedUserIds: idList,
  })
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: 'Send both lat and lng, or neither',
    path: ['lat'],
  })
  .refine((value) => value.lat === undefined || (value.lat >= -90 && value.lat <= 90), {
    message: 'lat must be between -90 and 90',
    path: ['lat'],
  })
  .refine((value) => value.lng === undefined || (value.lng >= -180 && value.lng <= 180), {
    message: 'lng must be between -180 and 180',
    path: ['lng'],
  });

/**
 * Editing changes the text and the framing, never the media. Swapping the photo
 * under a post that already has likes and comments would misrepresent what
 * people responded to; deleting and re-posting is the honest path.
 */
export const updatePostSchema = z
  .object({
    body: z.string().trim().max(env.post.bodyMaxChars).optional(),
    visibility: z.enum(POST_VISIBILITIES).optional(),
    categoryId: objectId.nullable().optional(),
    locationName: z.string().trim().max(160).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update' });

/**
 * Toggles carry the direction in the body instead of in the HTTP verb, so the
 * flag is required rather than defaulted — a body-less POST is a client that
 * forgot to say what it wants, and guessing "like" for it would silently
 * re-like something the user was trying to un-like.
 */
export const likeToggleSchema = z.object({
  like: z.boolean({ required_error: 'Send like: true to like, or like: false to unlike' }),
});

export const saveToggleSchema = z.object({
  save: z.boolean({ required_error: 'Send save: true to save, or save: false to unsave' }),
});

export const reportSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  note: z.string().trim().max(500).optional(),
});

export const reviewReportSchema = z.object({
  status: z.enum(['actioned', 'dismissed']),
  reviewNote: z.string().trim().max(500).optional(),
});

export const takedownSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const authorVisibilitySchema = z.object({
  visibility: z.enum(['public', 'private']),
});
