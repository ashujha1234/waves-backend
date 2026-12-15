import crypto from 'node:crypto';

import { Card, businessVerified } from '../models/card.model.js';
import { Profile } from '../models/profile.model.js';
import {
  ACTIVE_TEAM_STATUSES,
  MAX_TEAM_SIZE,
  TEAM_INVITE_TTL_MS,
  TEAM_RESEND_AFTER_MS,
  TeamMember,
  normalizePhone,
} from '../models/teamMember.model.js';
import { getContact, getUserIdByPhone } from '../services/auth.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';
import { loadMyCard, newSlug, teamCardJson } from './card.controller.js';

/**
 * Team cards (BE-7) — Biz 16–18 owner side (invite by phone, invite QR, Your
 * team, member, remove) and the member side (invite, accept / decline, team
 * card, leave). See models/teamMember.model.js for the rules.
 */

const DUPLICATE_KEY = 11000;
const LIVE = { isActive: true, status: { $ne: 'draft' } };

const isLive = (card) => Boolean(card && card.isActive && card.status !== 'draft');

const company = (card) => card.work?.company || 'the business';

const profileActor = async (userId) => {
  const profile = await Profile.findOne({ userId }).select('userId displayName fullName username avatarKey').lean();
  return profile
    ? {
        userId,
        displayName: profile.displayName || profile.fullName || null,
        username: profile.username ?? null,
        avatarUrl: buildPublicUrl(profile.avatarKey),
      }
    : { userId };
};

/** The owner's Business card, ready to issue team cards. */
const loadTeamCard = async (id, userId, { mustBeVerified = false } = {}) => {
  const card = await loadMyCard(id, userId);
  if (card.kind !== 'business') {
    throw new ApiError(409, 'Only a Business card has a team', undefined, 'CARD_KIND');
  }
  if (mustBeVerified && !(isLive(card) && businessVerified(card))) {
    throw new ApiError(
      409,
      'Team invites open once the business is verified',
      undefined,
      'BUSINESS_NOT_VERIFIED'
    );
  }
  return card;
};

const isExpiredInvite = (row) => row.status === 'invited' && row.inviteExpiresAt && row.inviteExpiresAt <= new Date();

/** A row as the owner sees it on Your team. */
const memberJson = (row) => ({
  id: String(row._id),
  name: row.name,
  role: row.role,
  phone: row.phone,
  via: row.via,
  // "expired" is an invite past its 24 hours — Resend brings it back.
  status: isExpiredInvite(row) ? 'expired' : row.status,
  invitedAt: row.invitedAt,
  inviteExpiresAt: row.inviteExpiresAt,
  joinedAt: row.joinedAt,
  memberUserId: row.status === 'joined' ? row.memberUserId : null,
});

const loadRow = async (card, memberId) => {
  const row = await TeamMember.findOne({ _id: memberId, businessCardId: card._id }).catch(() => null);
  if (!row) throw new ApiError(404, 'Team member not found');
  return row;
};

const sendInviteNotice = async (row, card, ownerId) => {
  if (!row.memberUserId) return;
  const actor = await profileActor(ownerId);
  notify({
    userId: row.memberUserId,
    type: 'card_team_invite',
    actor,
    subject: {
      kind: 'card',
      id: String(row._id),
      preview: `${actor.displayName || 'The owner'} added you as ${row.role} at ${company(card)}. Tap to accept.`,
      imageUrl: buildPublicUrl(card.photoKey) ?? undefined,
    },
    deepLink: `/team-invites/${row._id}`,
  });
};

// --- Owner ---------------------------------------------------------------------

/** GET /cards/:id/team — Your team: joined first, then invites. */
export const listTeam = asyncHandler(async (req, res) => {
  const card = await loadTeamCard(req.params.id, req.user.id);
  const rows = await TeamMember.find({ businessCardId: card._id, status: { $in: ACTIVE_TEAM_STATUSES } }).sort({
    status: -1,
    joinedAt: 1,
    invitedAt: 1,
  });
  const members = rows.map(memberJson);
  res.status(200).json({
    success: true,
    data: members,
    meta: {
      joined: members.filter((m) => m.status === 'joined').length,
      invited: members.filter((m) => m.status === 'invited').length,
      expired: members.filter((m) => m.status === 'expired').length,
      verified: businessVerified(card),
    },
  });
});

/** POST /cards/:id/team/invites { phone, name, role? } */
export const inviteMember = asyncHandler(async (req, res) => {
  const ownerId = req.user.id;
  const card = await loadTeamCard(req.params.id, ownerId, { mustBeVerified: true });
  const phone = normalizePhone(req.body.phone);
  if (!phone) throw new ApiError(400, 'Add a 10-digit phone number', { phone: 'Not a phone number' }, 'INVALID_PHONE');

  const size = await TeamMember.countDocuments({ businessCardId: card._id, status: { $in: ACTIVE_TEAM_STATUSES } });
  if (size >= MAX_TEAM_SIZE) {
    throw new ApiError(409, `A team can have up to ${MAX_TEAM_SIZE} people`, undefined, 'TEAM_FULL');
  }

  const lookup = await getUserIdByPhone(phone);
  const memberUserId = lookup.ok ? lookup.data?.userId ?? null : null;
  if (memberUserId === ownerId) {
    throw new ApiError(409, "That's your own number", undefined, 'CANNOT_INVITE_SELF');
  }

  const now = new Date();
  let row;
  try {
    row = await TeamMember.create({
      businessCardId: card._id,
      ownerId,
      phone,
      memberUserId,
      name: req.body.name,
      role: req.body.role || 'Team member',
      via: 'phone',
      status: 'invited',
      invitedAt: now,
      inviteExpiresAt: new Date(now.getTime() + TEAM_INVITE_TTL_MS),
    });
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) {
      throw new ApiError(409, 'This person is already on your team or invited', undefined, 'ALREADY_ON_TEAM');
    }
    throw error;
  }

  await sendInviteNotice(row, card, ownerId);
  res.status(201).json({
    success: true,
    // false: nobody on Chum has this verified number yet. The invite waits for
    // them to sign up with it; the app can offer to share a message meanwhile.
    data: { ...memberJson(row), reachedOnChum: Boolean(memberUserId) },
  });
});

/** POST /cards/:id/team/invites/:memberId/resend — another 24 hours. */
export const resendInvite = asyncHandler(async (req, res) => {
  const card = await loadTeamCard(req.params.id, req.user.id, { mustBeVerified: true });
  const row = await loadRow(card, req.params.memberId);
  if (row.status !== 'invited') {
    throw new ApiError(409, 'Only a waiting invite can be sent again', { status: row.status }, 'NOT_INVITED');
  }
  if (row.invitedAt && Date.now() - row.invitedAt.getTime() < TEAM_RESEND_AFTER_MS) {
    throw new ApiError(
      429,
      'Wait a moment before sending it again',
      { retryAfterSec: Math.ceil((row.invitedAt.getTime() + TEAM_RESEND_AFTER_MS - Date.now()) / 1000) },
      'RESEND_TOO_SOON'
    );
  }
  if (!row.memberUserId && row.phone) {
    const lookup = await getUserIdByPhone(row.phone);
    if (lookup.ok && lookup.data?.userId !== req.user.id) row.memberUserId = lookup.data?.userId ?? null;
  }
  const now = new Date();
  row.invitedAt = now;
  row.inviteExpiresAt = new Date(now.getTime() + TEAM_INVITE_TTL_MS);
  await row.save();
  await sendInviteNotice(row, card, req.user.id);
  res.status(200).json({ success: true, data: { ...memberJson(row), reachedOnChum: Boolean(row.memberUserId) } });
});

/** PATCH /cards/:id/team/:memberId { role } — "X's card now says …". */
export const updateMember = asyncHandler(async (req, res) => {
  const card = await loadTeamCard(req.params.id, req.user.id);
  const row = await loadRow(card, req.params.memberId);
  if (!ACTIVE_TEAM_STATUSES.includes(row.status)) {
    throw new ApiError(409, 'This person is no longer on the team', { status: row.status }, 'NOT_ON_TEAM');
  }
  row.role = req.body.role;
  await row.save();
  res.status(200).json({ success: true, data: memberJson(row) });
});

/**
 * DELETE /cards/:id/team/:memberId — cancel an invite, or remove someone who
 * joined ("Their card stops showing … today"). Their own cards are untouched.
 */
export const removeMember = asyncHandler(async (req, res) => {
  const card = await loadTeamCard(req.params.id, req.user.id);
  const row = await loadRow(card, req.params.memberId);
  if (!ACTIVE_TEAM_STATUSES.includes(row.status)) {
    throw new ApiError(409, 'This person is no longer on the team', { status: row.status }, 'NOT_ON_TEAM');
  }
  const wasJoined = row.status === 'joined';
  row.status = wasJoined ? 'removed' : 'cancelled';
  row.endedAt = new Date();
  await row.save();

  if (wasJoined && row.memberUserId) {
    notify({
      userId: row.memberUserId,
      type: 'card_team_removed',
      subject: {
        kind: 'card',
        id: String(row._id),
        preview: `${company(card)} removed you from its team. Your own cards aren't affected.`,
      },
      deepLink: '/cards',
    });
  }
  res.status(200).json({ success: true, data: memberJson(row) });
});

/**
 * POST /cards/:id/team/invite-qr — "Show invite QR". One code for the business,
 * good for 24 hours; asking again within that time returns the same code.
 */
export const getInviteQr = asyncHandler(async (req, res) => {
  const card = await loadTeamCard(req.params.id, req.user.id, { mustBeVerified: true });
  const now = new Date();
  if (!card.teamInvite?.token || !card.teamInvite.expiresAt || card.teamInvite.expiresAt <= now) {
    card.teamInvite = {
      token: crypto.randomBytes(12).toString('base64url'),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + TEAM_INVITE_TTL_MS),
    };
    await card.save();
  }
  const { token, issuedAt, expiresAt } = card.teamInvite;
  res.status(200).json({
    success: true,
    data: {
      token,
      // What the QR encodes. The app opens it with GET/POST /cards/team-join/:token.
      qrPayload: `chum://team/join/${token}`,
      issuedAt,
      expiresAt,
      business: company(card),
    },
  });
});

// --- Member ------------------------------------------------------------------

/** The caller's verified phone, or null (auth-service down counts as none). */
const myPhone = async (userId) => {
  const contact = await getContact(userId);
  return contact.ok ? contact.data?.phone ?? null : null;
};

const mineFilter = (userId, phone) => ({
  $or: [{ memberUserId: userId }, ...(phone ? [{ phone }] : [])],
});

const inviteJson = async (row, card) => ({
  id: String(row._id),
  name: row.name,
  role: row.role,
  invitedAt: row.invitedAt,
  inviteExpiresAt: row.inviteExpiresAt,
  owner: await profileActor(row.ownerId),
  // The card they would get — the "preview" tile on the invite screen.
  preview: teamCardJson(row, card),
});

/** GET /cards/team-invites — invites waiting for me (by account, or by my verified phone). */
export const listMyInvites = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const phone = await myPhone(userId);
  const rows = await TeamMember.find({
    status: 'invited',
    inviteExpiresAt: { $gt: new Date() },
    ownerId: { $ne: userId },
    ...mineFilter(userId, phone),
  }).sort({ invitedAt: -1 });
  const cards = await Card.find({ _id: { $in: rows.map((row) => row.businessCardId) }, ...LIVE });
  const byId = new Map(cards.map((card) => [String(card._id), card]));
  const data = [];
  for (const row of rows) {
    const card = byId.get(String(row.businessCardId));
    // eslint-disable-next-line no-await-in-loop -- a handful at most
    if (card) data.push(await inviteJson(row, card));
  }
  res.status(200).json({ success: true, data });
});

const loadMyInvite = async (req) => {
  const userId = req.user.id;
  const row = await TeamMember.findById(req.params.memberId).catch(() => null);
  const phone = row && row.memberUserId !== userId ? await myPhone(userId) : null;
  const mine = row && (row.memberUserId === userId || (phone && row.phone === phone));
  if (!mine) throw new ApiError(404, 'Invite not found');
  if (row.status !== 'invited') {
    throw new ApiError(409, `This invite is already ${row.status}`, { status: row.status }, 'NOT_INVITED');
  }
  if (isExpiredInvite(row)) {
    throw new ApiError(410, 'This invite has expired. Ask the owner to send it again.', undefined, 'INVITE_EXPIRED');
  }
  const card = await Card.findById(row.businessCardId);
  if (!isLive(card)) throw new ApiError(410, 'This business is no longer on Chum', undefined, 'INVITE_EXPIRED');
  return { row, card };
};

const tellOwner = async (row, card, type, preview) =>
  notify({
    userId: row.ownerId,
    type,
    actor: await profileActor(row.memberUserId),
    subject: { kind: 'card', id: String(row._id), preview },
    deepLink: `/card-studio/${card._id}/team`,
  });

const joinRow = async (row, userId) => {
  row.status = 'joined';
  row.memberUserId = userId;
  row.joinedAt = new Date();
  row.slug = row.slug ?? newSlug();
  try {
    await row.save();
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) {
      throw new ApiError(409, "You're already on this team", undefined, 'ALREADY_ON_TEAM');
    }
    throw error;
  }
};

/** POST /cards/team-invites/:memberId/accept — the team card is issued. */
export const acceptInvite = asyncHandler(async (req, res) => {
  const { row, card } = await loadMyInvite(req);
  await joinRow(row, req.user.id);
  await tellOwner(row, card, 'card_team_joined', `${row.name} joined ${company(card)} as ${row.role}.`);
  res.status(200).json({ success: true, data: teamCardJson(row, card) });
});

/** POST /cards/team-invites/:memberId/decline — the owner is told; no reason is shared. */
export const declineInvite = asyncHandler(async (req, res) => {
  const { row, card } = await loadMyInvite(req);
  row.status = 'declined';
  row.memberUserId = req.user.id;
  row.endedAt = new Date();
  await row.save();
  await tellOwner(row, card, 'card_team_declined', `${row.name} declined the invite to ${company(card)}.`);
  res.status(200).json({ success: true, data: { id: String(row._id), status: row.status } });
});

/**
 * GET /cards/team-cards — my team cards ("TEAM CARDS" above "MY CARDS"). Not
 * part of the five-card allowance. `live: false` while the business card is
 * switched off.
 */
export const listMyTeamCards = asyncHandler(async (req, res) => {
  const rows = await TeamMember.find({ memberUserId: req.user.id, status: 'joined' }).sort({ joinedAt: -1 });
  const cards = await Card.find({ _id: { $in: rows.map((row) => row.businessCardId) } });
  const byId = new Map(cards.map((card) => [String(card._id), card]));
  const data = rows
    .map((row) => {
      const card = byId.get(String(row.businessCardId));
      return card ? { ...teamCardJson(row, card), live: isLive(card) } : null;
    })
    .filter(Boolean);
  res.status(200).json({ success: true, data });
});

/** POST /cards/team-cards/:memberId/leave — "Leave the team: any time". */
export const leaveTeam = asyncHandler(async (req, res) => {
  const row = await TeamMember.findOne({ _id: req.params.memberId, memberUserId: req.user.id, status: 'joined' }).catch(
    () => null
  );
  if (!row) throw new ApiError(404, 'Team card not found');
  row.status = 'left';
  row.endedAt = new Date();
  await row.save();
  const card = await Card.findById(row.businessCardId);
  if (card) await tellOwner(row, card, 'card_team_left', `${row.name} left ${company(card)}.`);
  res.status(200).json({ success: true, data: { id: String(row._id), status: row.status } });
});

const loadByToken = async (token) => {
  const card = await Card.findOne({ 'teamInvite.token': String(token), kind: 'business', ...LIVE });
  if (!card) throw new ApiError(404, 'That invite code is not recognised', undefined, 'INVITE_NOT_FOUND');
  if (card.teamInvite.expiresAt <= new Date()) {
    throw new ApiError(410, 'This invite QR has expired. Ask for a new one.', undefined, 'INVITE_EXPIRED');
  }
  return card;
};

/** GET /cards/team-join/:token — what the scanned invite QR is for. */
export const previewTeamJoin = asyncHandler(async (req, res) => {
  const card = await loadByToken(req.params.token);
  res.status(200).json({
    success: true,
    data: {
      business: company(card),
      logoUrl: buildPublicUrl(card.photoKey),
      verified: businessVerified(card),
      expiresAt: card.teamInvite.expiresAt,
      owner: await profileActor(card.userId),
    },
  });
});

/**
 * POST /cards/team-join/:token — join by the invite QR, scanned at the business.
 * Joins straight away as "Team member", named from the scanner's profile; the
 * owner can change the role. A waiting phone invite for the scanner is taken up
 * instead of making a second row.
 */
export const joinByQr = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const card = await loadByToken(req.params.token);
  if (card.userId === userId) throw new ApiError(409, "That's your own business", undefined, 'CANNOT_INVITE_SELF');
  if (!businessVerified(card)) {
    throw new ApiError(409, 'Team invites open once the business is verified', undefined, 'BUSINESS_NOT_VERIFIED');
  }

  const phone = await myPhone(userId);
  const existing = await TeamMember.findOne({
    businessCardId: card._id,
    status: { $in: ACTIVE_TEAM_STATUSES },
    ...mineFilter(userId, phone),
  });
  if (existing?.status === 'joined') {
    throw new ApiError(409, "You're already on this team", undefined, 'ALREADY_ON_TEAM');
  }

  let row = existing;
  if (!row) {
    const size = await TeamMember.countDocuments({ businessCardId: card._id, status: { $in: ACTIVE_TEAM_STATUSES } });
    if (size >= MAX_TEAM_SIZE) throw new ApiError(409, `A team can have up to ${MAX_TEAM_SIZE} people`, undefined, 'TEAM_FULL');
    const me = await profileActor(userId);
    row = new TeamMember({
      businessCardId: card._id,
      ownerId: card.userId,
      phone,
      name: me.displayName || me.username || 'Team member',
      role: 'Team member',
      via: 'qr',
    });
  }
  await joinRow(row, userId);
  await tellOwner(row, card, 'card_team_joined', `${row.name} joined ${company(card)} with the invite QR.`);
  res.status(200).json({ success: true, data: teamCardJson(row, card) });
});
