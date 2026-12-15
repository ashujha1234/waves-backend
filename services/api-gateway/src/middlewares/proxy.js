import { createProxyMiddleware } from 'http-proxy-middleware';

import { env } from '../config/env.js';
import { SERVICE_REGISTRY } from '../config/services.js';
import { logger } from '../utils/logger.js';

/**
 * Mounts one proxy per public path in the registry.
 *
 * IMPORTANT: this must be registered BEFORE any body parser. Once express.json()
 * consumes the request stream the proxy has nothing left to forward and POST/PUT
 * requests hang until they time out.
 */
export const mountProxies = (app) => {
  const mounts = SERVICE_REGISTRY.flatMap((service) => [
    // A path listed in slowPaths too is mounted once, with its own timeout.
    ...(service.apiPaths ?? [])
      .filter((path) => !Object.hasOwn(service.slowPaths ?? {}, path))
      .map((path) => ({ service, mountPath: `${env.apiPrefix}${path}` })),
    ...(service.rootPaths ?? []).map((path) => ({ service, mountPath: path })),
    ...Object.entries(service.slowPaths ?? {}).map(([path, timeoutMs]) => ({
      service,
      mountPath: `${env.apiPrefix}${path}`,
      timeoutMs,
    })),
  ]);

  /**
   * Longest path first. Express matches mounts in registration order, so
   * /api/v1/catalog (user-service) would otherwise swallow
   * /api/v1/catalog/requirements (hotspot-service). Sorting by specificity makes
   * registry order irrelevant and stops a future entry silently shadowing an
   * existing one.
   */
  mounts.sort((a, b) => b.mountPath.length - a.mountPath.length);

  for (const { service, mountPath, timeoutMs = env.proxyTimeoutMs } of mounts) {
    app.use(
      mountPath,
      createProxyMiddleware({
        target: service.target,
        changeOrigin: true,
        proxyTimeout: timeoutMs,
        timeout: timeoutMs,
        // app.use strips the mount path before the proxy sees the request, so
        // it has to be put back or the service receives a truncated URL.
        pathRewrite: (path) => `${mountPath}${path}`,
        on: {
          proxyReq: (proxyReq, req) => {
            proxyReq.setHeader('x-forwarded-by', 'waves-api-gateway');
            if (req.id) proxyReq.setHeader('x-request-id', req.id);
            /**
             * changeOrigin rewrites Host to the service's own address, so a
             * service that needs to print a URL back to the client — the
             * nextUrl/prevUrl on every paginated list — has no way to know what
             * the phone actually dialled. These two carry it.
             */
            if (req.headers.host) proxyReq.setHeader('x-forwarded-host', req.headers.host);
            proxyReq.setHeader('x-forwarded-proto', req.protocol);
          },
          error: (error, req, res) => {
            logger.error(`${service.name} unreachable:`, error.message);
            if (res.headersSent) return;
            res.status(502).json({
              success: false,
              code: 'UPSTREAM_UNAVAILABLE',
              message: `Upstream ${service.name} is unavailable`,
            });
          },
        },
      })
    );

    logger.info(`Proxy ${mountPath} -> ${service.target}`);
  }
};

/**
 * Forwards WebSocket upgrades for every `wsPaths` entry in the registry.
 *
 * The mounts above only ever see ordinary HTTP — an upgrade request never goes
 * through express, it arrives as the server's `upgrade` event. socket.io starts
 * on HTTP long-polling (which the mounts above carry) and then upgrades, so
 * without this the chat socket still works, just stuck on polling.
 *
 * A separate proxy with no pathRewrite: an upgrade request keeps its full URL
 * (/chat-socket/?EIO=4…), so putting the mount path back would double it.
 */
export const mountSocketUpgrades = (server) => {
  const routes = SERVICE_REGISTRY.flatMap((service) =>
    (service.wsPaths ?? []).map((path) => ({
      path,
      service,
      proxy: createProxyMiddleware({
        target: service.target,
        changeOrigin: true,
        ws: true,
        on: {
          error: (error) => logger.error(`${service.name} socket unreachable:`, error.message),
        },
      }),
    }))
  );

  server.on('upgrade', (req, socket, head) => {
    const route = routes.find(({ path }) => req.url === path || req.url.startsWith(`${path}/`) || req.url.startsWith(`${path}?`));
    if (!route) return socket.destroy();
    return route.proxy.upgrade(req, socket, head);
  });

  for (const { path, service } of routes) logger.info(`WebSocket ${path} -> ${service.target}`);
};
