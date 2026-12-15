import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';

import { env, isProduction } from './config/env.js';
import { SERVICE_REGISTRY } from './config/services.js';
import { mountSwagger } from './config/swagger.js';
import { appleAppSiteAssociation, assetLinks } from './controllers/appLinks.controller.js';
import {
  sharedCardPage,
  sharedFileDownload,
  sharedFilePage,
  sharedGroupInvitePage,
  sharedInvitePage,
  sharedHotspotPage,
  sharedPostPage,
  sharedProfilePage,
} from './controllers/share.controller.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { notFound } from './middlewares/notFound.js';
import { mountProxies } from './middlewares/proxy.js';
import { rateLimiter } from './middlewares/rateLimit.js';
import routes from './routes/index.js';

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so Swagger UI assets load
app.use(cors({ origin: env.corsOrigin }));
app.use(morgan(isProduction ? 'combined' : 'dev'));
app.use(rateLimiter);

// Proxies come before any body parser: express.json() would drain the request
// stream and leave the proxy with an empty body on POST/PUT/PATCH.
mountProxies(app);

app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

mountSwagger(app);

/**
 * What this gateway is and where everything lives.
 *
 * Served at both `/` and the API prefix itself, because those are the two places
 * somebody actually lands. `/api/v1` is only a mount point — nothing is attached
 * to it, so it answered a bare 404 — and yet it is the string written in every
 * base URL, in the docs, and in the fixtures file. Anyone pasting a base URL into
 * a browser to check the server is up arrives there, and a 404 is the worst
 * possible answer: it says "wrong" when the URL is right and merely incomplete.
 *
 * Registering it with `app.get` and not `app.use` matters. `get` matches that one
 * path exactly, so it cannot shadow `/api/v1/hotspots` on the line below.
 */
const index = (req, res) => {
  res.json({
    name: 'Waves API Gateway',
    version: '1.0.0',
    docs: '/docs',
    health: `${env.apiPrefix}/health`,
    note: `${env.apiPrefix} is a prefix, not an endpoint — append one of the paths below.`,
    routes: SERVICE_REGISTRY.map((service) => ({
      service: service.name,
      paths: [
        ...(service.apiPaths ?? []).map((path) => `${env.apiPrefix}${path}`),
        ...(service.rootPaths ?? []),
      ],
      target: service.target,
    })),
  });
};

app.get('/', index);
app.get(env.apiPrefix, index);

// A copied post link (SHARE_BASE_URL/<code>) opens this page in a browser.
app.get('/p/:code', sharedPostPage);
// Slice 10: the other links the apps share — hotspot, profile, group invite.
app.get('/h/:handle', sharedHotspotPage);
app.get('/u/:username', sharedProfilePage);
app.get('/g/:code', sharedGroupInvitePage);
// Deep linking: the "Invite Friends" link (GET /users/me/invite).
app.get('/invite/:code', sharedInvitePage);
// BE-4: a shared Card Studio card (share url / QR web fallback).
app.get('/c/:slug', sharedCardPage);
// QR file share: a shared document / photo / link, and its download.
app.get('/f/:code', sharedFilePage);
app.get('/f/:code/download', sharedFileDownload);
// App Links / Universal Links: lets the share paths (not /f) open the app directly.
app.get('/.well-known/assetlinks.json', assetLinks);
app.get('/.well-known/apple-app-site-association', appleAppSiteAssociation);

app.use(env.apiPrefix, routes);

app.use(notFound);
app.use(errorHandler);

export default app;
