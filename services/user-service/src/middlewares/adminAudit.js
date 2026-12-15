/**
 * Admin audit log writer (AD-2). The SAME file is copied into user, hotspot
 * and feed services. Entries go to auth-service POST /internal/audit, which
 * stores them (actor name / role snapshot, append-only).
 *
 * Two ways to log:
 *   - auditReq(req, entry) from a handler, for rich entries (target label,
 *     amount, case id). Later AD steps use this.
 *   - auditRoutes(service, rules) on an admin router: after a successful
 *     (status < 400) POST/PUT/PATCH/DELETE it logs the matching rule; a route
 *     no rule matches is still logged with a plain "METHOD path" summary, so
 *     no admin change goes unrecorded. A handler may set
 *     res.locals.auditTarget = { type, id, label } (and res.locals.audit =
 *     { caseId, amountMinor, meta }) to enrich it.
 *
 * Never throws and never delays the response: the action already happened.
 * A failed send is logged loudly.
 */
const AUTH_URL = (process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:4001').replace(/\/+$/, '');
const API_PREFIX = process.env.API_PREFIX || '/api/v1';

export const sendAudit = async (entry) => {
  try {
    const res = await fetch(`${AUTH_URL}${API_PREFIX}/internal/audit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-key': process.env.INTERNAL_API_KEY ?? '' },
      body: JSON.stringify(entry),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`[audit] NOT SAVED ${entry.action}: HTTP ${res.status}`);
  } catch (error) {
    console.error(`[audit] NOT SAVED ${entry.action}: ${error.message}`);
  }
};

const requestInfo = (req) => ({
  ip: req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip,
  userAgent: String(req.headers['user-agent'] ?? '').slice(0, 300),
  method: req.method,
  path: req.originalUrl?.split('?')[0],
});

/** One entry for a console request. */
export const auditReq = (req, entry) =>
  sendAudit({ actorId: req.user?.id, actorRole: req.user?.adminRole, ...entry, request: requestInfo(req) });

// '/kyc/:id/approve' → /^\/kyc\/(?<id>[^/]+)\/approve$/
const compile = (path) =>
  new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\?:([a-zA-Z]+)/g, '(?<$1>[^/]+)')}/?$`);

/**
 * rules: [{ method, path, action, summary: string | (req, params) => string,
 *           tone?, category?, reversible?, targetType?, reasonField? }]
 */
export const auditRoutes = (service, rules) => {
  const compiled = rules.map((r) => ({ ...r, re: compile(r.path) }));
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const path = req.path;
    const rule = compiled.find((r) => r.method === req.method && r.re.test(path));
    const params = rule ? path.match(rule.re).groups ?? {} : {};
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      // The handler already wrote a richer entry itself (auditReq).
      if (res.locals.audited) return;
      const extra = res.locals.audit ?? {};
      const targetId = params.id ?? params.slug ?? params.domain ?? undefined;
      const target = res.locals.auditTarget ?? (rule?.targetType || targetId ? { type: rule?.targetType, id: targetId } : undefined);
      const summary = rule
        ? typeof rule.summary === 'function'
          ? rule.summary(req, params)
          : rule.summary
        : `${req.method} ${req.baseUrl}${path}`;
      auditReq(req, {
        action: rule?.action ?? `${service}.admin_change`,
        summary: String(summary).slice(0, 300),
        tone: rule?.tone ?? 'neutral',
        category: rule?.category ?? 'other',
        reversible: Boolean(rule?.reversible),
        target,
        reason: rule?.reasonField ? req.body?.[rule.reasonField] : undefined,
        caseId: extra.caseId,
        amountMinor: extra.amountMinor,
        meta: extra.meta,
        service,
      });
    });
    return next();
  };
};

/** Rules for a catalog list: add, edit, delete, reorder, image. */
export const catalogRules = (prefix, noun) => [
  { method: 'POST', path: prefix, action: `catalog.${noun}_added`, summary: (req) => `Added ${noun} "${req.body?.label ?? req.body?.name ?? ''}"`, category: 'catalog', reversible: true, targetType: noun },
  { method: 'PUT', path: `${prefix}/reorder`, action: `catalog.${noun}_reordered`, summary: `Reordered ${noun} list`, category: 'catalog', reversible: true, targetType: noun },
  { method: 'PATCH', path: `${prefix}/:id`, action: `catalog.${noun}_edited`, summary: (req) => `Edited ${noun}${req.body?.label ? ` "${req.body.label}"` : ''}${req.body?.isActive === false ? ' (hidden)' : req.body?.isActive === true ? ' (shown)' : ''}`, category: 'catalog', reversible: true, targetType: noun },
  { method: 'DELETE', path: `${prefix}/:id`, action: `catalog.${noun}_deleted`, summary: `Deleted ${noun}`, tone: 'danger', category: 'catalog', targetType: noun },
  { method: 'POST', path: `${prefix}/:id/:image`, action: `catalog.${noun}_image`, summary: `Changed ${noun} image`, category: 'catalog', reversible: true, targetType: noun },
];
