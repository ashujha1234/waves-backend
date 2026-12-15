import { env } from '../config/env.js';
import { auditReq, sendAudit } from '../middlewares/adminAudit.js';
import { Card } from '../models/card.model.js';
import { CardReport } from '../models/cardReport.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { AccountModeration, ModerationEvent, hostingSuspendedNow } from '../models/moderation.model.js';
import { Profile } from '../models/profile.model.js';
import { REPORT_CATEGORIES, SupportTicket } from '../models/support.model.js';
import {
  banAuthAccount,
  getAuthAccount,
  getHostSummary,
  getHosts,
  getReportedAuthors,
  liftHostingRestriction,
  setHostingRestriction,
  unbanAuthAccount,
} from '../services/adminUsers.client.js';
import { notify } from '../services/notification.client.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Admin console — Users and User Detail (AD-3).
 *
 *   GET  /admin/users/stats                 KPI cards
 *   GET  /admin/users                       list: tab, q, joined, page, limit
 *   GET  /admin/users/:userId               detail
 *   POST /admin/users/:userId/warn          { reason }            strike +1, user notified
 *   POST /admin/users/:userId/suspend-hosting { days: 7|30|null, reason }
 *   POST /admin/users/:userId/ban           { reason }            sign-in stops
 *   POST /admin/users/:userId/restore       { reason? }           lifts suspension and ban
 *
 * Reads: any console role. Actions: "Warn, suspend, ban users" (owner, safety lead).
 */

const DAY = 86_400_000;
const TABS = ['all', 'hosts', 'verified', 'flagged', 'suspended'];
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nameOf = (p) => p?.displayName || p?.fullName || (p?.username ? `@${p.username}` : null);
const NOT_DELETED = { status: { $ne: 'deleted' } };

const unavailable = (service) =>
  new ApiError(503, `${service} did not answer. Try again in a moment.`, { service }, 'DEPENDENCY_UNAVAILABLE');

/** KYC → the console's ID check: Verified / In review / Rejected / Not started. */
const idCheckOf = (statuses = []) => {
  if (statuses.includes('verified')) return 'verified';
  if (statuses.includes('pending') || statuses.includes('in_review')) return 'in_review';
  if (statuses.includes('rejected')) return 'rejected';
  return 'not_started';
};

const kycStatusesBy = async (userIds) => {
  const rows = await KycDocument.aggregate([
    { $match: { userId: { $in: userIds }, status: { $ne: 'draft' } } },
    { $group: { _id: '$userId', statuses: { $addToSet: '$status' } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.statuses]));
};

const LIVE_CARD = { isActive: true, status: { $ne: 'draft' }, 'moderation.removedAt': { $exists: false } };

/**
 * Profile reports: a support ticket filed from someone's profile (kind report +
 * reportedUserId). Open while support is still on it; once resolved or closed it
 * counts as reviewed, since the ticket does not record what action followed.
 */
const PROFILE_REPORT = { kind: 'report', reportedUserId: { $ne: null } };
const OPEN_TICKET = ['open', 'in_progress', 'waiting_on_user'];
const reportCategoryLabel = new Map(REPORT_CATEGORIES.map((c) => [c.key, c.label]));
const excerpt = (text, n = 80) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

/** Everything the list needs from other services and other collections, once. */
const loadSignals = async ({ needHosts = true } = {}) => {
  const now = new Date();
  const [hostsRes, feedRes, cardReports, profileReports, moderation] = await Promise.all([
    needHosts ? getHosts() : Promise.resolve({ ok: true, data: null }),
    getReportedAuthors(),
    CardReport.aggregate([{ $match: { status: 'open' } }, { $group: { _id: '$ownerId', open: { $sum: 1 } } }]),
    SupportTicket.aggregate([
      { $match: { ...PROFILE_REPORT, status: { $in: OPEN_TICKET } } },
      { $group: { _id: '$reportedUserId', open: { $sum: 1 } } },
    ]),
    AccountModeration.find({}).lean(),
  ]);
  const hosted = new Map((hostsRes.data?.hosts ?? []).map((h) => [h.userId, h.hosted]));
  const openReports = new Map();
  const add = (userId, n) => openReports.set(userId, (openReports.get(userId) ?? 0) + n);
  for (const r of hostsRes.data?.openReports ?? []) add(r.userId, r.open);
  for (const r of feedRes.ok ? feedRes.data ?? [] : []) add(r.userId, r.open);
  for (const r of cardReports) add(r._id, r.open);
  for (const r of profileReports) add(r._id, r.open);
  const modBy = new Map(moderation.map((m) => [m.userId, m]));
  const suspended = new Set(
    moderation.filter((m) => m.banned || hostingSuspendedNow(m, now)).map((m) => m.userId)
  );
  return {
    hostsOk: hostsRes.ok,
    hosted,
    payoutsActive: new Set(hostsRes.data?.payoutsActive ?? []),
    openReports,
    modBy,
    suspended,
    partial: !hostsRes.ok || !feedRes.ok,
  };
};

const statusOf = (mod, now = new Date()) => {
  if (mod?.banned) return 'banned';
  if (hostingSuspendedNow(mod, now)) return 'suspended';
  return 'active';
};

/** GET /admin/users/stats — the four KPI cards (+ tab counts). */
export const usersStats = asyncHandler(async (req, res) => {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * DAY);
  const [total, joinedThisWeek, verifiedIds, signals, suspendedThisWeek] = await Promise.all([
    Profile.countDocuments(NOT_DELETED),
    Profile.countDocuments({ ...NOT_DELETED, createdAt: { $gte: weekAgo } }),
    KycDocument.distinct('userId', { status: 'verified' }),
    loadSignals(),
    ModerationEvent.distinct('userId', { kind: { $in: ['hosting_suspended', 'banned'] }, createdAt: { $gte: weekAgo } }),
  ]);
  // Counted over existing profiles, so each KPI equals its tab total.
  const inProfiles = (ids) => Profile.countDocuments({ ...NOT_DELETED, userId: { $in: ids } });
  const hostIds = [...signals.hosted.keys()];
  const flaggedIds = [...signals.openReports.keys()].filter((u) => !signals.modBy.get(u)?.banned);
  const [hosts, hostsWithPayouts, flagged, suspended, idVerified] = await Promise.all([
    inProfiles(hostIds),
    inProfiles(hostIds.filter((h) => signals.payoutsActive.has(h))),
    inProfiles(flaggedIds),
    inProfiles([...signals.suspended]),
    inProfiles(verifiedIds),
  ]);
  res.status(200).json({
    success: true,
    data: {
      total,
      joinedThisWeek,
      idVerified,
      idVerifiedPercent: total ? Math.round((idVerified / total) * 100) : 0,
      hosts: signals.hostsOk ? hosts : null,
      hostsWithPayouts: signals.hostsOk ? hostsWithPayouts : null,
      flagged,
      suspended,
      suspendedThisWeek: suspendedThisWeek.length,
      partial: signals.partial,
    },
  });
});

/** GET /admin/users?tab=&q=&joined=7|30|90&page=&limit= */
export const listUsers = asyncHandler(async (req, res) => {
  const tab = String(req.query.tab ?? 'all');
  if (!TABS.includes(tab)) throw new ApiError(400, `tab must be one of ${TABS.join(', ')}`, undefined, 'VALIDATION_FAILED');
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

  const signals = await loadSignals();
  if (tab === 'hosts' && !signals.hostsOk) throw unavailable('hotspot-service');

  const filter = { ...NOT_DELETED };
  const q = String(req.query.q ?? '').trim().replace(/^@/, '').slice(0, 80);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ displayName: rx }, { fullName: rx }, { username: rx }];
  }
  const joined = parseInt(req.query.joined, 10);
  if ([7, 30, 90].includes(joined)) filter.createdAt = { $gte: new Date(Date.now() - joined * DAY) };

  if (tab === 'hosts') filter.userId = { $in: [...signals.hosted.keys()] };
  if (tab === 'verified') filter.userId = { $in: await KycDocument.distinct('userId', { status: 'verified' }) };
  if (tab === 'flagged') filter.userId = { $in: [...signals.openReports.keys()].filter((u) => !signals.modBy.get(u)?.banned) };
  if (tab === 'suspended') filter.userId = { $in: [...signals.suspended] };

  const [profiles, total] = await Promise.all([
    Profile.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit)
      .select('userId displayName fullName username avatarKey location.city createdAt').lean(),
    Profile.countDocuments(filter),
  ]);
  const ids = profiles.map((p) => p.userId);
  const [kyc, cards] = await Promise.all([
    kycStatusesBy(ids),
    Card.aggregate([
      { $match: { userId: { $in: ids }, ...LIVE_CARD } },
      {
        $group: {
          _id: '$userId',
          count: { $sum: 1 },
          business: { $max: { $cond: [{ $and: [{ $eq: ['$kind', 'business'] }, { $eq: ['$businessCheck.status', 'approved'] }] }, 1, 0] } },
        },
      },
    ]),
  ]);
  const cardsBy = new Map(cards.map((c) => [c._id, c]));
  const now = new Date();

  res.status(200).json({
    success: true,
    data: profiles.map((p) => {
      const mod = signals.modBy.get(p.userId);
      return {
        userId: p.userId,
        name: nameOf(p),
        username: p.username ?? null,
        avatarUrl: buildPublicUrl(p.avatarKey),
        city: p.location?.city ?? null,
        cards: cardsBy.get(p.userId)?.count ?? 0,
        hotspots: signals.hostsOk ? signals.hosted.get(p.userId) ?? 0 : null,
        idCheck: idCheckOf(kyc.get(p.userId)),
        status: statusOf(mod, now),
        strikes: mod?.strikes ?? 0,
        flagged: (signals.openReports.get(p.userId) ?? 0) > 0,
        openReports: signals.openReports.get(p.userId) ?? 0,
        businessOwner: Boolean(cardsBy.get(p.userId)?.business),
        joinedAt: p.createdAt,
      };
    }),
    meta: { page, limit, total, pages: Math.ceil(total / limit), tab, partial: signals.partial },
  });
});

const maskPhone = (phone) => (phone ? `${phone.slice(0, phone.length - 7)}••• ••${phone.slice(-3)}` : null);

const REPORT_OUTCOME = { open: 'open', reviewed: 'reviewed', actioned: 'actioned', dismissed: 'dismissed' };

/** GET /admin/users/:userId */
export const getUser = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const [profile, accountRes] = await Promise.all([Profile.findOne({ userId }).lean(), getAuthAccount(userId)]);
  if (!profile && accountRes.status === 404) throw new ApiError(404, 'No such user', undefined, 'USER_NOT_FOUND');
  if (!profile && !accountRes.ok) throw unavailable('auth-service');

  const [hostRes, feedRes, kycDocs, cards, cardReports, profileReports, mod, events] = await Promise.all([
    getHostSummary(userId),
    getReportedAuthors(userId),
    KycDocument.find({ userId, status: { $ne: 'draft' } }).sort({ createdAt: -1 }).lean(),
    Card.find({ userId, ...LIVE_CARD }).select('kind title slug businessCheck.status').lean(),
    CardReport.find({ ownerId: userId }).sort({ createdAt: -1 }).limit(50).lean(),
    SupportTicket.find({ ...PROFILE_REPORT, reportedUserId: userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('ref category message status userId createdAt')
      .lean(),
    AccountModeration.findOne({ userId }).lean(),
    ModerationEvent.find({ userId }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const account = accountRes.ok ? accountRes.data : null;
  const host = hostRes.ok ? hostRes.data : null;
  const now = new Date();

  const verifiedDoc = kycDocs.find((d) => d.status === 'verified');
  const idCheck = idCheckOf(kycDocs.map((d) => d.status));
  const feedOpen = feedRes.ok ? feedRes.data?.[0]?.open ?? 0 : null;

  const reports = [
    ...(host?.reports ?? []).map((r) => ({
      id: r.id, source: 'hotspot', about: r.hotspotName, aboutId: r.hotspotId, reason: r.reason,
      outcome: REPORT_OUTCOME[r.status] ?? r.status, reporterUserId: r.reporterUserId, createdAt: r.createdAt,
    })),
    ...cardReports.map((r) => ({
      id: String(r._id), source: 'card', about: r.snapshot?.title ?? r.slug, aboutId: r.slug, reason: r.reason,
      outcome: REPORT_OUTCOME[r.status] ?? r.status, reporterUserId: r.reporterId, createdAt: r.createdAt,
    })),
    // aboutId is the ticket id: the console opens /support/:id for these.
    ...profileReports.map((t) => ({
      id: String(t._id), source: 'profile', about: t.ref ? `Ticket ${t.ref}` : 'Profile report', aboutId: String(t._id),
      reason: reportCategoryLabel.get(t.category) ?? (excerpt(t.message) || null),
      outcome: OPEN_TICKET.includes(t.status) ? 'open' : 'reviewed', reporterUserId: t.userId, createdAt: t.createdAt,
    })),
  ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const openReports = reports.filter((r) => r.outcome === 'open').length + (feedOpen ?? 0);

  const kycHistory = kycDocs
    .filter((d) => (d.status === 'verified' || d.status === 'rejected') && d.reviewedAt)
    .map((d) => ({
      id: `kyc-${d._id}`,
      kind: d.status === 'verified' ? 'verified' : 'verification_rejected',
      title: d.status === 'verified' ? `Verified identity · ${d.documentType}` : `ID check rejected · ${d.documentType}`,
      reason: d.rejectionReason ?? null,
      at: d.reviewedAt,
    }));
  const history = [
    ...events.map((e) => ({ id: String(e._id), kind: e.kind, title: e.title, reason: e.reason ?? null, meta: e.meta ?? null, at: e.createdAt })),
    ...kycHistory,
  ].sort((a, b) => new Date(b.at) - new Date(a.at));

  const isAdmin = account?.role === 'admin';
  const self = String(userId) === String(req.user.id);
  const status = account?.banned ? 'banned' : statusOf(mod, now);
  const suspension = host?.suspension ?? (hostingSuspendedNow(mod, now) ? { since: mod.hostingSince, until: mod.hostingUntil, untilReviewed: !mod.hostingUntil } : null);
  const joinedAt = profile?.createdAt ?? account?.createdAt ?? null;

  res.status(200).json({
    success: true,
    data: {
      userId,
      name: nameOf(profile) ?? account?.email ?? null,
      username: profile?.username ?? null,
      avatarUrl: buildPublicUrl(profile?.avatarKey),
      email: account?.email ?? null,
      phone: maskPhone(account?.phone),
      city: profile?.location?.city ?? null,
      joinedAt,
      lastLoginAt: account?.lastLoginAt ?? null,
      hostSince: host?.hostSince ?? null,
      profileStatus: profile?.status ?? 'active',
      status,
      strikes: mod?.strikes ?? 0,
      idCheck,
      businessOwner: cards.some((c) => c.kind === 'business' && c.businessCheck?.status === 'approved'),
      isAdmin,
      suspension,
      ban: account?.banned ?? (mod?.banned ? { at: mod.bannedAt, reason: mod.banReason } : null),
      stats: {
        hotspotsHosted: host?.hosted ?? null,
        attendeesServed: host?.attendeesServed ?? null,
        rating: host?.rating ?? null,
        reportsAgainst: reports.length + (feedOpen ?? 0),
        openReports,
        refundsIssuedMinor: host?.refundsIssuedMinor ?? null,
        collectedMinor: host?.collectedMinor ?? null,
        cards: cards.length,
        upcomingHotspots: host?.upcomingCount ?? null,
      },
      reports,
      feedOpenReports: feedOpen,
      recentHotspots: host?.recent ?? null,
      trust: {
        idVerified: verifiedDoc
          ? { status: 'verified', documentType: verifiedDoc.documentType, at: verifiedDoc.reviewedAt ?? null }
          : { status: idCheck },
        payout: host?.payout ?? null,
        reportRate: host ? { reportedHotspots: host.reportRate.reportedHotspots, hosted: host.reportRate.hosted } : null,
        accountAgeDays: joinedAt ? Math.floor((now - new Date(joinedAt)) / DAY) : null,
        emailVerified: Boolean(account?.emailVerifiedAt),
        phoneVerified: Boolean(account?.phoneVerified),
      },
      history,
      actions: {
        warn: !isAdmin && !self && status !== 'banned',
        suspendHosting: !isAdmin && !self && status === 'active',
        ban: !isAdmin && !self && status !== 'banned',
        restore: !self && status !== 'active',
      },
      partial: !hostRes.ok || !accountRes.ok || !feedRes.ok,
    },
  });
});

// --- actions ------------------------------------------------------------------

const readReason = (req, { required = true } = {}) => {
  const reason = String(req.body?.reason ?? '').trim();
  if (required && (reason.length < 3 || reason.length > 500)) {
    throw new ApiError(400, 'Give a reason (3–500 characters). The user sees it.', { reason: '3-500 characters' }, 'VALIDATION_FAILED');
  }
  if (reason.length > 500) throw new ApiError(400, 'Reason is too long (500 max).', undefined, 'VALIDATION_FAILED');
  return reason || null;
};

/** The target: exists, not deleted, not yourself, not a console team account. */
const loadTarget = async (req, { allowAdmin = false } = {}) => {
  const { userId } = req.params;
  if (String(userId) === String(req.user.id)) {
    throw new ApiError(409, 'You cannot act on your own account.', undefined, 'CANNOT_ACT_ON_SELF');
  }
  const [profile, accountRes] = await Promise.all([Profile.findOne({ userId }).lean(), getAuthAccount(userId)]);
  if (accountRes.status === 404 || accountRes.data?.deleted || profile?.status === 'deleted') {
    throw new ApiError(404, 'No such user', undefined, 'USER_NOT_FOUND');
  }
  if (!accountRes.ok) throw unavailable('auth-service');
  if (!allowAdmin && accountRes.data.role === 'admin') {
    throw new ApiError(409, 'This is a console team account. Remove it from the team first.', undefined, 'TARGET_IS_ADMIN');
  }
  const mod = await AccountModeration.findOne({ userId }).lean();
  return { userId, profile, account: accountRes.data, mod, label: nameOf(profile) ?? accountRes.data.email };
};

const by = (req) => ({ id: String(req.user.id), adminRole: req.user.adminRole ?? null });

const audit = (req, res, entry, target) => {
  res.locals.audited = true;
  return auditReq(req, {
    category: 'enforcement',
    target: { type: 'user', id: target.userId, label: target.label },
    ...entry,
  });
};

/** POST /admin/users/:userId/warn { reason } — strike +1, the user is told why. */
export const warnUser = asyncHandler(async (req, res) => {
  const reason = readReason(req);
  const t = await loadTarget(req);
  if (t.account.banned) throw new ApiError(409, 'This account is banned. Restore it first.', undefined, 'ACCOUNT_BANNED');

  const row = await AccountModeration.findOneAndUpdate(
    { userId: t.userId },
    { $inc: { strikes: 1 }, $set: { lastWarnedAt: new Date() } },
    { upsert: true, new: true }
  ).lean();
  await ModerationEvent.create({ userId: t.userId, kind: 'warning', title: `Warning sent · strike ${row.strikes}`, reason, by: by(req) });
  notify({
    userId: t.userId,
    type: 'account_warning',
    subject: { preview: `A warning from the chum team: ${reason}`.slice(0, 160) },
    deepLink: '/settings/account',
  });
  await audit(req, res, { action: 'user.warned', summary: `Sent warning · strike ${row.strikes}`, tone: 'warning', reversible: false, reason }, t);
  const rule = await applyStrikeRule(t.userId);
  res.status(200).json({
    success: true,
    message: `Warning sent. ${t.label} now has ${row.strikes} strike${row.strikes === 1 ? '' : 's'}.${rule?.suspended ? ' Hosting paused automatically.' : ''}`,
    data: { strikes: row.strikes, autoSuspended: rule?.suspended ? { until: rule.until, untilReviewed: rule.untilReviewed, strikesInWindow: rule.strikesInWindow } : null },
  });
});

/**
 * POST /admin/users/:userId/suspend-hosting { days: 7 | 30 | null, reason }
 * null = until reviewed. Publishing, duplicating a published hotspot and new
 * hotspots are refused (403 hosting_suspended) until it ends or is lifted.
 * Hotspots already published stay — cancelling them is a hotspot action.
 */
export const suspendHosting = asyncHandler(async (req, res) => {
  const reason = readReason(req);
  const days = req.body?.days ?? null;
  if (days !== null && ![7, 30].includes(days)) {
    throw new ApiError(400, 'days must be 7, 30 or null (until reviewed)', { days: '7 | 30 | null' }, 'VALIDATION_FAILED');
  }
  const t = await loadTarget(req);
  if (t.account.banned) throw new ApiError(409, 'This account is banned. Restore it first.', undefined, 'ACCOUNT_BANNED');

  const until = days ? new Date(Date.now() + days * DAY) : null;
  const r = await setHostingRestriction(t.userId, { until: until?.toISOString() ?? null, reason, by: String(req.user.id) });
  if (!r.ok) throw unavailable('hotspot-service');

  await AccountModeration.updateOne(
    { userId: t.userId },
    { $set: { hostingSuspended: true, hostingSince: new Date(), hostingUntil: until } },
    { upsert: true }
  );
  const label = days ? `${days} days` : 'until reviewed';
  await ModerationEvent.create({ userId: t.userId, kind: 'hosting_suspended', title: `Hosting suspended · ${label}`, reason, by: by(req), meta: { days, until } });
  notify({
    userId: t.userId,
    type: 'account_hosting_suspended',
    // No subject.kind: the account itself (like security alerts).
    subject: {
      preview: (days
        ? `chum paused your hosting until ${until.toISOString().slice(0, 10)}: ${reason}`
        : `chum paused your hosting while your account is reviewed: ${reason}`).slice(0, 160),
    },
    deepLink: '/settings/account',
  });
  await audit(req, res, { action: 'user.hosting_suspended', summary: `Suspended hosting ${label}`, tone: 'warning', reversible: true, reason, meta: { days, until } }, t);
  res.status(200).json({ success: true, message: `Hosting suspended ${label}.`, data: { status: 'suspended', suspension: { until, untilReviewed: !until } } });
});

/** POST /admin/users/:userId/ban { reason } — sign-in stops, sessions end. */
export const banUser = asyncHandler(async (req, res) => {
  const reason = readReason(req);
  const t = await loadTarget(req);
  if (t.account.banned) throw new ApiError(409, 'This account is already banned.', undefined, 'ALREADY_BANNED');

  const r = await banAuthAccount(t.userId, reason);
  if (r.status === 409) throw new ApiError(409, r.message ?? 'Cannot ban this account', undefined, 'TARGET_IS_ADMIN');
  if (!r.ok) throw unavailable('auth-service');

  await AccountModeration.updateOne(
    { userId: t.userId },
    { $set: { banned: true, bannedAt: new Date(), banReason: reason } },
    { upsert: true }
  );
  await ModerationEvent.create({ userId: t.userId, kind: 'banned', title: 'Account banned', reason, by: by(req) });
  await audit(req, res, { action: 'user.banned', summary: 'Banned account', tone: 'danger', reversible: true, reason }, t);
  res.status(200).json({ success: true, message: `${t.label} is banned and signed out.`, data: { status: 'banned' } });
});

/** POST /admin/users/:userId/restore { reason? } — lifts a hosting suspension and a ban. */
export const restoreUser = asyncHandler(async (req, res) => {
  const reason = readReason(req, { required: false });
  const t = await loadTarget(req, { allowAdmin: true });
  const wasBanned = Boolean(t.account.banned || t.mod?.banned);
  const wasSuspended = hostingSuspendedNow(t.mod) || Boolean(t.mod?.hostingSuspended);
  if (!wasBanned && !wasSuspended) throw new ApiError(409, 'This account is not suspended or banned.', undefined, 'NOTHING_TO_RESTORE');

  if (wasBanned) {
    const r = await unbanAuthAccount(t.userId);
    if (!r.ok) throw unavailable('auth-service');
  }
  if (wasSuspended) {
    const r = await liftHostingRestriction(t.userId, String(req.user.id));
    if (!r.ok) throw unavailable('hotspot-service');
  }
  await AccountModeration.updateOne(
    { userId: t.userId },
    { $set: { banned: false, bannedAt: null, banReason: null, hostingSuspended: false, hostingSince: null, hostingUntil: null } }
  );
  const what = [wasBanned && 'ban', wasSuspended && 'hosting suspension'].filter(Boolean).join(' and ');
  await ModerationEvent.create({ userId: t.userId, kind: 'restored', title: `Restored · lifted ${what}`, reason, by: by(req), meta: { wasBanned, wasSuspended } });
  if (wasSuspended) {
    notify({
      userId: t.userId,
      type: 'account_restored',
      subject: { preview: 'chum restored your account. You can host hotspots again.' },
      deepLink: '/settings/account',
    });
  }
  await audit(req, res, { action: 'user.restored', summary: `Restored account (lifted ${what})`, tone: 'success', reversible: true, reason }, t);
  res.status(200).json({ success: true, message: `Lifted ${what}.`, data: { status: 'active' } });
});

/**
 * POST /internal/admin/users/:userId/strike { reason, title, byId, byRole, meta }
 * AD-4: a strike from another service's admin action (hotspot cancelled by
 * an admin decision). The caller writes its own audit entry; the user is told
 * through account_warning.
 */
export const internalAddStrike = asyncHandler(async (req, res) => {
  const data = await addStrike({
    userId: req.params.userId,
    title: req.body?.title,
    reason: req.body?.reason,
    by: { id: req.body?.byId ? String(req.body.byId) : null, adminRole: req.body?.byRole ?? null },
    meta: req.body?.meta ?? null,
    preview: req.body?.notify !== false ? req.body?.preview : null,
  });
  res.status(200).json({ success: true, data });
});

/**
 * One strike on a user, then the AD-5 strike rule. Used by the internal strike
 * API (hotspot decisions) and the Content queue's "Warn author" (AD-8).
 * `preview` = the account_warning notification text; none = no notification.
 */
export const addStrike = async ({ userId, title, reason, by: who, meta = null, preview = null }) => {
  const why = String(reason ?? '').trim().slice(0, 500) || null;
  const label = String(title ?? 'Strike added').trim().slice(0, 160);
  const row = await AccountModeration.findOneAndUpdate(
    { userId },
    { $inc: { strikes: 1 }, $set: { lastWarnedAt: new Date() } },
    { upsert: true, new: true }
  ).lean();
  await ModerationEvent.create({
    userId,
    kind: 'strike',
    title: `${label} · strike ${row.strikes}`,
    reason: why,
    by: who ?? { id: null, adminRole: null },
    meta,
  });
  if (preview) {
    notify({
      userId,
      type: 'account_warning',
      subject: { preview: String(preview).slice(0, 160) },
      deepLink: '/settings/account',
    });
  }
  const rule = await applyStrikeRule(userId);
  return {
    strikes: row.strikes,
    autoSuspended: rule?.suspended ? { until: rule.until, untilReviewed: rule.untilReviewed, strikesInWindow: rule.strikesInWindow } : null,
  };
};

/** GET /internal/admin/users/:userId/strikes — AD-5: "strike n of 3" on a report. */
export const internalGetStrikes = asyncHandler(async (req, res) => {
  const row = await AccountModeration.findOne({ userId: req.params.userId }).lean();
  res.status(200).json({
    success: true,
    data: { strikes: row?.strikes ?? 0, hostingSuspended: hostingSuspendedNow(row), banned: Boolean(row?.banned) },
  });
});

/**
 * AD-5 strike rule (env.strikes). After any strike, if the user's strikes in
 * the window reach autoSuspendAt and hosting is not already paused (and the
 * account is not banned), hosting is paused automatically for suspendDays
 * (0 = until an admin restores). Never throws: the strike itself is saved.
 * Returns { suspended, until, strikesInWindow } or null.
 */
const applyStrikeRule = async (userId) => {
  const { autoSuspendAt, suspendDays, windowDays } = env.strikes;
  if (!autoSuspendAt) return null;
  try {
    const row = await AccountModeration.findOne({ userId }).lean();
    if (row?.banned || hostingSuspendedNow(row)) return null;
    const strikesInWindow = await ModerationEvent.countDocuments({
      userId,
      kind: { $in: ['warning', 'strike'] },
      ...(windowDays ? { createdAt: { $gte: new Date(Date.now() - windowDays * DAY) } } : {}),
    });
    if (strikesInWindow < autoSuspendAt) return { suspended: false, strikesInWindow };

    const until = suspendDays ? new Date(Date.now() + suspendDays * DAY) : null;
    const windowLabel = windowDays ? ` in ${windowDays} days` : '';
    const reason = `${strikesInWindow} strikes${windowLabel}`;
    const r = await setHostingRestriction(userId, { until: until?.toISOString() ?? null, reason, by: 'system' });
    if (!r.ok) {
      console.error(`[strike rule] could not pause hosting for ${userId}: hotspot-service ${r.status}`);
      return { suspended: false, strikesInWindow, error: 'hotspot-service' };
    }
    await AccountModeration.updateOne(
      { userId },
      { $set: { hostingSuspended: true, hostingSince: new Date(), hostingUntil: until } },
      { upsert: true }
    );
    const label = suspendDays ? `${suspendDays} days` : 'until reviewed';
    await ModerationEvent.create({
      userId,
      kind: 'hosting_suspended',
      title: `Hosting suspended automatically · ${label}`,
      reason,
      by: { id: 'system', adminRole: null },
      meta: { auto: true, days: suspendDays || null, until, strikesInWindow },
    });
    notify({
      userId,
      type: 'account_hosting_suspended',
      subject: {
        preview: (until
          ? `chum paused your hosting until ${until.toISOString().slice(0, 10)} after ${reason}.`
          : `chum paused your hosting after ${reason}, while your account is reviewed.`).slice(0, 160),
      },
      deepLink: '/settings/account',
    });
    const profile = await Profile.findOne({ userId }).select('displayName fullName username').lean();
    sendAudit({
      system: true,
      action: 'user.hosting_suspended',
      summary: `Hosting suspended automatically ${label} (${reason})`,
      tone: 'warning',
      category: 'enforcement',
      reversible: true,
      reason,
      target: { type: 'user', id: String(userId), label: nameOf(profile) ?? String(userId) },
      meta: { auto: true, days: suspendDays || null, until, strikesInWindow },
      service: 'user-service',
    });
    return { suspended: true, until, untilReviewed: !until, strikesInWindow };
  } catch (error) {
    console.error(`[strike rule] ${userId}: ${error.message}`);
    return null;
  }
};
