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

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so Swagger UI assets load
app.use(cors({ origin: env.corsOrigin }));
app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(isProduction ? 'combined' : 'dev'));

mountSwagger(app);

// Only uploads/public is exposed. uploads/private, which holds the KYC scans,
// is deliberately not mounted here — those bytes are reachable only through the
// authenticated, signature-checked admin route.
app.use(
  '/uploads',
  express.static(PUBLIC_ROOT, {
    maxAge: isProduction ? '7d' : 0,
    index: false,
    dotfiles: 'deny',
  })
);

app.get('/', (req, res) => {
  res.json({
    name: 'Waves User Service',
    version: '1.0.0',
    docs: '/docs',
    health: `${env.apiPrefix}/health`,
  });
});

app.use(env.apiPrefix, routes);

app.use(notFound);
app.use(errorHandler);

export default app;
