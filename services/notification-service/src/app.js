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

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so Swagger UI assets load
app.use(cors({ origin: env.corsOrigin }));
app.use(compression());
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true }));
app.use(morgan(isProduction ? 'combined' : 'dev'));

mountSwagger(app);

// No static mount: this service stores no files. Avatars and post images arrive
// as URLs already resolved by whichever service owns them.

app.get('/', (req, res) => {
  res.json({
    name: 'Chum Notification Service',
    version: '1.0.0',
    docs: '/docs',
    health: `${env.apiPrefix}/health`,
  });
});

app.use(env.apiPrefix, routes);

app.use(notFound);
app.use(errorHandler);

export default app;
