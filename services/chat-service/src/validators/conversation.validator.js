import { z } from 'zod';

import { TOPIC_DESCRIPTION_MAX, TOPIC_NAME_MAX } from '../models/topic.model.js';
import { FILTERS } from '../services/inbox.js';

/** Query of GET /conversations. `limit` and `cursor` are read by utils/pagination.js. */
export const listQuerySchema = z.object({
  filter: z.enum(FILTERS).default('all'),
  category: z.string().trim().min(1).max(64).optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

export const startDirectSchema = z.object({
  userId: z.string().trim().min(1, 'userId is required').max(64),
});

const objectId = z.string().trim().regex(/^[a-f\d]{24}$/i, 'must be an id');

/** The longest text a message may carry. The composer has no limit today. */
export const MESSAGE_TEXT_MAX = 4000;

// Slice 6b: the app's own limits (create_poll_sheet.dart:26-27, chat_message_model.dart:107-108).
export const POLL_QUESTION_MAX = 120;
export const POLL_OPTION_MAX = 60;

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  address: z.string().trim().max(300).optional(),
  city: z.string().trim().max(100).optional(),
  country: z.string().trim().max(100).optional(),
  source: z.enum(['auto', 'search']).optional(),
});

const pollSchema = z
  .object({
    question: z.string().trim().min(1, 'question is required').max(POLL_QUESTION_MAX, `at most ${POLL_QUESTION_MAX} characters`),
    options: z
      .array(z.string().trim().min(1, 'empty option').max(POLL_OPTION_MAX, `at most ${POLL_OPTION_MAX} characters`))
      .min(2, 'at least 2 options')
      .max(6, 'at most 6 options'),
    allowMultiple: z.boolean().default(false),
  })
  .refine((p) => new Set(p.options.map((o) => o.toLowerCase())).size === p.options.length, {
    message: 'options must be different',
    path: ['options'],
  });

/**
 * One message is one of: text; photos / a video / a voice note / a document
 * (`attachmentIds`, from POST /chat/uploads, with an optional caption in
 * `text`); a `location`; a `poll`; a `story` reply (with `text`). Text-only
 * sends are exactly as in slice 2.
 */
export const sendMessageSchema = z
  .object({
    text: z.string().trim().max(MESSAGE_TEXT_MAX, `at most ${MESSAGE_TEXT_MAX} characters`).optional(),
    // Made by the app; the same one on a retry returns the original message.
    clientMessageId: z.string().trim().min(1).max(64).optional(),
    topicId: objectId.optional(),
    // Slice 6a: the message this one answers, in the same chat (any topic).
    replyToMessageId: objectId.optional(),
    // Slice 6b.
    attachmentIds: z.array(objectId).min(1).max(5, 'at most 5').optional(),
    location: locationSchema.optional(),
    poll: pollSchema.optional(),
    story: z.object({ storyId: z.string().trim().min(1).max(64) }).optional(),
    // #88: one of the sender's own published cards; text is an optional note.
    card: z.object({ cardId: objectId }).optional(),
  })
  .superRefine((b, ctx) => {
    const parts = ['attachmentIds', 'location', 'poll', 'story', 'card'].filter((k) => b[k] !== undefined);
    if (parts.length > 1) {
      ctx.addIssue({ code: 'custom', path: [parts[1]], message: `send ${parts[0]} or ${parts[1]}, not both` });
    }
    const hasText = Boolean(b.text);
    if (!parts.length && !hasText) ctx.addIssue({ code: 'custom', path: ['text'], message: 'text is required' });
    if (parts[0] === 'story' && !hasText) ctx.addIssue({ code: 'custom', path: ['text'], message: 'a story reply needs text' });
    if ((parts[0] === 'location' || parts[0] === 'poll') && hasText) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: `no text with a ${parts[0]}` });
    }
  });

/** POST /messages/{id}/vote: your whole choice; [] takes your vote back. */
export const voteSchema = z.object({ optionIds: z.array(z.string().trim().min(1).max(8)).max(6) });

export const sharedMediaQuerySchema = z.object({ type: z.enum(['media', 'links', 'docs']).default('media') });

/** POST /internal/story-likes, from feed-service. */
export const storyLikeSchema = z.object({
  likerId: z.string().trim().min(1).max(64),
  authorId: z.string().trim().min(1).max(64),
  story: z.object({
    id: z.string().trim().min(1).max(64),
    mediaType: z.string().max(16).nullable().optional(),
    thumbnailUrl: z.string().max(2000).nullable().optional(),
    expiresAt: z.string().nullable().optional(),
  }),
  liker: z
    .object({ displayName: z.string().nullable().optional(), username: z.string().nullable().optional(), avatarUrl: z.string().nullable().optional() })
    .optional(),
});

export const listMessagesQuerySchema = z.object({
  topicId: objectId.optional(),
  // Slice 6a: newer than this cursor (scrolling down after a jump).
  after: z.string().trim().min(1).max(200).optional(),
});

export const markReadSchema = z.object({
  topicId: objectId.optional(),
  upToMessageId: objectId.optional(),
});

// --- slice 3: topics ---------------------------------------------------------

const topicName = z
  .string()
  .trim()
  .min(1, 'name is required')
  .max(TOPIC_NAME_MAX, `at most ${TOPIC_NAME_MAX} characters`);
const topicDescription = z.string().trim().max(TOPIC_DESCRIPTION_MAX, `at most ${TOPIC_DESCRIPTION_MAX} characters`);

export const createTopicSchema = z.object({
  name: topicName,
  description: topicDescription.optional(),
  notifyMembers: z.boolean().optional(),
});

export const updateTopicSchema = z
  .object({ name: topicName.optional(), description: topicDescription.optional() })
  .refine((body) => body.name !== undefined || body.description !== undefined, {
    message: 'send name or description',
    path: ['name'],
  });

export const muteTopicSchema = z.object({ muted: z.boolean() });

// --- slice 5 -----------------------------------------------------------------

export const archiveSchema = z.object({ archived: z.boolean() });
export const pinSchema = z.object({ pinned: z.boolean() });
export const blockChangeSchema = z.object({
  blockerId: z.string().trim().min(1).max(64),
  blockedId: z.string().trim().min(1).max(64),
  blocked: z.boolean(),
  blockedAt: z.string().nullable().optional(),
});

// --- slice 6a: message actions -------------------------------------------------

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** Exactly one emoji (flags, skin tones and keycaps included), nothing else. */
export const isSingleEmoji = (value) =>
  [...graphemes.segment(value)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(value);

export const reactionSchema = z.object({
  emoji: z.string().trim().min(1, 'emoji is required').max(32).refine(isSingleEmoji, 'one emoji'),
});
export const starSchema = z.object({ starred: z.boolean() });
export const editMessageSchema = z.object({
  text: z.string().trim().min(1, 'text is required').max(MESSAGE_TEXT_MAX, `at most ${MESSAGE_TEXT_MAX} characters`),
});
export const pinMessageSchema = z.object({ pinned: z.boolean() });

/** The most chats one forward reaches (audit suggestion, 13 Oct). */
export const MAX_FORWARD_TARGETS = 5;

export const forwardSchema = z
  .object({
    conversationIds: z.array(objectId).max(MAX_FORWARD_TARGETS).default([]),
    // People from the picker who have no chat with you yet; connections only.
    userIds: z.array(z.string().trim().min(1).max(64)).max(MAX_FORWARD_TARGETS).default([]),
    clientMessageId: z.string().trim().min(1).max(64).optional(),
  })
  .refine((b) => b.conversationIds.length + b.userIds.length >= 1, { message: 'pick at least one chat', path: ['conversationIds'] })
  .refine((b) => new Set([...b.conversationIds, ...b.userIds]).size <= MAX_FORWARD_TARGETS, {
    message: `at most ${MAX_FORWARD_TARGETS} chats`,
    path: ['conversationIds'],
  });

export const searchMessagesQuerySchema = z.object({
  q: z.string().trim().min(1, 'q is required').max(100),
  topicId: objectId.optional(),
});

export const forwardTargetsQuerySchema = z.object({ q: z.string().trim().min(1).max(100).optional() });

/** PUT …/topics/{topicId}/pins: the whole bar, in order. */
export const replacePinsSchema = z.object({ messageIds: z.array(objectId).max(3, 'at most 3') });

// --- slice 7: scheduled messages and broadcast ----------------------------------

const isoWithZone = z.string().datetime({ offset: true, message: 'an ISO time with offset, e.g. 2026-10-15T08:00:00+05:30' });
const repeat = z.enum(['none', 'daily', 'weekly']);

export const createScheduledSchema = z.object({
  text: z.string().trim().min(1, 'text is required').max(MESSAGE_TEXT_MAX, `at most ${MESSAGE_TEXT_MAX} characters`),
  sendAt: isoWithZone,
  // IANA, from the phone (13 Oct decision #13); checked in the service.
  timezone: z.string().trim().min(1).max(64),
  repeat: repeat.default('none'),
  topicId: objectId.optional(),
  clientScheduleId: z.string().trim().min(1).max(64).optional(),
});

export const updateScheduledSchema = z
  .object({
    text: z.string().trim().min(1, 'text is required').max(MESSAGE_TEXT_MAX, `at most ${MESSAGE_TEXT_MAX} characters`).optional(),
    sendAt: isoWithZone.optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    repeat: repeat.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'send something to change', path: ['text'] });

export const broadcastSchema = z.object({
  text: z.string().trim().min(1, 'text is required').max(500, 'at most 500 characters'),
  recipientIds: z.array(z.string().trim().min(1).max(64)).min(1, 'pick at least one person').max(100, 'at most 100 people'),
  clientBroadcastId: z.string().trim().min(1).max(64).optional(),
});

// --- slice 8b: hotspot groups (internal, from hotspot-service) ---------------------

export const hotspotSyncSchema = z.object({
  hotspotId: objectId,
  reason: z.string().trim().max(40).optional(),
  // Make the group even with nobody seated yet — sent on publish, so the host
  // has the chat from the first minute instead of from the first seat.
  create: z.boolean().optional(),
});

export const hotspotAnnouncementSchema = z.object({
  hotspotId: objectId,
  hostUserId: z.string().trim().min(1).max(64),
  text: z.string().trim().min(1).max(MESSAGE_TEXT_MAX),
  host: z
    .object({ displayName: z.string().nullable().optional(), username: z.string().nullable().optional(), avatarUrl: z.string().nullable().optional() })
    .nullable()
    .optional(),
});
