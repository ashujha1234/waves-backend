import { z } from 'zod';

import { REPORT_REASONS } from '../models/report.model.js';
import { GROUP_DESCRIPTION_MAX, GROUP_NAME_MAX, MAX_GROUP_MEMBERS } from '../services/groups.js';

const userId = z.string().trim().min(1).max(64);
const name = z.string().trim().min(1, 'name is required').max(GROUP_NAME_MAX, `at most ${GROUP_NAME_MAX} characters`);
const description = z.string().trim().max(GROUP_DESCRIPTION_MAX, `at most ${GROUP_DESCRIPTION_MAX} characters`);
const groupType = z.enum(['open', 'private']);
// A category slug or id from /catalog/interest-categories.
const category = z.string().trim().min(1).max(64);

export const createGroupSchema = z.object({
  name,
  description: description.optional(),
  groupType: groupType.optional(),
  category: category.optional(),
  memberIds: z.array(userId).min(1, 'add at least one member').max(MAX_GROUP_MEMBERS - 1),
  // The Group Details screen's "Mute notifications" for the creator.
  muted: z.boolean().optional(),
});

export const updateGroupSchema = z
  .object({
    name: name.optional(),
    description: description.optional(),
    groupType: groupType.optional(),
    category: category.optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'nothing to change', path: ['name'] });

export const addMembersSchema = z.object({
  userIds: z.array(userId).min(1, 'add at least one member').max(MAX_GROUP_MEMBERS - 1),
});

export const leaveGroupSchema = z.object({ newAdminId: userId.optional() });

export const reportSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(500).optional(),
});

export const muteSchema = z.object({ muted: z.boolean() });

export const membersQuerySchema = z.object({ q: z.string().trim().min(1).max(100).optional() });

// --- slice 8: invites ------------------------------------------------------------

export const sendInvitesSchema = z.object({
  userIds: z.array(z.string().trim().min(1).max(64)).min(1, 'pick at least one person').max(50, 'at most 50 at a time'),
});
