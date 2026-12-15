import { AUDIT_CATEGORIES, AUDIT_TONES, AuditLog } from '../models/auditLog.model.js';
import { User } from '../models/user.model.js';
import { logger } from '../utils/logger.js';

/**
 * Writes one audit entry (AD-2). Used in auth-service directly and behind
 * POST /internal/audit for the other services.
 *
 * `actorId` → the admin's name / email / role are read here and kept as a
 * snapshot. No actorId (or `system: true`) → "System".
 *
 * Never throws: the action it records has already happened, and failing the
 * request now would tell the admin it did not. A failed write is logged loudly.
 */
export const recordAudit = async (entry) => {
  try {
    let actor = { type: 'system', name: 'System' };
    if (entry.actorId && !entry.system) {
      const user = await User.findById(entry.actorId).select('name email adminRole').lean().catch(() => null);
      actor = {
        type: 'admin',
        id: String(entry.actorId),
        name: user?.name || user?.email || entry.actorName || 'Unknown admin',
        email: user?.email ?? null,
        adminRole: user?.adminRole ?? entry.actorRole ?? null,
      };
    }
    return await AuditLog.create({
      actor,
      action: entry.action,
      summary: entry.summary,
      tone: AUDIT_TONES.includes(entry.tone) ? entry.tone : actor.type === 'system' ? 'system' : 'neutral',
      category: AUDIT_CATEGORIES.includes(entry.category) ? entry.category : 'other',
      target: entry.target ?? undefined,
      caseId: entry.caseId ?? undefined,
      reversible: Boolean(entry.reversible),
      amountMinor: Number.isFinite(entry.amountMinor) ? entry.amountMinor : undefined,
      reason: entry.reason ? String(entry.reason).slice(0, 1000) : undefined,
      changes: entry.changes ?? undefined,
      meta: entry.meta ?? undefined,
      service: entry.service ?? 'auth-service',
      request: entry.request ?? undefined,
    });
  } catch (error) {
    logger.error(`AUDIT WRITE FAILED (${entry?.action}): ${error.message}`);
    return null;
  }
};

/** The request bits worth keeping: who called, from where. */
export const requestInfo = (req) => ({
  ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip,
  userAgent: String(req.headers['user-agent'] ?? '').slice(0, 300),
  method: req.method,
  path: req.originalUrl?.split('?')[0],
});

/** Shorthand for a console request in auth-service. */
export const auditFromReq = (req, entry) =>
  recordAudit({ actorId: req.user?.id, ...entry, request: requestInfo(req) });
