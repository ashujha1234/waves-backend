import { Router } from 'express';

import adminRoutes from './admin.routes.js';
import commentRoutes from './comment.routes.js';
import healthRoutes from './health.routes.js';
import internalRoutes from './internal.routes.js';
import postRoutes from './post.routes.js';
import storyRoutes from './story.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/posts', postRoutes);
router.use('/stories', storyRoutes);
router.use('/comments', commentRoutes);
router.use('/admin', adminRoutes);
router.use('/internal', internalRoutes);

export default router;
