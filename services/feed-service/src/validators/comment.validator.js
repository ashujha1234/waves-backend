import { z } from 'zod';

export const createCommentSchema = z.object({
  body: z.string().trim().min(1, 'Say something').max(1000),
  // Present for a reply, absent for a top-level comment. One level only — see
  // models/comment.model.js.
  parentId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid comment id').optional(),
});
