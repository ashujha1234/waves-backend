import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { Card } from '../models/card.model.js';
import {
  WORK_EMAIL_RULES as RULES,
  WorkEmail,
  WorkEmailCode,
  WorkEmailSend,
  domainFitsCompany,
  domainOf,
} from '../models/workEmail.model.js';
import { sendWorkEmailCode } from '../services/auth.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { cardSettings } from '../utils/consoleSettings.js';
import { domainRefusal } from '../utils/organisations.js';
import { loadMyCard, toCardJson } from './card.controller.js';

/**
 * Work email badge (BE-5): send a code to a work address, check it, and put the
 * badge on a card. Rules match the app's LocalWorkEmailService, which this
 * replaces: 6 digits, 10 minutes, 5 tries then a 15-minute lock, 60 s between
 * sends, 10 sends a day per account and 5 per address.
 *
 * Verifying does not need a card: the Company card flow verifies at step 2,
 * before the card exists. The badge is then put on a card with `cardId` on
 * verify/move, or later with POST /cards/:id/badge.
 */

const BADGE_KINDS = new Set(['company', 'professional', 'business']);
const DAY_MS = 24 * 60 * 60 * 1000;

/** AD-12: free-mail list, blocked / lookalike domains (console settings + Organisations). */
const assertDomainTaken = async (domain) => {
  const no = await domainRefusal(domain);
  if (no) throw new ApiError(no.status, no.message, no.details, no.code);
};

/** AD-12: the console's Settings → Card verification rules that this flow uses. */
const liveRules = async () => {
  const s = await cardSettings();
  return {
    codeLifetimeMs: s.codeMinutes * 60_000,
    triesPerCode: s.triesPerCode,
    maxCodesPerAddressPerDay: s.codesPerDay,
    maxCodesPerUserPerDay: Math.max(RULES.maxCodesPerUserPerDay, s.codesPerDay * 2),
    recheckMonths: s.recheckMonths,
  };
};

const addMonths = (date, months) => {
  const d = new Date(date);
  d.setMonth(d.getMonth() + months);
  return d;
};

const secondsUntil = (date) => Math.max(1, Math.ceil((new Date(date).getTime() - Date.now()) / 1000));

// Bound to the user and the address, so a code is useless for any other pair.
const hashCode = (userId, email, code) =>
  crypto.createHmac('sha256', env.jwt.accessSecret).update(`${userId}:${email}:${code}`).digest('hex');

const sameHash = (a, b) => Boolean(a && b) && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const tooManyTries = (lockedUntil) =>
  new ApiError(
    429,
    'Too many wrong codes. Try again later.',
    { retryAfterSec: secondsUntil(lockedUntil) },
    'TOO_MANY_TRIES'
  );

const addressJson = (doc) => ({
  email: doc.email,
  domain: doc.domain,
  verifiedAt: doc.verifiedAt,
  expiresAt: doc.expiresAt,
  expired: doc.expiresAt <= new Date(),
});

const badgeFor = (doc) => ({
  type: 'work_email',
  email: doc.email,
  domain: doc.domain,
  verifiedAt: doc.verifiedAt,
  expiresAt: doc.expiresAt,
});

/** Re-verifying an address refreshes the badge on every card that carries it. */
const refreshBadges = (userId, doc) =>
  Card.updateMany({ userId, 'badge.email': doc.email }, { $set: { badge: badgeFor(doc) } });

/**
 * Puts the badge for a verified, unexpired address the user holds on one of
 * their work cards. A General card has no badge.
 */
const assertBadgeKind = (card) => {
  if (card && !BADGE_KINDS.has(card.kind)) {
    throw new ApiError(409, 'Only Company, Professional and Business cards carry a work email badge', undefined, 'CARD_KIND');
  }
};

const putBadgeOnCard = async (card, doc) => {
  assertBadgeKind(card);
  await assertDomainTaken(doc.domain);
  card.badge = badgeFor(doc);
  if (!card.work?.domain) card.work = { ...(card.work?.toObject?.() ?? {}), domain: doc.domain };
  await card.save();
  return toCardJson(card);
};

/** GET /cards/work-email — the addresses this account holds. */
export const listMyWorkEmails = asyncHandler(async (req, res) => {
  const docs = await WorkEmail.find({ userId: req.user.id }).sort({ verifiedAt: -1 });
  res.status(200).json({ success: true, data: docs.map(addressJson) });
});

/** POST /cards/work-email/send { email, company? } */
export const sendCode = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { email, company } = req.body;
  const domain = domainOf(email);

  await assertDomainTaken(domain);
  const rules = await liveRules();
  if (company && !domainFitsCompany(email, company)) {
    const label = domain.split('.')[0];
    throw new ApiError(
      422,
      `${domain} does not look like ${company}`,
      { domain, suggestedCompany: label ? label[0].toUpperCase() + label.slice(1) : null },
      'DOMAIN_MISMATCH'
    );
  }

  const state = await WorkEmailCode.findOne({ userId });
  if (state?.lockedUntil && state.lockedUntil > new Date()) throw tooManyTries(state.lockedUntil);
  if (state?.lastSentAt && Date.now() - state.lastSentAt.getTime() < RULES.resendAfterMs) {
    throw new ApiError(
      429,
      'Wait a moment before asking for another code',
      { retryAfterSec: secondsUntil(state.lastSentAt.getTime() + RULES.resendAfterMs) },
      'RESEND_TOO_SOON'
    );
  }

  const since = new Date(Date.now() - DAY_MS);
  const [byUser, byAddress] = await Promise.all([
    WorkEmailSend.countDocuments({ userId, createdAt: { $gt: since } }),
    WorkEmailSend.countDocuments({ email, createdAt: { $gt: since } }),
  ]);
  if (byUser >= rules.maxCodesPerUserPerDay || byAddress >= rules.maxCodesPerAddressPerDay) {
    throw new ApiError(429, "You've asked for the most codes allowed today. Try again tomorrow.", undefined, 'DAILY_LIMIT');
  }

  const code = String(crypto.randomInt(0, 10 ** RULES.codeLength)).padStart(RULES.codeLength, '0');
  const ttlSeconds = rules.codeLifetimeMs / 1000;
  const mail = await sendWorkEmailCode({ to: email, code, ttlSeconds });
  if (!mail.ok) throw new ApiError(503, 'Could not send the code right now. Try again.', undefined, 'MAIL_UNAVAILABLE');

  const now = new Date();
  // A new code replaces the old one and resets its tries. A lock is kept (checked above).
  await WorkEmailCode.updateOne(
    { userId },
    {
      $set: {
        email,
        codeHash: hashCode(userId, email, code),
        expiresAt: new Date(now.getTime() + rules.codeLifetimeMs),
        wrongTries: 0,
        lockedUntil: null,
        lastSentAt: now,
      },
    },
    { upsert: true }
  );
  await WorkEmailSend.create({ userId, email });

  res.status(200).json({
    success: true,
    data: { email, resendInSec: RULES.resendAfterMs / 1000, expiresInSec: ttlSeconds, codeLength: RULES.codeLength, triesPerCode: rules.triesPerCode },
  });
});

/**
 * POST /cards/work-email/verify { email, code, cardId? }
 *
 * A right code for an address another account holds (and whose badge has not
 * expired) answers 409 EMAIL_IN_USE and opens a 10-minute window for
 * POST /cards/work-email/move. An expired hold elsewhere is simply taken over.
 */
export const verifyCode = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { email, code, cardId } = req.body;
  // Check the card up front: a wrong id should not cost the code.
  const card = cardId ? await loadMyCard(cardId, userId) : null;
  assertBadgeKind(card);
  // A code sent before the domain was blocked no longer counts.
  await assertDomainTaken(domainOf(email));
  const rules = await liveRules();

  const state = await WorkEmailCode.findOne({ userId });
  if (state?.lockedUntil && state.lockedUntil > new Date()) throw tooManyTries(state.lockedUntil);
  if (!state?.codeHash || state.email !== email || !state.expiresAt || state.expiresAt <= new Date()) {
    throw new ApiError(410, 'This code has expired. Ask for a new one.', undefined, 'CODE_EXPIRED');
  }

  if (!sameHash(state.codeHash, hashCode(userId, email, code))) {
    state.wrongTries += 1;
    if (state.wrongTries >= rules.triesPerCode) {
      state.lockedUntil = new Date(Date.now() + RULES.lockoutMs);
      state.codeHash = null;
      await state.save();
      throw tooManyTries(state.lockedUntil);
    }
    await state.save();
    throw new ApiError(
      400,
      'That code is not right',
      { triesLeft: rules.triesPerCode - state.wrongTries },
      'WRONG_CODE'
    );
  }

  // Right code: it is spent either way.
  state.codeHash = null;
  state.wrongTries = 0;

  const now = new Date();
  const held = await WorkEmail.findOne({ email });
  if (held && held.userId !== userId && held.expiresAt > now) {
    state.provenEmail = email;
    state.provenAt = now;
    await state.save();
    throw new ApiError(
      409,
      'This work email is verified on another Chum account',
      { canMove: true, moveWithinSec: RULES.moveWindowMs / 1000 },
      'EMAIL_IN_USE'
    );
  }
  await state.save();

  const doc = await takeAddress({ email, userId, previous: held, now });
  const cardJson = card ? await putBadgeOnCard(card, doc) : null;
  res.status(200).json({ success: true, data: { ...addressJson(doc), card: cardJson } });
});

/**
 * Gives `email` to `userId`, stamped verified now. If another account held it,
 * the badge comes off that account's cards and, when `tell` is set, they are
 * told.
 */
const takeAddress = async ({ email, userId, previous, now, tell = false }) => {
  const { recheckMonths } = await liveRules();
  const fields = {
    email,
    domain: domainOf(email),
    userId,
    verifiedAt: now,
    expiresAt: addMonths(now, recheckMonths),
  };
  const doc = await WorkEmail.findOneAndUpdate({ email }, { $set: fields }, { upsert: true, new: true });

  if (previous && previous.userId !== userId) {
    await Card.updateMany({ userId: previous.userId, 'badge.email': email }, { $set: { badge: null } });
    if (tell) {
      notify({
        userId: previous.userId,
        type: 'card_badge_moved',
        subject: {
          kind: 'card',
          preview: `Your ${fields.domain} work email badge moved to another Chum account. Your cards show Self-declared.`,
        },
        deepLink: '/cards',
      });
    }
  }
  await refreshBadges(userId, doc);
  return doc;
};

/** POST /cards/work-email/move { email, cardId? } — after a verify answered EMAIL_IN_USE. */
export const moveBadgeHere = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const { email, cardId } = req.body;
  const card = cardId ? await loadMyCard(cardId, userId) : null;
  assertBadgeKind(card);
  await assertDomainTaken(domainOf(email));

  const state = await WorkEmailCode.findOne({ userId });
  const proven =
    state?.provenEmail === email && state.provenAt && Date.now() - state.provenAt.getTime() < RULES.moveWindowMs;
  if (!proven) {
    throw new ApiError(409, 'Enter the code sent to this address first', undefined, 'CODE_REQUIRED');
  }
  state.provenEmail = null;
  state.provenAt = null;
  await state.save();

  const held = await WorkEmail.findOne({ email });
  const doc = await takeAddress({ email, userId, previous: held, now: new Date(), tell: true });
  const cardJson = card ? await putBadgeOnCard(card, doc) : null;
  res.status(200).json({ success: true, data: { ...addressJson(doc), card: cardJson } });
});

/** POST /cards/:id/badge { email } — put a verified address's badge on this card. */
export const attachBadge = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  const doc = await WorkEmail.findOne({ email: req.body.email, userId: req.user.id });
  if (!doc || doc.expiresAt <= new Date()) {
    throw new ApiError(409, 'Verify this work email first', undefined, 'EMAIL_NOT_VERIFIED');
  }
  res.status(200).json({ success: true, data: await putBadgeOnCard(card, doc) });
});

/** DELETE /cards/:id/badge — "Drop badge": the card shows Self-declared. The address stays verified. */
export const dropBadge = asyncHandler(async (req, res) => {
  const card = await loadMyCard(req.params.id, req.user.id);
  card.badge = null;
  await card.save();
  res.status(200).json({ success: true, data: toCardJson(card) });
});
