import { Router } from 'express';

import { getHealth, getLiveness, getReadiness } from '../controllers/health.controller.js';

const router = Router();

/**
 * @openapi
 * /health:
 *   get:
 *     tags: [Health]
 *     summary: user-service health report
 *     responses:
 *       200:
 *         description: Service healthy
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HealthStatus'
 *       503:
 *         description: Degraded, MongoDB unreachable
 */
router.get('/', getHealth);

/**
 * @openapi
 * /health/live:
 *   get:
 *     tags: [Health]
 *     summary: Liveness probe
 *     responses:
 *       200:
 *         description: Process alive
 */
router.get('/live', getLiveness);

/**
 * @openapi
 * /health/ready:
 *   get:
 *     tags: [Health]
 *     summary: Readiness probe
 *     responses:
 *       200:
 *         description: Ready
 *       503:
 *         description: Not ready, database down
 */
router.get('/ready', getReadiness);

export default router;
