import { Router } from 'express';

import adminRoutes from './admin.routes.js';
import blockRoutes from './block.routes.js';
import cardRoutes from './card.routes.js';
import catalogRoutes from './catalog.routes.js';
import fileRoutes from './file.routes.js';
import connectionRoutes from './connection.routes.js';
import healthRoutes from './health.routes.js';
import internalRoutes from './internal.routes.js';
import kycRoutes from './kyc.routes.js';
import onboardingRoutes from './onboarding.routes.js';
import profileExtrasRoutes from './profileExtras.routes.js';
import searchRoutes from './search.routes.js';
import supportRoutes from './support.routes.js';
import userRoutes from './user.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/catalog', catalogRoutes);
router.use('/admin', adminRoutes);

// Service-to-service only (X-Internal-Key). The gateway never routes /internal.
router.use('/internal', internalRoutes);

// Help & support — Email us, Report a problem, help articles.
router.use('/support', supportRoutes);

// Digital ID Studio. Top level rather than under /users/me, because a card has a
// public life of its own — /cards/slug/{slug} is opened by people who are not the
// owner.
router.use('/cards', cardRoutes);

// QR file share: Share a document / photo / link with an expiry (QR module).
router.use('/files', fileRoutes);

// The Search screen — results and the Recent list. /search/trending belongs to
// hotspot-service; the gateway routes that longer path there.
router.use('/search', searchRoutes);

// Order matters: the most specific mount has to be registered first, otherwise
// /users/:userId in userRoutes would swallow /users/me/kyc.
// Blocking first of all: /users/me/blocks and /users/:userId/block.
router.use('/users', blockRoutes);

// Connections sit in front of the profile routes: /users/:userId/connect and
// /users/me/connections would otherwise be swallowed by /users/:userId.
router.use('/users', connectionRoutes);

// The stats bar, share sheet, presence, deactivation, account deletion and the
// single-Save edit. Also in front of userRoutes, for the same reason.
router.use('/users', profileExtrasRoutes);

router.use('/users/me/kyc', kycRoutes);
router.use('/users/me', onboardingRoutes);
router.use('/users', userRoutes);

export default router;
