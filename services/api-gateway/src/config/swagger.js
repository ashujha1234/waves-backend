import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './env.js';
import { SERVICE_REGISTRY } from './services.js';
import { logger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// glob patterns must use forward slashes, otherwise nothing matches on Windows
const srcDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

const GATEWAY_URL = `http://localhost:${env.port}`;
const SPEC_TIMEOUT_MS = 3000;

/**
 * Every origin this one gateway answers on, as Swagger's server dropdown.
 *
 * The local port is always there. `PUBLIC_URL` adds the tunnel or domain the
 * gateway is reachable on from another machine, so an app developer can "Try it
 * out" against this stack from their own device without editing the spec or
 * re-typing URLs. It is skipped when unset — a dropdown entry pointing nowhere
 * fails every request and explains nothing.
 *
 * Both entries carry the API prefix, since that is where the routes live.
 */
const serverList = (label) => {
  const servers = [{ url: `${GATEWAY_URL}${env.apiPrefix}`, description: `${label} — local` }];

  if (env.publicUrl && env.publicUrl !== GATEWAY_URL) {
    servers.push({ url: `${env.publicUrl}${env.apiPrefix}`, description: `${label} — public URL` });
  }

  return servers;
};

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Waves API Gateway',
      version: '1.0.0',
      description:
        'Edge gateway for the Waves platform. Use the definition selector (top right) to switch ' +
        'between this gateway and each downstream service.',
    },
    servers: serverList('Gateway'),
    tags: [{ name: 'Health', description: 'Gateway and downstream health probes' }],
    components: {
      schemas: {
        GatewayHealth: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'api-gateway' },
            uptime: { type: 'number', example: 42.1 },
            timestamp: { type: 'string', format: 'date-time' },
            environment: { type: 'string', example: 'development' },
            services: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', example: 'auth-service' },
                  status: { type: 'string', enum: ['up', 'degraded', 'down'] },
                  httpStatus: { type: 'integer', example: 200 },
                  latencyMs: { type: 'integer', example: 7 },
                  error: { type: 'string', nullable: true },
                },
              },
            },
          },
        },
        LivenessStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'alive' },
            service: { type: 'string', example: 'api-gateway' },
            uptime: { type: 'number' },
            timestamp: { type: 'string', format: 'date-time' },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['success', 'code', 'message'],
          properties: {
            success: { type: 'boolean', example: false },
            code: {
              type: 'string',
              example: 'UPSTREAM_UNAVAILABLE',
              description:
                'Always present, in every service — switch on this, never on message. The specific reason when there is one; otherwise one from the status: BAD_REQUEST, VALIDATION_FAILED, AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED, ACCESS_TOKEN_INVALID, FORBIDDEN, NOT_FOUND, CONFLICT, DUPLICATE, INVALID_VALUE, INVALID_JSON, RATE_LIMITED, INTERNAL_ERROR, UPSTREAM_UNAVAILABLE, SERVICE_UNAVAILABLE.',
            },
            message: { type: 'string' },
            details: { type: 'object', nullable: true },
          },
        },
      },
    },
  },
  apis: [`${srcDir}/routes/*.js`],
});

/**
 * Pulls a downstream OpenAPI document and rewrites its `servers` block so that
 * "Try it out" goes through the gateway instead of hitting the service directly.
 */
const fetchServiceSpec = async (service, docsPath = service.docsPath) => {
  const response = await fetch(`${service.target}${docsPath}`, {
    signal: AbortSignal.timeout(SPEC_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${service.name} returned ${response.status} for its spec`);
  }

  const spec = await response.json();
  spec.servers = serverList('Via gateway');
  return spec;
};

/**
 * Services that publish a second, admin-only OpenAPI document at /admin-docs.json.
 *
 * Listed rather than probed because a service without one answers the gateway's
 * own HTML 404 page, and a dropdown entry that reliably fails to load is worse
 * than an entry that is not there. auth-service and notification-service have no
 * admin surface, so they are absent on purpose.
 */
const ADMIN_DOC_KEYS = ['user', 'hotspot', 'feed'];

const adminServices = () => SERVICE_REGISTRY.filter((s) => ADMIN_DOC_KEYS.includes(s.key));

export const mountSwagger = (app) => {
  // These must be registered before swaggerUi.serve, otherwise the UI handler
  // swallows the /docs/*.json requests.
  app.get('/docs.json', (req, res) => res.json(swaggerSpec));
  app.get('/docs/gateway.json', (req, res) => res.json(swaggerSpec));

  app.get('/docs/:key.json', async (req, res) => {
    const service = SERVICE_REGISTRY.find((entry) => entry.key === req.params.key);
    if (!service) {
      return res.status(404).json({ success: false, message: 'Unknown service spec' });
    }

    try {
      return res.json(await fetchServiceSpec(service));
    } catch (error) {
      logger.warn(`Could not load ${service.name} spec:`, error.message);
      return res.status(503).json({
        success: false,
        message: `${service.name} docs unavailable — is the service running?`,
      });
    }
  });

  // `null` document, because every definition is loaded from the urls list.
  //
  // `swaggerUrl` must be given explicitly, and not just as a fallback: serveFiles
  // defaults it to `{}`, which is truthy, so the init script would set the URL to
  // "[object Object]", fetch this HTML page and report a YAML parser error.
  //
  // serveFiles rather than the shared `swaggerUi.serve`, because `serve` reads a
  // module-level string that `setup()` overwrites on every call — with the admin
  // page mounted below, both pages otherwise render whichever spec was set up
  // last.
  const platformOptions = {
    explorer: true,
    customSiteTitle: 'Waves Platform Docs',
    swaggerUrl: '/docs/gateway.json',
    swaggerOptions: {
      // Keeps the Authorize token across reloads — the gateway page is the one
      // most likely to be reloaded, since it switches between service specs.
      persistAuthorization: true,
      urls: [
        { url: '/docs/gateway.json', name: 'api-gateway' },
        ...SERVICE_REGISTRY.map((service) => ({
          url: `/docs/${service.key}.json`,
          name: service.name,
        })),
      ],
      'urls.primaryName': 'api-gateway',
    },
  };

  app.use('/docs', swaggerUi.serveFiles(null, platformOptions), swaggerUi.setup(null, platformOptions));

  // The admin page, same shape as above but pointed at each service's
  // /admin-docs.json. Separate mount rather than extra entries in the dropdown
  // above, so the app team's page lists only the API the app calls.
  app.get('/admin-docs/:key.json', async (req, res) => {
    const service = adminServices().find((entry) => entry.key === req.params.key);
    if (!service) {
      return res.status(404).json({ success: false, message: 'Unknown admin spec' });
    }

    try {
      return res.json(await fetchServiceSpec(service, '/admin-docs.json'));
    } catch (error) {
      logger.warn(`Could not load ${service.name} admin spec:`, error.message);
      return res.status(503).json({
        success: false,
        message: `${service.name} admin docs unavailable — is the service running?`,
      });
    }
  });

  const adminOptions = {
    explorer: true,
    customSiteTitle: 'Waves Platform Admin Docs',
    swaggerUrl: `/admin-docs/${ADMIN_DOC_KEYS[0]}.json`,
    swaggerOptions: {
      urls: adminServices().map((service) => ({
        url: `/admin-docs/${service.key}.json`,
        name: service.name,
      })),
      'urls.primaryName': adminServices()[0]?.name,
    },
  };

  app.use('/admin-docs', swaggerUi.serveFiles(null, adminOptions), swaggerUi.setup(null, adminOptions));
};
