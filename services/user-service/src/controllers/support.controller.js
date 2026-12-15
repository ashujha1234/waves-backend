import { env } from '../config/env.js';
import { nextSequence } from '../models/counter.model.js';
import { Profile } from '../models/profile.model.js';
import {
  HelpArticle,
  MAX_ATTACHMENTS,
  MESSAGE_MAX_LENGTH,
  REPORT_CATEGORIES,
  SUPPORT_TOPICS,
  SupportTicket,
  TICKET_STATUSES,
} from '../models/support.model.js';
import { getContact } from '../services/auth.client.js';
import { getSupportHotspots } from '../services/hotspotAccount.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { encodeOrderCursor, mergeFilters, orderCursorFilter, paginate } from '../utils/cursor.js';
import { pageMeta, readCursorPage, readOffsetPage } from '../utils/pagination.js';
import { escapeRegex } from '../utils/personCards.js';
import {
  buildFileName,
  buildSignedUrl,
  deleteObject,
  putObject,
  readObject,
  slugify,
  verifySignature,
} from '../utils/storage.js';

const topicLabel = new Map(SUPPORT_TOPICS.map((t) => [t.key, t.label]));
const categoryLabel = new Map(REPORT_CATEGORIES.map((c) => [c.key, c.label]));

// The first ticket ever filed is SP-1001. Four digits reads as a reference
// rather than as a count of how few tickets there have been.
const REF_START = 1000;

const attachmentPath = (ticketId, index) => `${env.apiPrefix}/support/tickets/${ticketId}/attachments/${index}`;

/**
 * The user-facing ticket. `internalNote` and who changed the status never leave
 * the admin side. Attachment links are signed and expire within minutes —
 * the same mechanism as KYC scans — because a screenshot can show anything.
 */
const toTicketJson = (ticket, { admin = false } = {}) => ({
  id: String(ticket._id),
  ref: ticket.ref,
  kind: ticket.kind,
  topic: ticket.topic,
  topicLabel: ticket.topic ? (topicLabel.get(ticket.topic) ?? null) : null,
  category: ticket.category,
  categoryLabel: ticket.category ? (categoryLabel.get(ticket.category) ?? null) : null,
  message: ticket.message,
  hotspotId: ticket.hotspotId,
  reportedUserId: ticket.reportedUserId ?? null,
  device: ticket.device ?? null,
  attachments: (ticket.attachments ?? []).map((file, index) => ({
    index,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    url: buildSignedUrl(file.key, attachmentPath(ticket._id, index)),
  })),
  replyTo: ticket.replyTo,
  replyToSource: ticket.replyToSource,
  status: ticket.status,
  expectedReply: env.support.expectedReply,
  createdAt: ticket.createdAt,
  updatedAt: ticket.updatedAt,
  resolvedAt: ticket.resolvedAt,
  conversationId: ticket.conversationId ?? null,
  rating: ticket.rating ?? null,
  ...(admin
    ? { userId: ticket.userId, internalNote: ticket.internalNote, statusHistory: ticket.statusHistory ?? [] }
    : {}),
});

/** `GET /support/topics` — both pickers, labels included. */
export const listSupportTopics = asyncHandler(async (req, res) => {
  res.status(200).json({
    success: true,
    data: {
      topics: SUPPORT_TOPICS,
      reportCategories: REPORT_CATEGORIES,
      limits: {
        messageMaxLength: 1000,
        maxAttachments: MAX_ATTACHMENTS,
        maxAttachmentBytes: env.storage.maxImageBytes,
        attachmentTypes: ['image/jpeg', 'image/png', 'image/webp'],
      },
      expectedReply: env.support.expectedReply,
    },
  });
});

/**
 * `GET /support/email-form` — everything the Email us screen needs on open, in
 * one call: the topic dropdown, the form limits, the reply promise, the locked
 * "Reply to" and the "Related hotspot" dropdown. Replaces GET /support/topics +
 * GET /auth/me + GET /hotspots/me/joined + GET /hotspots/me/hosting, and only
 * carries the fields the screen prints.
 *
 * Both lookups fail soft: the form still opens and can still be sent.
 * `replyTo: null` → show the field empty (the server still fills it on send if
 * auth-service is back); `hotspots: []` → the dropdown offers only "None".
 */
export const getEmailForm = asyncHandler(async (req, res) => {
  const [contact, hotspots] = await Promise.all([getContact(req.user.id), getSupportHotspots(req.user.id)]);

  res.status(200).json({
    success: true,
    data: {
      topics: SUPPORT_TOPICS,
      limits: {
        messageMaxLength: MESSAGE_MAX_LENGTH,
        maxAttachments: MAX_ATTACHMENTS.email,
        maxAttachmentBytes: env.storage.maxImageBytes,
        attachmentTypes: ['image/jpeg', 'image/png', 'image/webp'],
      },
      expectedReply: env.support.expectedReply,
      replyTo: contact.ok ? (contact.data?.email ?? null) : null,
      hotspots: hotspots.ok && Array.isArray(hotspots.data) ? hotspots.data : [],
    },
  });
});

/**
 * Email us and Report a problem — one endpoint, `kind` picks the form.
 *
 * Order matters: everything that can refuse the request (validation, the
 * attachment cap) runs before any file is written, and the ticket is saved
 * before the response — so a 400 never leaves orphaned screenshots on disk, and
 * a 201 always means support can see it.
 *
 * The locked "Reply to" comes from auth-service. If that call fails the ticket
 * is still filed — losing somebody's refund complaint because a lookup timed out
 * would be the worst outcome on offer — with `replyTo: null` and
 * `replyToSource: 'unavailable'`, and the response says so (`replyToMissing`),
 * so the app can tell the user to watch for an in-app reply instead.
 */
export const createTicket = asyncHandler(async (req, res) => {
  const body = req.body;
  const files = req.files ?? [];

  const cap = MAX_ATTACHMENTS[body.kind];
  if (files.length > cap) {
    throw new ApiError(400, `At most ${cap} attachments on this form`, {
      attachments: `At most ${cap} for kind "${body.kind}"`,
    });
  }

  // Device details only when the toggle was on (it defaults to on), and only
  // for Report a problem — Email us has no such toggle.
  let device = null;
  if (body.kind === 'report' && body.sendDevice !== false) {
    const merged = {
      appVersion: body.device?.appVersion ?? body.appVersion ?? null,
      deviceModel: body.device?.deviceModel ?? body.deviceModel ?? null,
      osVersion: body.device?.osVersion ?? body.osVersion ?? null,
    };
    if (Object.values(merged).some(Boolean)) device = merged;
  }

  // AD-14: a report about a person (from their profile).
  if (body.reportedUserId) {
    if (body.reportedUserId === String(req.user.id)) throw new ApiError(400, "You can't report yourself", { reportedUserId: 'That is you' }, 'CANNOT_REPORT_SELF');
    if (!(await Profile.exists({ userId: body.reportedUserId }))) throw new ApiError(404, 'That person is not on chum', { reportedUserId: 'Not found' }, 'USER_NOT_FOUND');
  }

  const [contact, profile] = await Promise.all([
    getContact(req.user.id),
    Profile.findOne({ userId: req.user.id }).select('username').lean(),
  ]);
  const replyTo = contact.ok ? (contact.data?.email ?? null) : null;

  const seq = await nextSequence('support_ticket', REF_START);
  const ref = `${env.support.refPrefix}-${seq}`;

  const attachments = [];
  try {
    for (const [index, file] of files.entries()) {
      const fileName = buildFileName({
        kind: 'support',
        parts: [ref, profile?.username || req.user.id.slice(-8), String(index + 1)],
        mimeType: file.mimetype,
        originalName: file.originalname,
      });
      // eslint-disable-next-line no-await-in-loop -- five files at most
      const key = await putObject({ visibility: 'private', folder: 'support', fileName, buffer: file.buffer });
      attachments.push({
        key,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        originalName: file.originalname ?? null,
      });
    }

    const ticket = await SupportTicket.create({
      ref,
      userId: req.user.id,
      kind: body.kind,
      topic: body.kind === 'email' ? body.topic : null,
      category: body.kind === 'report' ? body.category : null,
      message: body.message,
      hotspotId: body.kind === 'email' ? (body.hotspotId ?? null) : null,
      reportedUserId: body.kind === 'report' ? (body.reportedUserId ?? null) : null,
      device,
      attachments,
      replyTo,
      replyToSource: contact.ok && replyTo ? 'auth' : 'unavailable',
      status: 'open',
      statusHistory: [{ from: null, to: 'open', by: req.user.id }],
    });

    return res.status(201).json({
      success: true,
      message: `Thanks — we've got it. Your reference is ${ref}.`,
      data: {
        ...toTicketJson(ticket),
        replyToMissing: !replyTo,
        ...(replyTo
          ? {}
          : { replyToNote: "We couldn't read your account email just now — we'll reply in the app instead." }),
      },
    });
  } catch (error) {
    // Nothing on disk without a ticket pointing at it.
    await Promise.all(attachments.map((file) => deleteObject({ visibility: 'private', key: file.key })));
    throw error;
  }
});

/** The caller's own tickets, newest first. Offset-paginated. */
export const listMyTickets = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const filter = { userId: req.user.id };

  const [items, total] = await Promise.all([
    SupportTicket.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit),
    SupportTicket.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: items.map((ticket) => toTicketJson(ticket)),
    meta: pageMeta(q, total),
  });
});

const isObjectId = (value) => /^[a-f\d]{24}$/i.test(String(value ?? ''));

/** One of the caller's tickets. Somebody else's is a 404, not a 403. */
export const getMyTicket = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Ticket not found');

  const ticket = await SupportTicket.findOne({ _id: req.params.id, userId: req.user.id });
  if (!ticket) throw new ApiError(404, 'Ticket not found');

  res.status(200).json({ success: true, data: toTicketJson(ticket) });
});

/**
 * Streams one attachment. Needs a bearer token **and** a valid, unexpired
 * signature — same rule as KYC scans: a leaked link dies within minutes, and a
 * valid link is useless without being the ticket's owner or an admin.
 */
export const streamTicketAttachment = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Attachment not found');

  const ticket = await SupportTicket.findById(req.params.id).select('userId attachments').lean();
  const isAdmin = req.user.role === 'admin';
  if (!ticket || (!isAdmin && ticket.userId !== req.user.id)) throw new ApiError(404, 'Attachment not found');

  const index = Number(req.params.index);
  const file = Number.isInteger(index) ? ticket.attachments?.[index] : undefined;
  if (!file) throw new ApiError(404, 'Attachment not found');

  if (!verifySignature(file.key, req.query.expires, req.query.signature)) {
    throw new ApiError(403, 'Link is invalid or has expired');
  }

  const buffer = await readObject({ visibility: 'private', key: file.key });
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Disposition', `inline; filename="attachment-${index + 1}"`);
  res.setHeader('Cache-Control', 'no-store, private');
  res.send(buffer);
});

// --- help articles ------------------------------------------------------------

const toArticleSummary = (article) => ({
  id: String(article._id),
  slug: article.slug,
  title: article.title,
  topic: article.topic,
  icon: article.icon ?? null,
  popular: article.popular,
  order: article.order,
  // The first paragraph, for a search result row. The full body is on the slug route.
  excerpt: String(article.body ?? '').split(/\n\s*\n/)[0].slice(0, 200),
  updatedAt: article.updatedAt,
});

/**
 * POPULAR TOPICS and "Search help articles".
 *
 * `popular=true` (the default when it is not sent and there is no `q`) is the
 * four rows on Help & support, in `order`. Those rows
 * also carry the full `body`, and `meta.expectedReply` feeds the "2–3 days" on
 * the Email us row — so the screen opens with one call and a tapped topic needs
 * no second one. Search rows stay summaries. `q` matches
 * title and body, case-insensitive, regex-escaped. Published articles only.
 *
 * Cursor-paginated on (order, _id): send `meta.nextCursor` back as `cursor`;
 * `nextCursor: null` is the last page. `page` is refused. `meta.total` counts
 * everything matching the filter, not just this page.
 */
export const listArticles = asyncHandler(async (req, res) => {
  const q = readCursorPage(req.query);
  const search = String(req.query.q ?? '').trim();
  if (search.length > 120) throw new ApiError(400, 'q is limited to 120 characters', { q: 'Too long' });

  const filter = { published: true };
  // `popular` is optional and defaults to true, so a bare GET is the Help &
  // support screen. A search (`q`) without it looks through every article —
  // otherwise "Search help articles" could only ever find the four rows above it.
  // `popular=false` lists every article.
  const popular = req.query.popular === undefined ? !search : req.query.popular === 'true';
  if (popular) filter.popular = true;
  if (req.query.topic) filter.topic = String(req.query.topic);
  if (search) {
    const pattern = { $regex: escapeRegex(search), $options: 'i' };
    filter.$or = [{ title: pattern }, { body: pattern }];
  }

  const [docs, total] = await Promise.all([
    HelpArticle.find(mergeFilters(filter, orderCursorFilter(req.query.cursor)))
      .sort({ order: 1, _id: 1 })
      .limit(q.limit + 1)
      .lean(),
    HelpArticle.countDocuments(filter),
  ]);
  const { page: items, nextCursor } = paginate(docs, q.limit, encodeOrderCursor);

  res.status(200).json({
    success: true,
    data: items.map((item) => (popular ? { ...toArticleSummary(item), body: item.body } : toArticleSummary(item))),
    meta: {
      ...pageMeta(q, total),
      nextCursor,
      query: search || null,
      ...(popular ? { expectedReply: env.support.expectedReply } : {}),
    },
  });
});

export const getArticle = asyncHandler(async (req, res) => {
  const article = await HelpArticle.findOne({
    slug: String(req.params.slug ?? '').toLowerCase(),
    published: true,
  }).lean();
  if (!article) throw new ApiError(404, 'Article not found');

  res.status(200).json({
    success: true,
    data: { ...toArticleSummary(article), body: article.body, createdAt: article.createdAt },
  });
});

// --- admin --------------------------------------------------------------------

/** Every article, drafts included. */
export const adminListArticles = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.published !== undefined) filter.published = req.query.published === 'true';
  const items = await HelpArticle.find(filter).sort({ order: 1, title: 1 });
  res.status(200).json({ success: true, data: items.map((item) => item.toJSON()) });
});

export const adminCreateArticle = asyncHandler(async (req, res) => {
  const payload = { ...req.body, slug: req.body.slug ?? slugify(req.body.title, 'article') };
  const article = await HelpArticle.create(payload);
  res.status(201).json({ success: true, data: article.toJSON() });
});

export const adminUpdateArticle = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Article not found');
  const article = await HelpArticle.findByIdAndUpdate(
    req.params.id,
    { $set: req.body },
    { new: true, runValidators: true }
  );
  if (!article) throw new ApiError(404, 'Article not found');
  res.status(200).json({ success: true, data: article.toJSON() });
});

/**
 * Hard delete — an article has nothing pointing at it. `PATCH { published:
 * false }` is the reversible way to take one down.
 */
export const adminDeleteArticle = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Article not found');
  const result = await HelpArticle.deleteOne({ _id: req.params.id });
  if (!result.deletedCount) throw new ApiError(404, 'Article not found');
  res.status(204).send();
});

/**
 * The support queue — oldest open first by default, because the oldest
 * unanswered ticket is the one breaking the "2-3 working days" promise.
 */
export const adminListTickets = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const filter = {};
  const status = String(req.query.status ?? 'open');
  if (status !== 'all') filter.status = status;
  if (req.query.kind) filter.kind = String(req.query.kind);
  if (req.query.userId) filter.userId = String(req.query.userId);
  if (req.query.ref) filter.ref = String(req.query.ref).toUpperCase();

  const [items, total] = await Promise.all([
    SupportTicket.find(filter)
      .sort({ createdAt: 1, _id: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit),
    SupportTicket.countDocuments(filter),
  ]);

  const profiles = await Profile.find({ userId: { $in: items.map((t) => t.userId) } })
    .select('userId displayName fullName username status')
    .lean();
  const byUser = new Map(profiles.map((p) => [p.userId, p]));

  res.status(200).json({
    success: true,
    data: items.map((ticket) => {
      const p = byUser.get(ticket.userId);
      return {
        ...toTicketJson(ticket, { admin: true }),
        user: p
          ? {
              userId: p.userId,
              displayName: p.displayName || p.fullName || null,
              username: p.username ?? null,
              status: p.status,
            }
          : null,
      };
    }),
    meta: pageMeta(q, total),
  });
});

export const adminGetTicket = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Ticket not found');
  const ticket = await SupportTicket.findById(req.params.id);
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  res.status(200).json({ success: true, data: toTicketJson(ticket, { admin: true }) });
});

/** Status and/or the internal note. Every status change is appended to the history. */
export const adminUpdateTicket = asyncHandler(async (req, res) => {
  if (!isObjectId(req.params.id)) throw new ApiError(404, 'Ticket not found');
  const ticket = await SupportTicket.findById(req.params.id);
  if (!ticket) throw new ApiError(404, 'Ticket not found');

  const { status, internalNote } = req.body;

  if (status && status !== ticket.status) {
    ticket.statusHistory.push({ from: ticket.status, to: status, by: req.user.id });
    ticket.status = status;
    ticket.resolvedAt = ['resolved', 'closed'].includes(status) ? new Date() : null;
  }
  if (internalNote !== undefined) ticket.internalNote = internalNote;

  await ticket.save();
  res.status(200).json({ success: true, data: toTicketJson(ticket, { admin: true }) });
});

// --- internal: Chat with support (called by chat-service) -------------------

/**
 * `POST /internal/support/chat-tickets` — chat-service opens a ticket when a
 * support chat starts a new episode (first message, or a message after the
 * last one closed). Same SP- sequence as Email us / Report a problem, so My
 * tickets and the admin queue list all three together.
 */
export const internalCreateChatTicket = asyncHandler(async (req, res) => {
  const { userId, message, conversationId, topic } = req.body ?? {};
  if (!userId || !conversationId) throw new ApiError(400, 'userId and conversationId are required');

  const seq = await nextSequence('support_ticket', REF_START);
  const ref = `${env.support.refPrefix}-${seq}`;
  const ticket = await SupportTicket.create({
    ref,
    userId: String(userId),
    kind: 'chat',
    topic: SUPPORT_TOPICS.some((t) => t.key === topic) ? topic : null,
    message: String(message || '(chat)').slice(0, 1000),
    conversationId: String(conversationId),
    replyTo: null,
    replyToSource: 'unavailable',
    status: 'open',
    statusHistory: [{ from: null, to: 'open', by: String(userId) }],
  });

  res.status(201).json({ success: true, data: { id: String(ticket._id), ref: ticket.ref, status: ticket.status } });
});

/**
 * `PATCH /internal/support/chat-tickets/:ref` — status changes and the rating,
 * mirrored from the chat. `by` is who caused it (the user, an agent, or
 * "system" for the sweeper).
 */
export const internalUpdateChatTicket = asyncHandler(async (req, res) => {
  const { status, rating, by } = req.body ?? {};
  const ticket = await SupportTicket.findOne({ ref: req.params.ref, kind: 'chat' });
  if (!ticket) throw new ApiError(404, 'Ticket not found');

  if (status && TICKET_STATUSES.includes(status) && status !== ticket.status) {
    ticket.statusHistory.push({ from: ticket.status, to: status, by: by ? String(by) : 'system' });
    ticket.status = status;
    if (status === 'resolved') ticket.resolvedAt = new Date();
    if (status === 'in_progress' || status === 'open') ticket.resolvedAt = null;
  }
  if (rating?.stars) {
    ticket.rating = {
      stars: Math.min(5, Math.max(1, Number(rating.stars))),
      comment: rating.comment ? String(rating.comment).slice(0, 500) : null,
      at: new Date(),
    };
  }
  await ticket.save();

  res.status(200).json({ success: true, data: toTicketJson(ticket) });
});

/** `GET /internal/support/users/:userId/tickets` — the agent's "Past tickets". */
export const internalListUserTickets = asyncHandler(async (req, res) => {
  const tickets = await SupportTicket.find({ userId: req.params.userId }).sort({ createdAt: -1 }).limit(20);
  res.status(200).json({ success: true, data: tickets.map((t) => toTicketJson(t)) });
});
