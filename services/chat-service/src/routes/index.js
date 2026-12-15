import { Router } from 'express';

import broadcastRoutes from './broadcast.routes.js';
import callRoutes from './call.routes.js';
import chatRoutes from './chat.routes.js';
import conversationRoutes from './conversation.routes.js';
import groupRoutes from './group.routes.js';
import healthRoutes from './health.routes.js';
import internalRoutes from './internal.routes.js';
import messageRoutes from './message.routes.js';
import supportRoutes from './support.routes.js';

/**
 * Each slice mounts its own router here. The gateway already forwards every
 * prefix below (see api-gateway/src/config/services.js), so a new router needs
 * no gateway change as long as it lives under one of them:
 *
 *   /conversations  inbox, 1:1 start, thread, receipts      slices 1–2, 5
 *   /messages       reactions, forward, star, pin, delete   slice 6
 *   /topics         create, rename, close, mute             slice 3
 *   /groups         create, members, admins, invites        slices 4, 8
 *   /broadcasts     broadcast lists                         slice 7
 *   /calls          ring, accept, history, rating           slice 9
 *   /chat           everything else (requests, settings)    slice 5
 */
const router = Router();

router.use('/health', healthRoutes);
router.use('/conversations', conversationRoutes);
router.use('/groups', groupRoutes);
router.use('/messages', messageRoutes);
// Before /chat so /chat/support is not swallowed by the chat router.
router.use('/chat/support', supportRoutes);
router.use('/chat', chatRoutes);
router.use('/broadcasts', broadcastRoutes);
router.use('/calls', callRoutes);
router.use('/internal', internalRoutes);

export default router;
