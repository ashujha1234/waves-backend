import { z } from 'zod';

/**
 * Multipart fields arrive as strings, so coordinates have to be coerced before
 * validation rather than after.
 */
const coordinate = z
  .union([z.string(), z.number()])
  .optional()
  .transform((value) => (value === undefined || value === '' ? undefined : Number(value)));

export const createStorySchema = z
  .object({
    // Plain-text copy of whatever the `Aa` overlay says. The client has already
    // drawn it into the image; this is for accessibility and search.
    caption: z.string().trim().max(280).optional(),
    locationName: z.string().trim().max(160).optional(),
    lat: coordinate,
    lng: coordinate,
  })
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: 'Send both lat and lng, or neither.',
    path: ['lat'],
  })
  .refine((value) => value.lat === undefined || (value.lat >= -90 && value.lat <= 90), {
    message: 'lat must be between -90 and 90.',
    path: ['lat'],
  })
  .refine((value) => value.lng === undefined || (value.lng >= -180 && value.lng <= 180), {
    message: 'lng must be between -180 and 180.',
    path: ['lng'],
  });

/**
 * The heart — same contract as the post like: send the state it should end in.
 *
 * C5 (26 Oct 2026): a missing `like` means true. App builds up to now send `{}`
 * and showed "Story liked" on the 400; this keeps them working until the app
 * sends `{ like }` (QA fix F2). A wrong type is still a 400.
 */
export const storyLikeSchema = z.object({
  like: z.boolean({ invalid_type_error: 'Send like: true to like, or like: false to unlike' }).default(true),
});
