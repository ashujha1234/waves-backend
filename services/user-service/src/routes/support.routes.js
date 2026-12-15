import { Router } from 'express';

import {
  createTicket,
  getArticle,
  getEmailForm,
  getMyTicket,
  listArticles,
  listMyTickets,
  listSupportTopics,
  streamTicketAttachment,
} from '../controllers/support.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { uploadSupportAttachments } from '../middlewares/upload.js';
import { validate } from '../middlewares/validate.js';
import { createTicketSchema } from '../validators/support.validator.js';

/**
 * Help & support — Email us, Report a problem and the help articles.
 *
 * "Chat with support" is on the same screen and is not built (ruling, 1 Oct
 * 2026). The gateway routes `/support` here; the admin side lives under
 * `/admin/support` in admin.routes.js.
 */
const router = Router();

router.use(authenticate);

/**
 * @openapi
 * /support/topics:
 *   get:
 *     tags: [Support]
 *     summary: Pickers for Email us and Report a problem
 *     description: >
 *       `topics` is the "What's it about?" dropdown on Email us; `reportCategories`
 *       is the five "What kind of problem?" rows on Report a problem. Send the
 *       `key`, print the `label`. Also carries the form limits and the reply
 *       promise ("2-3 working days") so neither is hard-coded in the app.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Topics, categories and limits
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SupportTopicsResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/topics', listSupportTopics);

/**
 * @openapi
 * /support/email-form:
 *   get:
 *     tags: [Support]
 *     summary: Email us — everything the screen needs on open
 *     description: >
 *       One call for the Email us screen: `topics` ("What's it about?" — send
 *       the `key`, print the `label`), the form `limits`, `expectedReply`
 *       ("2-3 working days"), the locked `replyTo` email and `hotspots` for
 *       "Related hotspot (optional)" (joined, requested and hosted, newest
 *       first, at most 20 — send the `id` as `hotspotId`). Use this instead of
 *       GET /support/topics + GET /auth/me + GET /hotspots/me/joined +
 *       GET /hotspots/me/hosting.
 *
 *
 *       Never fails because a lookup did: `replyTo` is null when auth-service
 *       cannot be reached, `hotspots` is empty when hotspot-service cannot.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The form
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SupportEmailFormResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/email-form', getEmailForm);

/**
 * @openapi
 * /support/tickets:
 *   post:
 *     tags: [Support]
 *     summary: Send an email to support, or report a problem
 *     description: >
 *       One endpoint for both forms; `kind` picks which.
 *
 *
 *       * **email** (Email us) — `topic` required, optional `hotspotId`
 *         ("Related hotspot"), up to **5** images.
 *
 *       * **report** (Report a problem) — `category` required, up to **3**
 *         screenshots, and device details (`appVersion`, `deviceModel`,
 *         `osVersion` — flat, as `device[...]`, or `device` as JSON text) stored
 *         **only** when `sendDevice` is true. `sendDevice` defaults to true, as
 *         the toggle does.
 *
 *
 *       `message` is 1–1000 characters. Images go in the `attachments` field
 *       (JPG/PNG/WebP, 5MB each). Without attachments a plain JSON body works too.
 *
 *
 *       **`replyTo` is not accepted** — the design locks it. It is read from the
 *       account's email in auth-service. If auth-service cannot be reached the
 *       ticket is still filed, with `replyTo: null`, `replyToMissing: true` and a
 *       `replyToNote` to show the user.
 *
 *
 *       Answers with the ticket, its human reference (`SP-1001`), `status: open`
 *       and `expectedReply: "2-3 working days"`. Attachment `url`s are signed and
 *       expire within minutes; re-read the ticket for fresh ones.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             $ref: '#/components/schemas/CreateSupportTicketForm'
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateSupportTicketRequest'
 *     responses:
 *       201:
 *         description: Filed
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SupportTicketCreatedResponse'
 *       400:
 *         description: >
 *           Validation failed — missing topic/category for the kind, empty or
 *           over-long message, too many attachments for the kind, a non-image
 *           file, or a file over 5MB
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Missing, invalid or expired token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/tickets', uploadSupportAttachments, validate(createTicketSchema), createTicket);

/**
 * @openapi
 * /support/tickets/me:
 *   get:
 *     tags: [Support]
 *     summary: My tickets
 *     description: Newest first. Offset-paginated — `page` + `limit`; `cursor` is refused.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, minimum: 1, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *     responses:
 *       200:
 *         description: Tickets
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SupportTicketPage'
 *       400:
 *         description: Malformed page or limit
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/tickets/me', listMyTickets);

/**
 * @openapi
 * /support/tickets/{id}:
 *   get:
 *     tags: [Support]
 *     summary: One of my tickets
 *     description: Somebody else's ticket is a 404, not a 403.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The ticket
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SupportTicketResponse'
 *       404:
 *         description: Not yours, or not there
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/tickets/:id', getMyTicket);

/**
 * @openapi
 * /support/tickets/{id}/attachments/{index}:
 *   get:
 *     tags: [Support]
 *     summary: Open an attachment
 *     description: >
 *       The `url` on each attachment points here. Needs a bearer token **and**
 *       the unexpired signature in the link — same rule as KYC scans. The
 *       ticket's owner or an admin only. Sent with `Cache-Control: no-store`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: path, name: index, required: true, schema: { type: integer, minimum: 0 } }
 *       - { in: query, name: expires, required: true, schema: { type: integer } }
 *       - { in: query, name: signature, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Image bytes
 *         content:
 *           image/jpeg:
 *             schema: { type: string, format: binary }
 *           image/png:
 *             schema: { type: string, format: binary }
 *           image/webp:
 *             schema: { type: string, format: binary }
 *       403:
 *         description: Link invalid or expired
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No such attachment on a ticket you can see
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/tickets/:id/attachments/:index', streamTicketAttachment);

/**
 * @openapi
 * /support/articles:
 *   get:
 *     tags: [Support]
 *     summary: Help articles — Popular topics and search
 *     description: >
 *       `popular=true` is the POPULAR TOPICS list on Help & support, in display
 *       order. `popular` is optional: when it is not sent it defaults to true,
 *       except with `q` (a search then covers every article). `popular=false`
 *       lists every article. With `popular=true` each row also carries the full `body` and
 *       `meta.expectedReply` is set ("2–3 days" on the Email us row), so the
 *       screen needs this one call on open and none when a topic is tapped. `q` searches title and body ("Search help articles"). Published
 *       articles only. Returns summaries with an `excerpt`; the full body is on
 *       `GET /support/articles/{slug}`.
 *
 *
 *       **Cursor-paginated** in display order: send `meta.nextCursor` back as
 *       `cursor` for the next page; `nextCursor: null` = last page. `page` is
 *       refused (400). `meta.total` = all matches.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: q, schema: { type: string, maxLength: 120 } }
 *       - { in: query, name: popular, required: false, schema: { type: boolean, default: true }, description: 'Defaults to true when not sent, except with q' }
 *       - in: query
 *         name: topic
 *         schema: { type: string, enum: [refunds_cancellations, payments, hotspots, account, cards, other] }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *       - { in: query, name: cursor, schema: { type: string }, description: 'meta.nextCursor from the previous page; omit for the first page' }
 *     responses:
 *       200:
 *         description: Article summaries
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HelpArticleList'
 *       400:
 *         description: Malformed limit or cursor, `page` sent, or q too long
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/articles', listArticles);

/**
 * @openapi
 * /support/articles/{slug}:
 *   get:
 *     tags: [Support]
 *     summary: One help article
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: slug, required: true, schema: { type: string }, example: refunds-and-cancellations }
 *     responses:
 *       200:
 *         description: The article
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HelpArticleResponse'
 *       404:
 *         description: No published article with that slug
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/articles/:slug', getArticle);

export default router;
