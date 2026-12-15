import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';

import { env, isProduction } from './config/env.js';
import { mountSwagger } from './config/swagger.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { notFound } from './middlewares/notFound.js';
import routes from './routes/index.js';
import { PUBLIC_ROOT } from './utils/storage.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false })); // CSP off so Swagger UI assets load
app.use(cors({ origin: env.corsOrigin }));
app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(isProduction ? 'combined' : 'dev'));

mountSwagger(app);

/**
 * Post photos, video and poster frames.
 *
 * Mounted under its own prefix rather than /uploads so the gateway can route it
 * here without colliding with user-service's or hotspot-service's static mounts.
 *
 * Serving media as static files means the bytes themselves are not access
 * controlled — anyone holding a URL can fetch it. That is the same trade the
 * other services make for avatars and cover photos, and it is fine here because
 * the URL is only ever handed to a viewer who already passed the visibility
 * check on the JSON. Identity documents are the case where that trade is not
 * acceptable, and those live behind a signed-URL route in user-service instead.
 */
app.use(
  '/feed-uploads',
  express.static(PUBLIC_ROOT, {
    maxAge: isProduction ? '7d' : 0,
    index: false,
    dotfiles: 'deny',
  })
);

app.get('/', (req, res) => {
  res.json({
    name: 'Chum Feed Service',
    version: '1.0.0',
    docs: '/docs',
    health: `${env.apiPrefix}/health`,
  });
});

app.use(env.apiPrefix, routes);

app.use(notFound);
app.use(errorHandler);

export default app;
