import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { BusinessVerification } from '../models/businessVerification.model.js';
import { CARD_ALLOWANCE, Card, PRIMARY_INDEX, businessVerified, fieldVisibility } from '../models/card.model.js';
import { Connection, pairKey } from '../models/connection.model.js';
import { AccountModeration } from '../models/moderation.model.js';
import { CardScan } from '../models/cardScan.model.js';
import { CardStatDay } from '../models/cardStatDay.model.js';
import { Profile } from '../models/profile.model.js';
import { SavedCard } from '../models/savedCard.model.js';
import { TeamMember } from '../models/teamMember.model.js';
import { recheckAfterRename } from '../services/businessCheck.js';
import { recordCardScan } from '../services/cardScan.js';
import { suggestFromCard } from '../services/interestSuggestion.js';
import { closeTeam } from '../services/team.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { isBlockedPair } from '../utils/blocks.js';
import { buildFileName, buildPublicUrl, deleteObject, putObject } from '../utils/storage.js';

/**
 * A card's public handle.
 *
 * Random, not derived from the title. `aayushi-work` would be guessable, and a
 * card link is handed to strangers — enumerable URLs would turn "share my card"
 * into "publish my contact details to anybody who counts upwards". Ten bytes of
 * base64url is short enough to print under a QR code and far too large to walk.
 */
export const newSlug = () => crypto.randomBytes(10).toString('base64url');

/**
 * A card other people can reach: published and switched on. Drafts and archived
 * cards answer exactly like an unknown slug. `status: { $ne: 'draft' }` rather
 * than `'published'` so cards saved before `status` existed still count.
 */
const LIVE = { isActive: true, status: { $ne: 'draft' } };

/**
 * Phone and email are for connections — always.
 *
 * Until 13 Oct 2026 this was two Privacy & safety toggles (`gatePhone` /
 * `gateEmail`, on by default). The current design has no such rows, so the rule
 * is fixed: a card is handed to strangers by design — a QR at an event — and
 * contact rows are the part most worth keeping for people you have actually
 * connected with. Since 3 Dec 2026 any row can also be marked `connect` ("On
 * connect") by its owner; these two kinds are treated that way even when marked
 * `public`.
 */
const ALWAYS_CONNECT_KINDS = new Set(['phone', 'email']);

/**
 * Serialises a card for one kind of reader.
 *
 * - `owner`      every row, with its visibility, and the full badge
 * - `connection` `public` and `connect` rows
 * - `stranger`   `public` rows only; phone and email held back as well
 *
 * Non-owners never get `hidden` rows, and get `gated` naming the kinds that were
 * held back because they are not connected (`["phone"]`, `["phone","linkedin"]`),
 * so the client can say "Connect to see phone number" instead of silently
 * showing a shorter card. `gated` lists only kinds this card actually has and is
 * `[]` when nothing was withheld. Hidden rows are never hinted at.
 *
 * The badge's email address is the owner's; others see that a mailbox at the
 * domain was verified, and when — not which one.
 */
export const toCardJson = (card, { reader = 'owner' } = {}) => {
  const json = card.toJSON();
  json.photoUrl = buildPublicUrl(card.photoKey);
  json.photos = (card.galleryKeys ?? []).map((key) => buildPublicUrl(key));
  if (!json.title) json.title = 'My card';
  json.kind = LEGACY_KIND_MAP[json.kind] ?? json.kind;

  const fields = (json.fields ?? []).map((field) => {
    const visibility = fieldVisibility(field);
    return { ...field, visibility, isPrivate: visibility === 'hidden' };
  });

  // A badge is good for a year from its check (BE-5). The owner sees it marked
  // expired, to re-verify; everybody else sees no badge at all.
  if (json.badge) json.badge.expired = Boolean(json.badge.expiresAt) && new Date(json.badge.expiresAt) <= new Date();

  // Business verification (BE-6). The owner sees the whole state (to drive the
  // Verification screens); everyone else sees "Verified business" or nothing.
  const verified = businessVerified(card);
  if (json.businessCheck) json.businessCheck = { ...json.businessCheck, verified };

  if (reader === 'owner') {
    json.fields = fields;
    // The public link, so the app builds QR/share without calling /share
    // (which stamps lastSharedAt).
    json.shareUrl = `${env.storage.publicBaseUrl}/c/${card.slug}`;
    return json;
  }

  const gated = new Set();
  json.fields = fields.filter((field) => {
    if (field.visibility === 'hidden') return false;
    const needsConnection = field.visibility === 'connect' || ALWAYS_CONNECT_KINDS.has(field.kind);
    if (needsConnection && reader !== 'connection') {
      gated.add(field.kind);
      return false;
    }
    return true;
  });

  // Work details the owner kept Hidden or On connect (Card fields screen).
  const detail = json.detailVisibility ?? {};
  for (const [key, visibility] of Object.entries(detail)) {
    if (visibility === 'public') continue;
    if (visibility === 'connect' && reader === 'connection') continue;
    if (visibility === 'connect') gated.add(key);
    if (key === 'city') json.city = null;
    else if (json.work && key in json.work) json.work[key] = null;
  }
  json.gated = [...gated];
  // So the app shows "Connected" instead of a Connect button.
  json.connected = reader === 'connection';

  if (json.badge?.expired) json.badge = null;
  json.businessCheck = verified
    ? { verified: true, checkedAt: card.businessCheck.checkedAt, expiresAt: card.businessCheck.expiresAt }
    : null;
  if (json.badge) {
    const { email, ...badge } = json.badge;
    json.badge = badge;
  }
  // Owner-only bookkeeping.
  delete json.reach;
  delete json.showInHotspots;
  delete json.listOnCompanyPage;
  delete json.detailVisibility;
  delete json.isPrimary;
  delete json.archivedAt;
  delete json.lastSharedAt;
  delete json.viewCount;
  delete json.teamInvite;
  delete json.moderation;

  return json;
};

/**
 * A team card (BE-7): the Business card as a stranger sees it — business name,
 * logo, theme, public rows, Verified business — with the member's name and the
 * role the owner gave them. Built on read, so a logo or name change on the
 * Business card shows on every team card at once. The owner's Work email badge
 * is theirs, not the team's, so it is left off.
 */
export const teamCardJson = (row, businessCard) => {
  const { userId, badge, ...base } = toCardJson(businessCard, { reader: 'stranger' });
  return {
    ...base,
    id: String(row._id),
    slug: row.slug ?? null,
    kind: 'business',
    title: businessCard.work?.company || base.title,
    name: row.name,
    role: row.role,
    badge: null,
    team: {
      memberId: String(row._id),
      businessCardId: String(businessCard._id),
      business: businessCard.work?.company ?? null,
      joinedAt: row.joinedAt ?? null,
    },
  };
};

/** A joined team card by its slug, with its live Business card — or null. */
const findTeamCard = async (slug) => {
  if (!slug) return null;
  const row = await TeamMember.findOne({ slug, status: 'joined' });
  if (!row) return null;
  const card = await Card.findOne({ _id: row.businessCardId, kind: 'business', ...LIVE });
  return card ? { row, card } : null;
};

/** Kinds from before Card Studio read as `general` until the migration rewrites them. */
const LEGACY_KIND_MAP = { personal: 'general', social: 'general' };

/** A name for a card the client sent without one. */
const deriveTitle = (card) =>
  card.title?.trim() ||
  card.general?.activity?.trim() ||
  card.work?.company?.trim() ||
  card.role?.trim() ||
  'My card';

/**
 * What a card needs before it can be published. Drafts may be half-filled; a
 * published card is something a stranger will open, so it has to say what it is.
 */
const assertPublishable = (card) => {
  const missing = {};
  if (card.kind === 'general' && !card.general?.activity) missing['general.activity'] = 'Pick an activity';
  if ((card.kind === 'company' || card.kind === 'business') && !card.work?.company) {
    missing['work.company'] = card.kind === 'business' ? 'Add your business name' : 'Add your company';
  }
  if (Object.keys(missing).length > 0) {
    throw new ApiError(400, 'The card is not ready to publish', missing, 'CARD_INCOMPLETE');
  }
};

/**
 * A card is about to go live (publish, publish a draft, restore from archive):
 * the owner must have a slot free. `card` itself is left out of the count so
 * re-saving a card that is already live never trips it.
 */
const assertSlotFree = async (userId, card) => {
  // AD-11: the Chum team paused new cards on this account.
  const held = await AccountModeration.findOne({ userId: String(userId), cardsSuspended: true }).select('cardsSince').lean();
  if (held) {
    throw new ApiError(403, 'You cannot publish new cards right now. Contact chum support.', { reason: 'cards_suspended' }, 'CARDS_SUSPENDED');
  }
  const active = await Card.countDocuments({ userId, ...LIVE, _id: { $ne: card._id } });
  if (active >= CARD_ALLOWANCE) {
    throw new ApiError(
      409,
      `All ${CARD_ALLOWANCE} cards are in use — archive or delete one first`,
      { allowance: CARD_ALLOWANCE, active },
      'CARD_LIMIT'
    );
  }
};

/**
 * Makes `card` the owner's one primary card. The others are cleared in the same
 * pass so two cards can never both claim it.
 */
const makePrimary = async (card) => {
  await Card.updateMany({ userId: card.userId, _id: { $ne: card._id }, isPrimary: true }, { $set: { isPrimary: false } });
  card.isPrimary = true;
};

/** A save refused because another card of this user became primary meanwhile. */
const isPrimaryClash = (error) => error?.code === 11000 && String(error.message).includes(PRIMARY_INDEX);

/**
 * Saves a card that may be claiming primary. If a parallel request made another
 * card primary between our "clear the others" and this save, the unique index
 * refuses it; the newer request wins, so clear the others again and save once
 * more. A second clash means a third request is racing too — give up with 409.
 */
const saveCard = async (card) => {
  try {
    await card.save();
  } catch (error) {
    if (!isPrimaryClash(error) || !card.isPrimary) throw error;
    await makePrimary(card);
    try {
      await card.save();
    } catch (again) {
      if (!isPrimaryClash(again)) throw again;
      throw new ApiError(409, 'Your primary card changed at the same moment — try again', undefined, 'CARD_PRIMARY_BUSY');
    }
  }
};

/**
 * Keeps "a user with live cards has exactly one primary" true after the primary
 * card is archived, deleted or never set: the newest live card takes over.
 */
export const ensurePrimary = async (userId) => {
  const current = await Card.exists({ userId, isPrimary: true, ...LIVE });
  if (current) return;
  const next = await Card.findOne({ userId, ...LIVE }).sort({ publishedAt: -1, createdAt: -1 });
  if (!next) return;
  try {
    await Card.updateOne({ _id: next._id }, { $set: { isPrimary: true } });
  } catch (error) {
    // Another request gave this user a primary meanwhile — that is the goal.
    if (!isPrimaryClash(error)) throw error;
  }
};

/** The Digital ID Studio list: everything the owner has, drafts and archived included. */
export const listMyCards = asyncHandler(async (req, res) => {
  const cards = await Card.find({ userId: req.user.id }).sort({ isActive: -1, isPrimary: -1, createdAt: -1 });

  const isDraft = (card) => card.status === 'draft';
  res.status(200).json({
    success: true,
    data: cards.map((card) => toCardJson(card)),
    meta: {
      total: cards.length,
      // "3 active cards" on the profile block: published and switched on.
      active: cards.filter((card) => card.isActive && !isDraft(card)).length,
      drafts: cards.filter(isDraft).length,
      archived: cards.filter((card) => !card.isActive).length,
      allowance: CARD_ALLOWANCE,
    },
  });
});

/**
 * Just the counts, for the Digital ID Studio block on the profile.
 *
 * Its own endpoint because that block renders on every profile open and needs a
 * few integers. Shipping every card with every field on it to print "3 active
 * cards" would send a person's whole contact book to draw one line of text.
 */
export const getMyCardSummary = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const [total, active, drafts] = await Promise.all([
    Card.countDocuments({ userId }),
    Card.countDocuments({ userId, ...LIVE }),
    Card.countDocuments({ userId, status: 'draft' }),
  ]);

  res.status(200).json({
    success: true,
    data: { total, active, drafts, allowance: CARD_ALLOWANCE, free: Math.max(CARD_ALLOWANCE - active, 0) },
  });
});

export const createCard = asyncHandler(async (req, res) => {
  const { isPrimary, ...body } = req.body;
  const card = new Card({
    ...body,
    title: deriveTitle(body),
    userId: req.user.id,
    slug: newSlug(),
  });

  if (card.status === 'published') {
    assertPublishable(card);
    await assertSlotFree(card.userId, card);
    card.publishedAt = new Date();
    if (isPrimary) await makePrimary(card);
  }
  await saveCard(card);
  // "Add Pickleball": a typed activity goes to the review queue (BE-12).
  await suggestFromCard(card);
  // A user's first live card is their primary without being asked.
  if (card.status === 'published' && !card.isPrimary) await ensurePrimary(card.userId);

  const fresh = await Card.findById(card._id);
  res.status(201).json({ success: true, data: toCardJson(fresh) });
});

export const loadMyCard = async (id, userId) => {
  const card = await Card.findOne({ _id: id, userId });
  // 404 rather than 403. Whether a card id exists on somebody else's account is
  // not something this caller is entitled to learn.
  if (!card) throw new ApiError(404, 'Card not found');
  return card;
};

export const getMyCard = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  res.status(200).json({ success: true, data: toCardJson(card) });
});

/**
 * Editing, publishing a draft, archiving and restoring, and setting the primary
 * card all come through here.
 *
 * - `fields` is replaced wholesale: the editor sends the list it is showing, and
 *   a merge would make deleting a row impossible.
 * - `theme`, `general` and `work` are merged key by key, so changing the colour
 *   does not need the format and element sent again.
 * - `status` only moves forward: a published card is archived, not un-published.
 * - `isActive: false` archives (links stop resolving, contents kept);
 *   `isActive: true` restores.
 */
export const updateCard = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  const wasPrimary = card.isPrimary;
  const wasLive = card.isActive && card.status !== 'draft';
  const companyBefore = card.work?.company ?? null;

  const { fields, theme, general, work, status, isActive, isPrimary, ...rest } = req.body;

  if (status === 'draft' && card.status === 'published') {
    throw new ApiError(409, 'A published card cannot go back to being a draft — archive it instead', undefined, 'CARD_ALREADY_PUBLISHED');
  }

  Object.assign(card, rest);
  if (fields) card.fields = fields;
  if (theme) card.theme = { ...card.theme.toObject(), ...theme };
  if (general !== undefined) card.general = general === null ? null : { ...(card.general?.toObject() ?? {}), ...general };
  if (work !== undefined) card.work = work === null ? null : { ...(card.work?.toObject() ?? {}), ...work };
  if (card.kind in LEGACY_KIND_MAP) card.kind = LEGACY_KIND_MAP[card.kind];

  if (status === 'published' && card.status === 'draft') {
    card.status = 'published';
    card.publishedAt = new Date();
  }
  if (card.status === 'published') assertPublishable(card);

  if (isActive === false && card.isActive) {
    card.isActive = false;
    card.archivedAt = new Date();
    card.isPrimary = false;
  } else if (isActive === true && !card.isActive) {
    // BE-9: a card a reviewer took down stays off.
    if (card.moderation?.removedAt) {
      throw new ApiError(409, 'This card was removed after a review and cannot be switched back on', { reason: card.moderation.reason ?? null }, 'CARD_REMOVED');
    }
    card.isActive = true;
    card.archivedAt = null;
  }

  // Publishing a draft or restoring an archived card takes a slot.
  if (!wasLive && card.isActive && card.status !== 'draft') await assertSlotFree(card.userId, card);

  if (isPrimary === true) {
    if (card.status === 'draft' || !card.isActive) {
      throw new ApiError(409, 'Only a published, switched-on card can be your primary card', undefined, 'CARD_NOT_LIVE');
    }
    await makePrimary(card);
  } else if (isPrimary === false) {
    card.isPrimary = false;
  }

  await saveCard(card);
  // "Add Pickleball": a typed activity goes to the review queue (BE-12).
  await suggestFromCard(card);
  // A Business card renamed: the approval was for the old name (BE-6).
  if ((card.work?.company ?? null) !== companyBefore) await recheckAfterRename(card);
  if (wasPrimary && !card.isPrimary) await ensurePrimary(card.userId);
  else if (card.status === 'published' && card.isActive && !card.isPrimary) await ensurePrimary(card.userId);

  const fresh = await Card.findById(card._id);
  res.status(200).json({ success: true, data: toCardJson(fresh) });
});

/**
 * Deleting a card, which is not the same as switching it off.
 *
 * `PATCH { isActive: false }` retires a card: links already handed out stop
 * resolving and the contents are kept. This erases it. Both exist because "I have
 * left that job" and "I typed this by mistake" are different intentions and only
 * one of them wants the data gone.
 */
export const deleteCard = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);

  if (card.photoKey) await deleteObject({ key: card.photoKey });
  await Promise.all((card.galleryKeys ?? []).map((key) => deleteObject({ key })));
  await card.deleteOne();
  await BusinessVerification.deleteMany({ cardId: card._id });
  // Its activity numbers go with it (BE-10/11).
  await Promise.all([CardScan.deleteMany({ slug: card.slug }), CardStatDay.deleteMany({ slug: card.slug })]);
  if (card.kind === 'business') await closeTeam(card, { why: 'deleted' });
  if (card.isPrimary) await ensurePrimary(card.userId);

  res.status(204).send();
});

export const uploadCardPhoto = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);

  const fileName = buildFileName({
    kind: 'card',
    parts: [card.title, String(card._id).slice(-8)],
    mimeType: req.file.mimetype,
    originalName: req.file.originalname,
  });

  const key = await putObject({ folder: 'cards', fileName, buffer: req.file.buffer });

  const previous = card.photoKey;
  card.photoKey = key;
  await card.save();
  if (previous && previous !== key) await deleteObject({ key: previous });

  res.status(201).json({ success: true, data: toCardJson(card) });
});

/** A business card holds at most this many gallery photos. */
export const GALLERY_MAX = 6;

/**
 * POST /cards/:id/photos — add one photo to a business card's gallery
 * (multipart, field `file`). Appended at the end; 409 GALLERY_FULL past 6.
 */
export const addGalleryPhoto = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  if (card.kind !== 'business') {
    throw new ApiError(400, 'Only business cards have photos', undefined, 'NOT_BUSINESS');
  }
  const keys = card.galleryKeys ?? [];
  if (keys.length >= GALLERY_MAX) {
    throw new ApiError(409, `You can add up to ${GALLERY_MAX} photos`, undefined, 'GALLERY_FULL');
  }
  const fileName = buildFileName({
    kind: 'card',
    parts: [card.title, 'gallery', String(card._id).slice(-8), crypto.randomBytes(3).toString('hex')],
    mimeType: req.file.mimetype,
    originalName: req.file.originalname,
  });
  const key = await putObject({ folder: 'cards', fileName, buffer: req.file.buffer });
  card.galleryKeys = [...keys, key];
  await card.save();
  res.status(201).json({ success: true, data: toCardJson(card) });
});

/** DELETE /cards/:id/photos/:index — remove one gallery photo (0-based, in `photos` order). */
export const removeGalleryPhoto = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  const keys = card.galleryKeys ?? [];
  const i = Number(req.params.index);
  if (!Number.isInteger(i) || i < 0 || i >= keys.length) {
    throw new ApiError(404, 'Photo not found', undefined, 'PHOTO_NOT_FOUND');
  }
  const [gone] = keys.splice(i, 1);
  card.galleryKeys = keys;
  await card.save();
  await deleteObject({ key: gone });
  res.json({ success: true, data: toCardJson(card) });
});

/**
 * The share payload for one card — the link and what a QR should encode.
 *
 * `lastSharedAt` is stamped here rather than on the public read, because sharing
 * is something the owner did and opening is something a recipient did. Recording
 * the two as one event would make the studio's "last shared" meaningless.
 */
export const getCardShare = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);

  if (card.status === 'draft') {
    throw new ApiError(409, 'Publish the card before sharing it', undefined, 'CARD_NOT_LIVE');
  }
  if (!card.isActive) {
    throw new ApiError(409, 'This card is switched off — turn it back on before sharing it', undefined, 'CARD_NOT_LIVE');
  }

  card.lastSharedAt = new Date();
  await card.save();

  res.status(200).json({
    success: true,
    data: {
      url: `${env.storage.publicBaseUrl}/c/${card.slug}`,
      deepLink: `chum://card/${card.slug}`,
      // What the QR encodes. The same value the hotspot check-in scanner resolves
      // — see `resolveCard` below.
      qrPayload: `chum://card/${card.slug}`,
      title: card.title,
      slug: card.slug,
    },
  });
});

/**
 * Someone else opening a shared card.
 *
 * Only live cards resolve (published and switched on), which is what makes
 * archiving a card actually do something to links already in circulation. Rows
 * are filtered by the reader: see `toCardJson` — hidden rows never leave, and
 * `connect` rows (plus phone and email) only reach connections.
 */
/**
 * The slug inside anything a QR or link may carry: a bare slug, a deep link
 * (`chum://card/<slug>`), a share URL (`https://…/c/<slug>`), with or without a
 * `?query` or `#fragment`. The app's own QR adds `#<base64>` after the slug;
 * taking the last segment before stripping that read the fragment as the slug.
 */
export const slugFromCode = (code) =>
  String(code ?? '')
    .trim()
    .split('#')[0]
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .at(-1) || null;

const ownerJson = (profile) =>
  profile
    ? {
        userId: profile.userId,
        displayName: profile.displayName || profile.fullName || null,
        username: profile.username ?? null,
        avatarUrl: buildPublicUrl(profile.avatarKey),
      }
    : null;

/**
 * A card as `readerId` may see it, by slug — or null when they may not: unknown
 * slug, draft, archived, blocked either way, owner deleted. Team cards (BE-7)
 * too. `ref` says what it is, for saving it (BE-8). `count` adds a view;
 * reading the saved list does not.
 */
export const readCardBySlug = async (slug, readerId, { count = true } = {}) => {
  if (!slug) return null;
  const card = await Card.findOne({ slug, ...LIVE });
  if (!card) {
    // A team card's slug (BE-7): same 404 rules — block with the member or the
    // business owner, or a deleted member, hides it.
    const team = await findTeamCard(slug);
    if (!team) return null;
    const memberId = team.row.memberUserId;
    if ((await isBlockedPair(readerId, memberId)) || (await isBlockedPair(readerId, team.card.userId))) return null;
    const member = await Profile.findOne({ userId: memberId }).select('userId displayName fullName username avatarKey status');
    if (!member || member.status === 'deleted') return null;
    const updated = [team.card.updatedAt, team.row.updatedAt].filter(Boolean).sort((a, b) => b - a)[0] ?? null;
    return {
      data: { gated: [], ...teamCardJson(team.row, team.card), updatedAt: updated, owner: ownerJson(member) },
      ref: { cardId: null, teamMemberId: team.row._id, ownerId: memberId },
    };
  }

  // A block either way hides the card exactly as if it did not exist — the
  // Blocked users screen promises "Blocked people can't … see your cards".
  // Same 404 and wording as an unknown slug.
  if (await isBlockedPair(readerId, card.userId)) return null;

  const owner = await Profile.findOne({ userId: card.userId }).select(
    'userId displayName fullName username avatarKey status'
  );
  // A deleted account's cards are removed by the deletion flow; this covers the
  // window while a deletion is still running.
  if (owner?.status === 'deleted') return null;

  // Not awaited into the response path — a view counter must never be the reason
  // a card fails to open.
  if (count) Card.updateOne({ _id: card._id }, { $inc: { viewCount: 1 } }).catch(() => {});

  const isOwner = card.userId === readerId;
  const connected =
    !isOwner &&
    (await Connection.findOne({ ...pairKey(readerId, card.userId), status: 'accepted' }).select('_id').lean());

  return {
    data: {
      gated: [],
      ...toCardJson(card, { reader: isOwner ? 'owner' : connected ? 'connection' : 'stranger' }),
      owner: ownerJson(owner),
    },
    ref: { cardId: card._id, teamMemberId: null, ownerId: card.userId },
  };
};

const VIEW_VIA = new Set(['qr', 'link', 'nearby', 'hotspot', 'saved', 'chat']);

/**
 * GET /cards/slug/:slug?via=qr|link|nearby|hotspot|saved — open a card.
 * `via` says how it was reached (camera scan, shared link, nearby list, hotspot
 * swap, my Received list); it only shapes the owner's `card_scanned` notice
 * (BE-10) and the activity numbers. Unknown or missing reads as `link`.
 */
export const getPublicCard = asyncHandler(async (req, res) => {
  const found = await readCardBySlug(req.params.slug, req.user.id);
  if (!found) throw new ApiError(404, 'That card is not available');
  const via = VIEW_VIA.has(req.query.via) ? req.query.via : 'link';
  // Not awaited: the owner's notice must not slow the card down.
  recordCardScan({ slug: req.params.slug, ref: found.ref, title: found.data.title }, req.user.id, via);
  // BE-8: whether it is already in my Received list ("Saved" vs "Save").
  const saved =
    found.ref.ownerId === req.user.id
      ? null
      : await SavedCard.findOne({ userId: req.user.id, slug: req.params.slug }).select('_id').lean();
  res.status(200).json({ success: true, data: { ...found.data, saved: saved ? { id: String(saved._id) } : null } });
});

/**
 * Turns a scanned code into the account behind it — what hotspot-service calls
 * when a host points the camera at an attendee's card.
 *
 * Deliberately returns **only** the userId. The host is admitting somebody to an
 * event; they have no business receiving the email addresses and phone numbers
 * printed on the rest of the card, and an endpoint that returned the whole card
 * "for convenience" would hand them over on every scan.
 *
 * Accepts the several shapes a QR might legitimately hold — a deep link, a share
 * URL, or the bare slug — because deciding which is which belongs here, where
 * cards live, rather than in the scanner.
 */
export const resolveCard = asyncHandler(async (req, res) => {
  const code = String(req.query.code ?? '').trim();
  if (!code) throw new ApiError(400, 'Provide the scanned code');

  const slug = slugFromCode(code);
  if (!slug) throw new ApiError(400, 'That code carries no card');

  const card = await Card.findOne({ slug, ...LIVE }).select('userId slug');
  if (!card) throw new ApiError(404, 'That card is not recognised');

  // Blocked pair (scanner vs card owner, either way): same 404 as an unknown
  // code. hotspot-service already reads an upstream 404 as "not recognised".
  if (await isBlockedPair(req.user.id, card.userId)) throw new ApiError(404, 'That card is not recognised');

  // Counted as a scan for Card activity, without a notice: the attendee is
  // standing in front of the host being checked in (BE-10).
  recordCardScan({ slug, ref: { cardId: card._id, teamMemberId: null, ownerId: card.userId } }, req.user.id, 'checkin');

  res.status(200).json({ success: true, data: { userId: card.userId } });
});

/**
 * The card behind a shared `/c/<slug>` link, for the gateway's web page (BE-4).
 * A browser has no token, so it reads exactly what a stranger sees in the app:
 * public rows only, phone and email never, `gated` naming what a connection
 * would see. On top of the in-app stranger rules:
 *
 * - The owner's profile must be active. A deactivated account's cards are not
 *   handed to anonymous browsers (in the app they still open for signed-in
 *   people, as before).
 * - `reach: 'connections'` keeps the card off the open web. Reach is otherwise
 *   only stored until product settles what it means; this is the one reading
 *   that is safe whichever way that goes — a card limited to connections should
 *   not be the one thing anybody with the link can read.
 * - No `userId`, no counters. Views from the web page are not counted: link
 *   previewers (WhatsApp, Slack) fetch the page too, and would inflate it.
 *
 * Draft, archived, unknown, and every rule above answer the same 404.
 */
export const getCardPreview = asyncHandler(async (req, res) => {
  const slug = String(req.params.slug || '');
  const card = slug ? await Card.findOne({ slug, ...LIVE }) : null;
  if (!card) {
    // A team card (BE-7), for the /c web page.
    const team = await findTeamCard(slug);
    if (!team || team.card.reach === 'connections') throw new ApiError(404, 'That card is not available');
    const member = await Profile.findOne({ userId: team.row.memberUserId })
      .select('displayName fullName username avatarKey status')
      .lean();
    if (!member || (member.status ?? 'active') !== 'active') throw new ApiError(404, 'That card is not available');
    return res.status(200).json({
      success: true,
      data: {
        ...teamCardJson(team.row, team.card),
        owner: {
          displayName: member.displayName || member.fullName || null,
          username: member.username ?? null,
          avatarUrl: buildPublicUrl(member.avatarKey),
        },
      },
    });
  }
  if (card.reach === 'connections') throw new ApiError(404, 'That card is not available');

  const owner = await Profile.findOne({ userId: card.userId })
    .select('displayName fullName username avatarKey status')
    .lean();
  // `.lean()` skips schema defaults, and profiles made before `status` existed
  // have none stored — those are active.
  if (!owner || (owner.status ?? 'active') !== 'active') throw new ApiError(404, 'That card is not available');

  const { userId, ...json } = toCardJson(card, { reader: 'stranger' });
  res.status(200).json({
    success: true,
    data: {
      ...json,
      owner: {
        displayName: owner.displayName || owner.fullName || null,
        username: owner.username ?? null,
        avatarUrl: buildPublicUrl(owner.avatarKey),
      },
    },
  });
});
