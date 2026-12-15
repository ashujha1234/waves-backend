import { Router } from 'express';

import deviceRoutes from './device.routes.js';
import healthRoutes from './health.routes.js';
import internalRoutes from './internal.routes.js';
import notificationRoutes from './notification.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/notifications/devices', deviceRoutes);
router.use('/notifications', notificationRoutes);
router.use('/internal', internalRoutes);

export default router;
