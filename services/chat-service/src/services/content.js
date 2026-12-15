import { ApiError } from '../utils/ApiError.js';
import { publicUrl } from '../utils/storage.js';
import { loadForSend, snapshotOf, toAttachmentView } from './attachments.js';
import { getStoryAsViewer } from './feedService.client.js';
import { getOwnCard, getMyCardForShare } from './userService.client.js';
import { extractLinks } from './links.js';

/**
 * Slice 6b: what a message carries besides text, how it is built from a send
 * body, and how it reads back.
 *
 *   kind        from                         text is
 *   text        text                         the message
 *   image       attachmentIds (1–5 photos)   the caption (optional)
 *   video       attachmentIds (1 video)      the caption (optional)
 *   voice       attachmentIds (1)            —
 *   doc         attachmentIds (1)            —
 *   location    location                     —
 *   poll        poll                         —
 *   story_ref   story (reply) / feed (like)  the reply; empty on a like
 *   card        card (#88, own published)    an optional note
 */

const PREVIEW_CHARS = 160;
const clip = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS);

/** A word or two for a message that has no text of its own — push and preview fallback. */
export const labelOf = (m) => {
  switch (m.kind) {
    case 'image':
      return (m.attachments?.length ?? 1) > 1 ? `${m.attachments.length} photos` : 'Photo';
    case 'video':
      return 'Video';
    case 'voice':
      return 'Voice message';
    case 'doc':
      return m.attachments?.[0]?.name ?? 'Document';
    case 'location':
      return m.location?.address || m.location?.city || 'Location';
    case 'poll':
      return `Poll: ${m.poll?.question ?? ''}`;
    case 'story_ref':
      return m.story?.action === 'like' ? 'Liked your story' : 'Replied to your story';
    case 'card':
      return m.card?.name ? `${m.card.name}'s card` : 'Card';
    default:
      return '';
  }
};

/**
 * The inbox preview / reply quote text. A photo or video shows its caption
 * (empty without one — the app draws the kind), a document its name, a
 * location its address, a poll its question, a story reply the reply.
 */
export const previewOf = (m) => {
  if (m.kind === 'doc') return clip(m.attachments?.[0]?.name ?? '');
  if (m.kind === 'location') return clip(m.location?.address || m.location?.city || '');
  if (m.kind === 'poll') return clip(m.poll?.question ?? '');
  if (m.kind === 'card') return clip(m.text) || clip(labelOf(m));
  return clip(m.text);
};

/** The push body: the text, or the label when there is none. */
export const pushPreviewOf = (m) => {
  if (m.kind === 'story_ref') return clip(m.text ? `${labelOf(m)}: ${m.text}` : labelOf(m));
  return clip(m.text) || clip(labelOf(m));
};

/** The frame a reply quote draws: a photo, or a video's thumbnail. */
export const quoteThumbKey = (m) => {
  const first = m.attachments?.[0];
  if (!first) return null;
  if (first.kind === 'image') return first.key;
  if (first.kind === 'video') return first.thumbnailKey;
  return null;
};

export const durationOf = (m) => m.attachments?.[0]?.durationMs ?? null;

// --- read back ----------------------------------------------------------------

export const pollView = (poll, viewerId) => {
  if (!poll) return null;
  const counts = new Map(poll.options.map((o) => [o.id, 0]));
  for (const v of poll.votes ?? []) for (const id of v.optionIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const mine = viewerId ? poll.votes?.find((v) => v.userId === String(viewerId)) : null;
  return {
    question: poll.question,
    allowMultiple: Boolean(poll.allowMultiple),
    options: poll.options.map((o) => ({ id: o.id, text: o.text, votes: counts.get(o.id) ?? 0 })),
    // People who voted (not votes): the footer's "N votes" in the design.
    voterCount: poll.votes?.length ?? 0,
    myVotes: mine ? mine.optionIds : [],
  };
};

const storyView = (story) =>
  story
    ? {
        storyId: story.storyId,
        authorId: story.authorId,
        action: story.action,
        mediaType: story.mediaType,
        thumbnailUrl: story.thumbnailUrl,
        expiresAt: story.expiresAt,
        // The story's media is gone once it expires; draw "Story unavailable".
        expired: Boolean(story.expiresAt && new Date(story.expiresAt) <= new Date()),
      }
    : null;

const cardView = (card) =>
  card
    ? {
        cardId: card.cardId,
        slug: card.slug,
        ownerId: card.ownerId,
        kind: card.kind,
        title: card.title,
        name: card.name,
        headline: card.headline,
        photoUrl: card.photoUrl,
        colour: card.colour,
      }
    : null;

/** The slice-6b fields of a message view. */
export const contentView = (m, viewerId) => ({
  attachments: (m.attachments ?? []).map(toAttachmentView),
  location: m.location
    ? { lat: m.location.lat, lng: m.location.lng, address: m.location.address, city: m.location.city, country: m.location.country, source: m.location.source }
    : null,
  poll: pollView(m.poll, viewerId),
  story: storyView(m.story),
  card: cardView(m.card),
  links: (m.links ?? []).map((l) => ({ url: l.url, domain: l.domain, title: l.title })),
});

export const replyThumbUrl = (replyTo) => publicUrl(replyTo?.thumbnailKey);

// --- build from a send ----------------------------------------------------------

const bad = (field, message) => new ApiError(400, 'Validation failed', { [field]: message }, 'VALIDATION_FAILED');

/** A poll as forwarded: same question and options, nobody's votes. */
const freshPoll = (poll) => ({
  question: poll.question,
  options: poll.options.map((o) => ({ id: o.id, text: o.text })),
  allowMultiple: poll.allowMultiple,
  votes: [],
});

/**
 * `{ fields, claimIds }` — what Message.create gets for this send, and the
 * uploads to mark as this message's once it exists. Throws the 4xx a bad
 * combination deserves; the validator has already checked shapes.
 */
export const buildContent = async ({ body, viewerId, token, conversation, others, forward }) => {
  if (forward) {
    if (forward.kind === 'story_ref') {
      throw new ApiError(400, 'Story replies cannot be forwarded', undefined, 'CANNOT_FORWARD');
    }
    return {
      fields: {
        kind: forward.kind,
        text: forward.text,
        attachments: forward.attachments,
        location: forward.location,
        poll: forward.poll ? freshPoll(forward.poll) : undefined,
        card: forward.card,
        links: extractLinks(forward.text),
      },
      claimIds: [],
    };
  }

  const text = body.text ?? '';
  if (body.attachmentIds?.length) {
    const rows = await loadForSend(viewerId, body.attachmentIds);
    const kind = rows[0].kind;
    if (text && (kind === 'voice' || kind === 'doc')) throw bad('text', 'a caption goes only with photos and videos');
    return {
      fields: { kind, text, attachments: rows.map(snapshotOf), links: extractLinks(text) },
      claimIds: rows.map((r) => r._id),
    };
  }
  if (body.location) return { fields: { kind: 'location', text: '', location: body.location }, claimIds: [] };
  if (body.poll) {
    return {
      fields: {
        kind: 'poll',
        text: '',
        poll: {
          question: body.poll.question,
          options: body.poll.options.map((t, i) => ({ id: String(i + 1), text: t })),
          allowMultiple: Boolean(body.poll.allowMultiple),
          votes: [],
        },
      },
      claimIds: [],
    };
  }
  if (body.story) {
    if (conversation.kind !== 'direct') {
      throw new ApiError(400, 'A story reply goes to its author in a 1:1', undefined, 'STORY_REPLY_DIRECT_ONLY');
    }
    const story = await getStoryAsViewer(token, body.story.storyId);
    if (String(story.authorId) !== String(others[0]?.userId)) {
      throw new ApiError(400, 'This story is not theirs', undefined, 'STORY_NOT_THEIRS');
    }
    return {
      fields: {
        kind: 'story_ref',
        text,
        story: {
          storyId: String(story.id),
          authorId: String(story.authorId),
          action: 'reply',
          mediaType: story.media?.type ?? null,
          thumbnailUrl: (story.media?.type === 'video' ? story.media?.posterUrl : story.media?.url) ?? null,
          expiresAt: story.expiresAt ?? null,
        },
        links: extractLinks(text),
      },
      claimIds: [],
    };
  }
  if (body.card) {
    // Own cards only; the people in this chat open it under its reach rules.
    const card = await getMyCardForShare(token, body.card.cardId);
    const me = card.name ? null : await getOwnCard(token, viewerId).catch(() => null);
    return {
      fields: {
        kind: 'card',
        text,
        card: {
          cardId: String(card.id ?? card._id ?? body.card.cardId),
          slug: card.slug,
          ownerId: String(viewerId),
          kind: card.kind ?? null,
          title: card.title ?? null,
          name: card.name || me?.displayName || null,
          headline: card.headline || card.role || null,
          photoUrl: card.photoUrl || me?.avatarUrl || null,
          colour: card.theme?.colour ?? null,
        },
        links: extractLinks(text),
      },
      claimIds: [],
    };
  }
  return { fields: { kind: 'text', text, links: extractLinks(text) }, claimIds: [] };
};
