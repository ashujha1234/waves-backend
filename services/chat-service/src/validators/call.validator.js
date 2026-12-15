import { z } from 'zod';

import { CALL_MEDIA } from '../models/call.model.js';

const objectId = z.string().trim().regex(/^[a-f\d]{24}$/i, 'must be an id');

/** POST /calls */
export const startCallSchema = z.object({
  conversationId: objectId,
  media: z.enum(CALL_MEDIA),
  clientCallId: z.string().trim().min(1).max(64).optional(),
});

/** POST /calls/{id}/accept and /join. `deviceId` lets the answering phone ignore its own `call.answered_elsewhere`. */
export const joinCallSchema = z.object({
  deviceId: z.string().trim().min(1).max(128).optional(),
});

/** PATCH /calls/{id} — voice ↔ video. */
export const updateCallSchema = z.object({
  media: z.enum(CALL_MEDIA),
});

/** POST /calls/{id}/invite — "Add people"; at most 7 (8 with you). */
export const inviteCallSchema = z.object({
  userIds: z.array(z.string().trim().min(1).max(64)).min(1, 'pick at least one person').max(7, 'at most 7 people'),
});

/** POST /calls/{id}/rating */
export const rateCallSchema = z.object({
  stars: z.number().int().min(1).max(5),
});

/** POST /calls/{id}/remind — default 60 minutes; a day at most. */
export const remindCallSchema = z.object({
  minutes: z.number().int().min(1).max(24 * 60).optional(),
});

/** GET /calls query. `limit` and `cursor` are read by utils/pagination.js. */
export const listCallsQuerySchema = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  filter: z.enum(['all', 'missed']).default('all'),
});
