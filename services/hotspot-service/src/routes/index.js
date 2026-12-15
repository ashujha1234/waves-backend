import { Router } from 'express';

import adminRoutes from './admin.routes.js';
import catalogRoutes from './catalog.routes.js';
import healthRoutes from './health.routes.js';
import hostToolsRoutes from './hostTools.routes.js';
import hotspotRoutes from './hotspot.routes.js';
import internalRoutes from './internal.routes.js';
import paymentRoutes from './payment.routes.js';
import payoutAccountRoutes from './payoutAccount.routes.js';
import reportRoutes, { reportEvidenceLinkRoutes } from './report.routes.js';
import searchRoutes from './search.routes.js';
import webhookRoutes from './webhook.routes.js';

const router = Router();

router.use('/health', healthRoutes);
router.use('/catalog', catalogRoutes);
router.use('/admin', adminRoutes);

// Provider callbacks. Deliberately before the authenticated hotspot routers:
// the caller is Razorpay, carries no bearer token, and proves itself
// with a signature over the raw body instead.
router.use('/webhooks', webhookRoutes);

// Service-to-service (x-internal-key), never exposed by the gateway.
router.use('/internal', internalRoutes);

// Order matters. Host tools own several collection-level paths — /hotspots/drafts,
// /hotspots/me/requests, /hotspots/by-slug/... — and the /hotspots/:id route in
// hotspotRoutes would swallow all of them if it were registered first.
// Payment routes own /hotspots/:id/payment/*, so they go in front of the
// /hotspots/:id route that would otherwise swallow them.
// Signed screenshot links for the console (no bearer token: the link is signed
// and expires). Before every /hotspots router that requires a token.
router.use('/hotspots/report-evidence', reportEvidenceLinkRoutes);
router.use('/hotspots', payoutAccountRoutes);
router.use('/hotspots', paymentRoutes);
// /hotspots/report-reasons would otherwise be read as GET /hotspots/:id.
router.use('/hotspots', reportRoutes);
router.use('/hotspots', hostToolsRoutes);
router.use('/hotspots', hotspotRoutes);
router.use('/search', searchRoutes);

export default router;
