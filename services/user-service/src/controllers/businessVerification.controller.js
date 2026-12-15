import { BUSINESS_CHECK_VALID_MS, BusinessVerification } from '../models/businessVerification.model.js';
import { Card, businessVerified } from '../models/card.model.js';
import { Profile } from '../models/profile.model.js';
import { fileRequest, latestRequest } from '../services/businessCheck.js';
import { closeTeam } from '../services/team.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';
import { buildPublicUrl } from '../utils/storage.js';
import { loadMyCard, toCardJson } from './card.controller.js';

/**
 * Business verification (BE-6) — Biz 17 "Show us the business online", BIZ-E
 * under review, BIZ-F couldn't verify, Biz 18 verified, BIZ-M yearly re-check,
 * "The business has closed".
 *
 * Owner side under /cards/:id, reviewer side under /admin/business-verifications.
 */

const loadBusinessCard = async (id, userId) => {
  const card = await loadMyCard(id, userId);
  if (card.kind !== 'business') {
    throw new ApiError(409, 'Only a Business card can be verified as a business', undefined, 'CARD_KIND');
  }
  return card;
};

/** What the Verification screens read. */
const stateJson = (card, request) => ({
  status: card.businessCheck?.status ?? 'none',
  verified: businessVerified(card),
  businessName: request?.businessName ?? card.work?.company ?? null,
  phone: request?.phone ?? null,
  link: request?.link ?? null,
  // The reviewer's words on "We couldn't verify …".
  note: card.businessCheck?.status === 'needs_changes' ? (request?.note ?? null) : null,
  reason: request?.reason ?? null,
  submittedAt: request?.createdAt ?? null,
  approvedName: card.businessCheck?.approvedName ?? null,
  checkedAt: card.businessCheck?.checkedAt ?? null,
  expiresAt: card.businessCheck?.expiresAt ?? null,
  recheckReminder: request?.recheckReminder ?? true,
});

/** GET /cards/:id/business-verification */
export const getBusinessCheck = asyncHandler(async (req, res) => {
  const card = await loadBusinessCard(req.params.id, req.user.id);
  res.status(200).json({ success: true, data: stateJson(card, await latestRequest(card._id)) });
});

/**
 * POST /cards/:id/business-verification { businessName, phone, link }
 *
 * First check, "Send again" after needs-changes, "Edit details" while in
 * review, and the yearly re-check all come here. The business name becomes the
 * card's `work.company`, as in the app.
 */
export const submitBusinessCheck = asyncHandler(async (req, res) => {
  const card = await loadBusinessCard(req.params.id, req.user.id);
  if (!card.isActive) {
    throw new ApiError(409, 'Restore the card before verifying it', undefined, 'CARD_NOT_LIVE');
  }
  const { businessName, phone, link } = req.body;

  const recheck = businessVerified(card) && card.businessCheck.approvedName === businessName;
  card.work = { ...(card.work?.toObject?.() ?? {}), company: businessName };
  const request = await fileRequest(card, { businessName, phone, link, reason: recheck ? 'recheck' : 'first' });

  res.status(201).json({ success: true, data: stateJson(card, request) });
});

/** PATCH /cards/:id/business-verification { recheckReminder } — "Remind me 30 days before". */
export const updateBusinessCheck = asyncHandler(async (req, res) => {
  const card = await loadBusinessCard(req.params.id, req.user.id);
  const request = await latestRequest(card._id);
  if (!request) throw new ApiError(409, 'Send the business for review first', undefined, 'NO_BUSINESS_CHECK');
  request.recheckReminder = req.body.recheckReminder;
  await request.save();
  res.status(200).json({ success: true, data: stateJson(card, request) });
});

/**
 * POST /cards/:id/business/close — "The business has closed". The badge goes
 * and any request in review is dropped; the card stays live as Self-declared.
 * Team cards drop the business too (BE-7).
 */
export const closeBusiness = asyncHandler(async (req, res) => {
  const card = await loadBusinessCard(req.params.id, req.user.id);
  await BusinessVerification.updateMany({ cardId: card._id, status: 'pending' }, { $set: { status: 'closed' } });
  card.businessCheck = { status: 'closed', approvedName: null, checkedAt: null, expiresAt: null };
  await card.save();
  // Every team card stops showing the business; members get a notice (BE-7).
  await closeTeam(card, { why: 'closed' });
  res.status(200).json({ success: true, data: toCardJson(card) });
});

// --- Reviewer -------------------------------------------------------------------

const requestJson = (request, card, owner) => ({
  ...request.toJSON(),
  card: card
    ? {
        id: String(card._id),
        title: card.title,
        company: card.work?.company ?? null,
        status: card.status,
        isActive: card.isActive,
        photoUrl: buildPublicUrl(card.photoKey),
        verified: businessVerified(card),
        expiresAt: card.businessCheck?.expiresAt ?? null,
      }
    : null,
  user: owner ? { userId: owner.userId, fullName: owner.fullName ?? null, username: owner.username ?? null } : null,
});

/** GET /admin/business-verifications?status=pending|approved|needs_changes|all — oldest first. */
export const adminListBusinessChecks = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const status = req.query.status || 'pending';
  const filter = status === 'all' ? {} : { status };

  const [items, total] = await Promise.all([
    BusinessVerification.find(filter)
      .sort({ createdAt: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit),
    BusinessVerification.countDocuments(filter),
  ]);
  const [cards, profiles] = await Promise.all([
    Card.find({ _id: { $in: items.map((item) => item.cardId) } }),
    Profile.find({ userId: { $in: items.map((item) => item.userId) } }).select('userId fullName username').lean(),
  ]);
  const cardById = new Map(cards.map((card) => [String(card._id), card]));
  const profileById = new Map(profiles.map((profile) => [profile.userId, profile]));

  res.status(200).json({
    success: true,
    data: items.map((item) => requestJson(item, cardById.get(String(item.cardId)), profileById.get(item.userId))),
    meta: pageMeta(q, total),
  });
});

const loadPendingRequest = async (id) => {
  const request = await BusinessVerification.findById(id);
  if (!request) throw new ApiError(404, 'Request not found');
  if (request.status !== 'pending') {
    throw new ApiError(409, `This request is already ${request.status}`, { status: request.status }, 'NOT_PENDING');
  }
  const card = await Card.findById(request.cardId);
  if (!card || card.kind !== 'business') {
    throw new ApiError(409, 'The card behind this request is gone', undefined, 'CARD_GONE');
  }
  return { request, card };
};

/** GET /admin/business-verifications/:id */
export const adminGetBusinessCheck = asyncHandler(async (req, res) => {
  const request = await BusinessVerification.findById(req.params.id);
  if (!request) throw new ApiError(404, 'Request not found');
  const [card, owner] = await Promise.all([
    Card.findById(request.cardId),
    Profile.findOne({ userId: request.userId }).select('userId fullName username').lean(),
  ]);
  res.status(200).json({ success: true, data: requestJson(request, card, owner) });
});

/** POST /admin/business-verifications/:id/approve — Verified business for a year. */
export const adminApproveBusinessCheck = asyncHandler(async (req, res) => {
  const { request, card } = await loadPendingRequest(req.params.id);
  const now = new Date();

  request.status = 'approved';
  request.note = null;
  request.reviewedAt = now;
  request.reviewedBy = req.user.id;
  await request.save();

  card.businessCheck = {
    status: 'approved',
    approvedName: request.businessName,
    checkedAt: now,
    expiresAt: new Date(now.getTime() + BUSINESS_CHECK_VALID_MS),
  };
  await card.save();

  // No actor: who reviewed it is not the owner's business (same as KYC).
  notify({
    userId: card.userId,
    type: 'card_business_verified',
    subject: { kind: 'card', id: String(card._id), preview: `${request.businessName} is now a Verified business.` },
    deepLink: `/card-studio/${card._id}`,
  });

  res.status(200).json({ success: true, data: requestJson(request, card, null) });
});

/** POST /admin/business-verifications/:id/reject { note } — "We couldn't verify …". */
export const adminRejectBusinessCheck = asyncHandler(async (req, res) => {
  const { request, card } = await loadPendingRequest(req.params.id);

  request.status = 'needs_changes';
  request.note = req.body.note;
  request.reviewedAt = new Date();
  request.reviewedBy = req.user.id;
  await request.save();

  // A refused re-check does not take away a badge that is still in date.
  card.businessCheck = { ...(card.businessCheck?.toObject?.() ?? {}), status: 'needs_changes' };
  await card.save();

  notify({
    userId: card.userId,
    type: 'card_business_needs_changes',
    subject: { kind: 'card', id: String(card._id), preview: `We couldn't verify ${request.businessName}: ${req.body.note}`.slice(0, 160) },
    deepLink: `/card-studio/${card._id}`,
  });

  res.status(200).json({ success: true, data: requestJson(request, card, null) });
});
