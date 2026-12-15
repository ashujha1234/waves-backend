import { Router } from 'express';

import { roleCan } from '../middlewares/adminAccess.js';
import { authenticate, requireRole } from '../middlewares/authenticate.js';
import {
  AGENT_STATUSES,
  INBOX_TABS,
  agentContext,
  agentInbox,
  agentSetStatus,
  ensureAgent,
  onlineState,
  openForUser,
  rateSupport,
  reopenSupport,
  setAvailability,
  statusView,
} from '../services/support.js';
import { Conversation } from '../models/conversation.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * Chat with support — mounted at /chat/support (the gateway already sends
 * /chat to chat-service). Messages themselves go through the ordinary
 * /conversations/:id/messages routes: the user and every agent hold a seat.
 *
 * User:  GET  /chat/support            status for Help & support + the header
 *        POST /chat/support/open       get or create my support chat
 *        POST /chat/support/rating     { stars 1–5, comment? } after resolved
 * Agent (role admin):
 *        GET  /chat/support/agent/me               { available }
 *        PUT  /chat/support/agent/availability     { available }
 *        GET  /chat/support/agent/inbox?tab=new|active|waiting|resolved|all
 *        GET  /chat/support/agent/conversations/:id/context
 *        POST /chat/support/agent/conversations/:id/status { status }
 */
const router = Router();
router.use(authenticate);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const conversation = await Conversation.findOne({ kind: 'support', 'support.userId': String(req.user.id) }).lean();
    res.status(200).json({ success: true, data: await statusView(conversation, req.user.id) });
  })
);

router.post(
  '/open',
  asyncHandler(async (req, res) => {
    const conversation = await openForUser(req.user.id);
    res.status(200).json({ success: true, data: await statusView(conversation, req.user.id) });
  })
);

router.post(
  '/reopen',
  asyncHandler(async (req, res) => {
    const conversation = await reopenSupport({ userId: req.user.id });
    res.status(200).json({ success: true, message: 'Ticket reopened.', data: await statusView(conversation, req.user.id) });
  })
);

router.post(
  '/rating',
  asyncHandler(async (req, res) => {
    const stars = Number(req.body?.stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      throw new ApiError(400, 'stars must be 1 to 5', { fields: { stars: 'Pick 1 to 5 stars' } }, 'VALIDATION_FAILED');
    }
    const comment = req.body?.comment ? String(req.body.comment).trim().slice(0, 500) : null;
    const rating = await rateSupport({ userId: req.user.id, stars, comment });
    res.status(200).json({ success: true, message: 'Thanks for the feedback.', data: rating });
  })
);

// --- agents -----------------------------------------------------------------

const agent = Router();
agent.use(requireRole('admin'));
// AD-1: the app session of an admin (support inbox in the app) works as
// before; a console session needs the "Support tickets" permission.
agent.use((req, res, next) =>
  req.user.console && !roleCan(req.user.adminRole, 'support')
    ? next(new ApiError(403, 'Your role cannot do this. Needs: Support tickets.', { permission: 'support' }, 'ADMIN_PERMISSION_DENIED'))
    : next()
);
// AD-14: once the console's Support page is in use, the app's agent inbox is
// switched off with SUPPORT_AGENT_APP=false (only a console session then).
agent.use((req, res, next) =>
  process.env.SUPPORT_AGENT_APP === 'false' && !req.user.console
    ? next(new ApiError(403, 'Support is answered from the chum console now.', undefined, 'CONSOLE_SESSION_REQUIRED'))
    : next()
);

agent.get(
  '/me',
  asyncHandler(async (req, res) => {
    const me = await ensureAgent(req.user.id);
    const state = await onlineState();
    res.status(200).json({ success: true, data: { available: me.available, online: state.online, hours: state.hours, open: state.open } });
  })
);

agent.put(
  '/availability',
  asyncHandler(async (req, res) => {
    if (typeof req.body?.available !== 'boolean') {
      throw new ApiError(400, 'available must be true or false', undefined, 'VALIDATION_FAILED');
    }
    const me = await setAvailability(req.user.id, req.body.available);
    const state = await onlineState();
    res.status(200).json({ success: true, data: { available: me.available, online: state.online, hours: state.hours, open: state.open } });
  })
);

agent.get(
  '/inbox',
  asyncHandler(async (req, res) => {
    const tab = INBOX_TABS.includes(req.query.tab) ? req.query.tab : 'active';
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
    const data = await agentInbox({ agentId: req.user.id, token: req.accessToken, tab, limit, before: req.query.before });
    res.status(200).json({ success: true, data });
  })
);

agent.get(
  '/conversations/:id/context',
  asyncHandler(async (req, res) => {
    const data = await agentContext({ agentId: req.user.id, conversationId: req.params.id, token: req.accessToken });
    res.status(200).json({ success: true, data });
  })
);

agent.post(
  '/conversations/:id/status',
  asyncHandler(async (req, res) => {
    const status = req.body?.status;
    if (!AGENT_STATUSES.includes(status)) {
      throw new ApiError(400, `status must be one of ${AGENT_STATUSES.join(', ')}`, undefined, 'VALIDATION_FAILED');
    }
    const support = await agentSetStatus({ agentId: req.user.id, conversationId: req.params.id, status });
    res.status(200).json({ success: true, data: support });
  })
);

router.use('/agent', agent);

export default router;
