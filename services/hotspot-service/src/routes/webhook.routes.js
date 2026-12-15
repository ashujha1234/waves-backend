import { Router } from 'express';

import { handleWebhook } from '../controllers/payment.controller.js';

const router = Router();

/**
 * Provider callbacks.
 *
 * **No `authenticate`.** The caller is Razorpay, not a signed-in user,
 * and there is no bearer token to present. Authenticity comes from the signature
 * over the raw body, which every handler verifies before reading a single field.
 *
 * Not exposed through the gateway either — providers are pointed straight at this
 * service. Routing a signed callback through a proxy that may re-encode the body
 * is a way to spend an afternoon on signature mismatches.
 *
 * Mounted outside the rate limiter on purpose: a provider retrying a burst of
 * deliveries is normal, and 429-ing them buys an escalating redelivery loop.
 */

/**
 * @openapi
 * /webhooks/payments/{provider}:
 *   post:
 *     tags: [Payments]
 *     summary: Provider payment callback
 *     description: >
 *       Called by Razorpay. **The only place a held seat becomes
 *       confirmed** — the app's word that payment succeeded is worth nothing,
 *       because a client can say anything.
 *
 *
 *       The signature is verified over the raw request bytes before any field is
 *       read. Every event id is recorded and claimed atomically, so the duplicate
 *       deliveries Razorpay sends as a matter of routine change nothing the
 *       second time.
 *
 *
 *       Answers 200 to unknown orders and already-handled events on purpose:
 *       anything that is not a 2xx gets retried, and there is nothing to retry.
 *       Only a bad signature is a 400.
 *     parameters:
 *       - in: path
 *         name: provider
 *         required: true
 *         schema: { type: string, enum: [razorpay] }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: The provider's own event envelope. Shape differs per provider.
 *           example:
 *             event: payment.captured
 *             payload:
 *               payment:
 *                 entity:
 *                   id: pay_Nk8ExampleOnly
 *                   order_id: order_Nk7ExampleOnly
 *                   amount: 20000
 *                   currency: INR
 *                   method: upi
 *     responses:
 *       200: { description: Handled, ignored, or already seen }
 *       400:
 *         description: Missing or invalid signature
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/payments/:provider', handleWebhook);

export default router;
