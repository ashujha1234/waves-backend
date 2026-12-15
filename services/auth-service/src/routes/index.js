import { Router } from 'express';

import authRoutes from './auth.routes.js';
import healthRoutes from './health.routes.js';
import internalRoutes from './internal.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
// Service-to-service (X-Internal-Key). The gateway never proxies /internal.
router.use('/internal', internalRoutes);

export default router;
