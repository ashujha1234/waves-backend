import { Router } from 'express';

import { getHealth, getLiveness, getReadiness } from '../controllers/health.controller.js';

const router = Router();

/**
 * @openapi
 * /health:
 *   get:
 *     tags: [Health]
 *     summary: Aggregated health across all services
 *     description: Probes every registered downstream service and reports latency per service.
 *     responses:
 *       200:
 *         description: Gateway and all downstream services healthy
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/GatewayHealth'
 *       503:
 *         description: At least one downstream service is down or degraded
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/GatewayHealth'
 */
router.get('/', getHealth);

/**
 * @openapi
 * /health/live:
 *   get:
 *     tags: [Health]
 *     summary: Gateway liveness probe
 *     description: Succeeds while the gateway process runs. Does not probe downstream services.
 *     responses:
 *       200:
 *         description: Gateway process alive
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/LivenessStatus'
 */
router.get('/live', getLiveness);

/**
 * @openapi
 * /health/ready:
 *   get:
 *     tags: [Health]
 *     summary: Gateway readiness probe
 *     description: Ready only when every downstream service answers its own health check.
 *     responses:
 *       200:
 *         description: Ready to serve traffic
 *       503:
 *         description: Not ready, a downstream service is unavailable
 */
router.get('/ready', getReadiness);

export default router;
