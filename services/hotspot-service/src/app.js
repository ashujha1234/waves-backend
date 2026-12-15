import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';

import { env, isProduction } from './config/env.js';
import { mountSwagger } from './config/swagger.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { notFound } from './middlewares/notFound.js';
import { apiRateLimit } from './middlewares/rateLimit.js';
import routes from './routes/index.js';
import { PUBLIC_ROOT } from './utils/storage.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so Swagger UI assets load
app.use(cors({ origin: env.corsOrigin }));
app.use(compression());
/**
 * The raw bytes are kept alongside the parsed body, because a webhook
 * signature is computed over exactly what was sent — a re-serialised object
 * differs by key order and whitespace, and would never verify.
 */
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(isProduction ? 'combined' : 'dev'));

mountSwagger(app);

// Covers and requirement icons. Mounted under its own prefix rather than
// /uploads so the gateway can route it here without colliding with
// user-service's own /uploads.
app.use(
  '/hotspot-uploads',
  express.static(PUBLIC_ROOT, {
    maxAge: isProduction ? '7d' : 0,
    index: false,
    dotfiles: 'deny',
  })
);

app.get('/', (req, res) => {
  res.json({
    name: 'Chum Hotspot Service',
    version: '1.0.0',
    docs: '/docs',
    health: `${env.apiPrefix}/health`,
  });
});

// Applied to the API only. Swagger, the static uploads and the root banner are
// deliberately outside it — a docs page that 429s while someone reads it, or an
// image grid that stops loading, is a limit doing harm rather than good.
app.use(env.apiPrefix, apiRateLimit, routes);

app.use(notFound);
app.use(errorHandler);

export default app;
