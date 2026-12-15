import { Router } from 'express';

import { deleteDevice, listDevices, putDevice } from '../controllers/device.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { validate } from '../middlewares/validate.js';
import { deviceSchema } from '../validators/notification.validator.js';

/**
 * The phones a person gets pushes on. Mounted before /notifications so
 * `DELETE /notifications/:id` never takes "devices" for a notification id.
 */
const router = Router();
router.use(authenticate);

/**
 * @openapi
 * /notifications/devices:
 *   put:
 *     tags: [Devices]
 *     summary: Register this phone for push (after login, and on every new token)
 *     description: >
 *       `provider: fcm` for the Firebase token (Android and iOS). On iOS also
 *       register the PushKit VoIP token with `provider: apns_voip` — that is
 *       what rings the phone for a call with the app closed. A token another
 *       account had moves to you.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, platform]
 *             properties:
 *               token: { type: string }
 *               platform: { type: string, enum: [android, ios] }
 *               provider: { type: string, enum: [fcm, apns_voip], default: fcm }
 *               appVersion: { type: string }
 *     responses:
 *       200: { description: "data: { token, platform, provider, appVersion, lastSeenAt, createdAt }" }
 *   get:
 *     tags: [Devices]
 *     summary: Your registered phones, and whether this server can push (configured.fcm / configured.apnsVoip)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "data: { devices, configured }" }
 * /notifications/devices/{token}:
 *   delete:
 *     tags: [Devices]
 *     summary: Unregister this phone (on logout)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "data: { removed: true }" }
 *       404: { description: DEVICE_NOT_FOUND }
 */
router.put('/', validate(deviceSchema), putDevice);
router.get('/', listDevices);
router.delete('/:token', deleteDevice);

export default router;
