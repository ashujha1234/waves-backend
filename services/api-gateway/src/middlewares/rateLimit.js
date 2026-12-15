import rateLimit from 'express-rate-limit';

import { env } from '../config/env.js';

export const rateLimiter = rateLimit({
  windowMs: env.rateLimit.windowMs,
  max: env.rateLimit.max,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many requests, slow down',
  },
  // Health probes must never be throttled or orchestrators will kill healthy pods.
  skip: (req) => req.path.startsWith(`${env.apiPrefix}/health`),
});
