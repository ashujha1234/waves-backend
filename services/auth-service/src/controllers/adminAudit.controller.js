import {
  DEFAULT_FREE_MAIL_DOMAINS,
  DOMAIN,
  FREE_MAIL_APPLIED,
  SETTING_TABS,
  SETTINGS,
  SETTINGS_BY_KEY,
  checkSetting,
} from '../config/settingsCatalog.js';
import { ADMIN_ROLE_LABELS } from '../middlewares/adminAccess.js';
import { AppSetting } from '../models/appSetting.model.js';
import { AUDIT_CATEGORIES, AuditLog } from '../models/auditLog.model.js';
import { auditFromReq, recordAudit } from '../services/audit.service.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * Audit log + console settings (AD-2).
 */

// --- audit log ----------------------------------------------------------------

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const auditFilter = (query) => {
  const filter = {};
  if (query.category) {
    const cats = String(query.category).split(',').map((c) => c.trim()).filter(Boolean);
    const bad = cats.filter((c) => !AUDIT_CATEGORIES.includes(c));
    if (bad.length) throw new ApiError(400, `Unknown category: ${bad.join(', ')}`, { allowed: AUDIT_CATEGORIES }, 'VALIDATION_FAILED');
    filter.category = { $in: cats };
  }
  if (query.actorId) filter['actor.id'] = String(query.actorId);
  if (query.targetId) filter['target.id'] = String(query.targetId);
  if (query.caseId) filter.caseId = String(query.caseId);
  if (query.action) filter.action = String(query.action);
  const range = {};
  for (const [param, op] of [['from', '$gte'], ['to', '$lte']]) {
    if (!query[param]) continue;
    const d = new Date(query[param]);
    if (Number.isNaN(d.getTime())) throw new ApiError(400, `${param} must be a date`, undefined, 'VALIDATION_FAILED');
    range[op] = d;
  }
  if (Object.keys(range).length) filter.createdAt = range;
  const q = String(query.q ?? '').trim().slice(0, 100);
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i');
    filter.$or = [{ summary: rx }, { 'target.label': rx }, { 'target.id': rx }, { caseId: rx }, { 'actor.name': rx }, { 'actor.email': rx }];
  }
  return filter;
};

const entryView = (e) => ({
  id: String(e._id),
  at: e.createdAt,
  actor: {
    type: e.actor?.type,
    id: e.actor?.id ?? null,
    name: e.actor?.type === 'system' ? 'System' : e.actor?.name ?? null,
    adminRole: e.actor?.adminRole ?? null,
    roleLabel: ADMIN_ROLE_LABELS[e.actor?.adminRole] ?? null,
  },
  action: e.action,
  summary: e.summary,
  tone: e.tone,
  category: e.category,
  target: e.target?.id || e.target?.label ? e.target : null,
  caseId: e.caseId ?? null,
  reversible: Boolean(e.reversible),
  amountMinor: e.amountMinor ?? null,
  reason: e.reason ?? null,
  changes: e.changes?.length ? e.changes : undefined,
  service: e.service,
});

/** GET /auth/admin/audit — newest first, paged. */
export const listAudit = asyncHandler(async (req, res) => {
  const filter = auditFilter(req.query);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.status(200).json({
    success: true,
    data: rows.map(entryView),
    meta: { page, limit, total, pages: Math.ceil(total / limit), categories: AUDIT_CATEGORIES, retention: '7 years' },
  });
});

// Spreadsheet apps run a cell starting with = + - @ as a formula.
const csvCell = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const istTime = (d) =>
  new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

const EXPORT_MAX = 10000;

/** GET /auth/admin/audit/export — CSV of the same filter (max 10,000 rows). Logged. */
export const exportAudit = asyncHandler(async (req, res) => {
  const filter = auditFilter(req.query);
  const rows = await AuditLog.find(filter).sort({ createdAt: -1, _id: -1 }).limit(EXPORT_MAX).lean();
  const header = ['When (IST)', 'Moderator', 'Role', 'Action', 'Target', 'Case', 'Reversible', 'Category', 'Reason', 'Entry id'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    const v = entryView(r);
    lines.push(
      [istTime(v.at), v.actor.name, v.actor.roleLabel ?? '', v.summary, v.target?.label || v.target?.id || '', v.caseId ?? '', v.reversible ? 'Yes' : 'No', v.category, v.reason ?? '', v.id]
        .map(csvCell)
        .join(',')
    );
  }
  await auditFromReq(req, {
    action: 'audit.exported',
    summary: `Exported audit log (${rows.length} rows)`,
    tone: 'neutral',
    category: 'export',
    meta: { filters: req.query, rows: rows.length },
  });
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="chum-audit-log-${stamp}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`﻿${lines.join('\r\n')}\r\n`);
});

/**
 * POST /auth/admin/audit/exports { area, rows, filters? } — the console made a
 * CSV of another screen (Users, Payments, …) itself: "exports are logged".
 */
export const logExport = asyncHandler(async (req, res) => {
  const { area, rows, filters } = req.body;
  const entry = await auditFromReq(req, {
    action: 'export.created',
    summary: `Exported ${area} (${rows} rows)`,
    tone: 'neutral',
    category: 'export',
    meta: { area, rows, filters: filters ?? null },
  });
  res.status(201).json({ success: true, data: { id: entry ? String(entry._id) : null } });
});

/** POST /internal/audit — other services write their admin actions here. */
export const internalAudit = asyncHandler(async (req, res) => {
  const b = req.body ?? {};
  if (!b.action || !b.summary) {
    throw new ApiError(400, 'action and summary are required', undefined, 'VALIDATION_FAILED');
  }
  const entry = await recordAudit(b);
  if (!entry) throw new ApiError(500, 'Audit entry not saved', undefined, 'AUDIT_WRITE_FAILED');
  res.status(201).json({ success: true, data: { id: String(entry._id) } });
});

// --- settings ---------------------------------------------------------------

const loadStored = async () => {
  const rows = await AppSetting.find({}).lean();
  return new Map(rows.map((r) => [r.key, r]));
};

const currentValues = (stored) => {
  const values = {};
  for (const s of SETTINGS) values[s.key] = stored.has(s.key) ? stored.get(s.key).value : s.default;
  return values;
};

const freeMailOf = (stored) =>
  stored.has('freeMailDomains') ? stored.get('freeMailDomains').value : DEFAULT_FREE_MAIL_DOMAINS;

const settingsBody = (stored) => {
  const values = currentValues(stored);
  const last = [...stored.values()].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return {
    values,
    tabs: Object.fromEntries(
      SETTING_TABS.map((tab) => [
        tab,
        SETTINGS.filter((s) => s.tab === tab).map((s) => ({
          key: s.key,
          label: s.label,
          type: s.type,
          value: values[s.key],
          default: s.default,
          ...(s.options ? { options: s.options } : {}),
          ...(s.min !== undefined ? { min: s.min, max: s.max } : {}),
          ...(s.unit ? { unit: s.unit } : {}),
          applied: s.applied,
        })),
      ])
    ),
    freeMail: { domains: [...freeMailOf(stored)].sort(), applied: FREE_MAIL_APPLIED },
    updatedAt: last?.updatedAt ?? null,
  };
};

/** GET /auth/admin/settings */
export const getSettings = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: settingsBody(await loadStored()) });
});

const show = (v) => (typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v));

/**
 * PATCH /auth/admin/settings { values: { key: value } } — owner. All or
 * nothing: one bad value and nothing is saved. One audit entry per changed
 * key ("Code expiry · 10 → 15").
 */
export const updateSettings = asyncHandler(async (req, res) => {
  const input = req.body?.values;
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length) {
    throw new ApiError(400, 'Send values: { key: value }', undefined, 'VALIDATION_FAILED');
  }
  const errors = {};
  const clean = {};
  for (const [key, raw] of Object.entries(input)) {
    const def = SETTINGS_BY_KEY[key];
    if (!def) { errors[key] = 'unknown setting'; continue; }
    const r = checkSetting(def, raw);
    if (r.error) errors[key] = `${def.label} ${r.error}`;
    else clean[key] = r.value;
  }
  if (Object.keys(errors).length) throw new ApiError(400, 'Some settings are not valid. Nothing was saved.', errors, 'VALIDATION_FAILED');

  const stored = await loadStored();
  const before = currentValues(stored);
  const changed = Object.keys(clean).filter((k) => before[k] !== clean[k]);
  for (const key of changed) {
    await AppSetting.updateOne({ key }, { $set: { value: clean[key], updatedBy: req.user.id } }, { upsert: true });
    const def = SETTINGS_BY_KEY[key];
    await auditFromReq(req, {
      action: 'settings.changed',
      summary: `${def.label} · ${show(before[key])}${def.unit ? ` ${def.unit}` : ''} → ${show(clean[key])}${def.unit ? ` ${def.unit}` : ''}`,
      tone: 'warning',
      category: 'settings',
      reversible: true,
      target: { type: 'setting', id: key, label: def.label },
      changes: [{ field: key, label: def.label, from: before[key], to: clean[key] }],
    });
  }
  res.status(200).json({
    success: true,
    message: changed.length ? `Saved ${changed.length} change${changed.length === 1 ? '' : 's'}.` : 'Nothing changed.',
    data: { ...settingsBody(await loadStored()), changed },
  });
});

const cleanDomain = (raw) => String(raw ?? '').trim().toLowerCase().replace(/^@/, '').replace(/^www\./, '');

/**
 * POST /auth/admin/settings/free-mail { domain } or { domains: [] } ("Import
 * list") — owner. Already listed ones are skipped, bad ones refused.
 */
export const addFreeMail = asyncHandler(async (req, res) => {
  const list = Array.isArray(req.body?.domains) ? req.body.domains : [req.body?.domain];
  const wanted = [...new Set(list.map(cleanDomain).filter(Boolean))];
  if (!wanted.length) throw new ApiError(400, 'Add a domain, e.g. mailinator.com', undefined, 'VALIDATION_FAILED');
  if (wanted.length > 500) throw new ApiError(400, 'At most 500 domains at a time', undefined, 'VALIDATION_FAILED');
  const bad = wanted.filter((d) => !DOMAIN.test(d));
  if (bad.length) throw new ApiError(400, 'That is not a domain', { domains: bad }, 'INVALID_DOMAIN');

  const stored = await loadStored();
  const current = new Set(freeMailOf(stored));
  const added = wanted.filter((d) => !current.has(d));
  if (!added.length) {
    throw new ApiError(409, wanted.length === 1 ? `${wanted[0]} is already on the list.` : 'All of these are already on the list.', undefined, 'ALREADY_LISTED');
  }
  const next = [...current, ...added].sort();
  await AppSetting.updateOne({ key: 'freeMailDomains' }, { $set: { value: next, updatedBy: req.user.id } }, { upsert: true });
  await auditFromReq(req, {
    action: 'settings.free_mail_added',
    summary: added.length === 1 ? `Added ${added[0]} to the free-mail blocklist` : `Added ${added.length} domains to the free-mail blocklist`,
    tone: 'warning',
    category: 'settings',
    reversible: true,
    target: { type: 'setting', id: 'freeMailDomains', label: 'Free-mail blocklist' },
    meta: { added },
  });
  res.status(201).json({
    success: true,
    message: `Added ${added.length}.`,
    data: { added, skipped: wanted.filter((d) => current.has(d)), freeMail: { domains: next, applied: FREE_MAIL_APPLIED } },
  });
});

/** DELETE /auth/admin/settings/free-mail/:domain — owner. */
export const removeFreeMail = asyncHandler(async (req, res) => {
  const domain = cleanDomain(req.params.domain);
  const stored = await loadStored();
  const current = freeMailOf(stored);
  if (!current.includes(domain)) throw new ApiError(404, `${domain} is not on the list.`, undefined, 'NOT_LISTED');
  const next = current.filter((d) => d !== domain);
  await AppSetting.updateOne({ key: 'freeMailDomains' }, { $set: { value: next, updatedBy: req.user.id } }, { upsert: true });
  await auditFromReq(req, {
    action: 'settings.free_mail_removed',
    summary: `Removed ${domain} from the free-mail blocklist`,
    tone: 'warning',
    category: 'settings',
    reversible: true,
    target: { type: 'setting', id: 'freeMailDomains', label: 'Free-mail blocklist' },
    meta: { removed: domain },
  });
  res.status(200).json({ success: true, message: `Removed ${domain}.`, data: { freeMail: { domains: next, applied: FREE_MAIL_APPLIED } } });
});

/** GET /internal/settings — values for the services that apply them. */
export const internalSettings = asyncHandler(async (req, res) => {
  const stored = await loadStored();
  res.status(200).json({ success: true, data: { ...currentValues(stored), freeMailDomains: freeMailOf(stored) } });
});
