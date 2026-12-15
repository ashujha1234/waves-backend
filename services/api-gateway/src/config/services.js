import { env } from './env.js';

/**
 * Single source of truth for downstream routing.
 *
 * `apiPaths` are mounted under the API prefix (/api/v1/...). `rootPaths` are
 * mounted at the origin root, for things that are not API routes — static
 * uploads, for example.
 *
 * A service appears once here no matter how many paths it owns, so the health
 * fan-out probes it once and the docs dropdown lists it once.
 */
export const SERVICE_REGISTRY = [
  {
    name: 'auth-service',
    key: 'auth',
    target: env.services.auth,
    apiPaths: ['/auth'],
    rootPaths: [],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
  {
    name: 'user-service',
    key: 'user',
    target: env.services.user,
    // Profiles, the onboarding wizard, the public catalogs, the admin CMS and the
    // Digital ID Studio are all owned by user-service.
    // /search is the Search screen (results + Recent); /search/trending is
    // hotspot-service's, listed there as the longer match.
    // /support is Help & support: help articles and Email us / Report a problem
    // tickets. /admin/support needs no entry — bare /admin is already ours.
    // /files is the QR file share (Share a document / photo / link).
    apiPaths: ['/users', '/catalog', '/admin', '/cards', '/search', '/support', '/files'],
    // A 25MB upload over a phone network can take longer than PROXY_TIMEOUT_MS.
    slowPaths: { '/files': 120_000 },
    // Avatars, interest tiles, flags and document icons. Only uploads/public is
    // exposed by the service itself; KYC scans are not reachable this way.
    rootPaths: ['/uploads'],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
  {
    name: 'hotspot-service',
    key: 'hotspot',
    target: env.services.hotspot,
    // /catalog and /admin overlap with user-service, which owns the bare prefixes,
    // so every entry here is deliberately more specific. mountProxies sorts by
    // path length, which is what makes the longer match win regardless of
    // registry order.
    //
    // Anything added under those two prefixes has to be listed here as well, or
    // it falls through to user-service and 404s there — which is a confusing
    // failure, because the route does exist and the service is up.
    //
    // `/webhooks` (Razorpay callbacks) goes through the gateway, because on a
    // single Azure App Service the gateway is the only port reachable from
    // outside. That is safe for the signature check over the raw bytes: proxies
    // are mounted before any body parser in app.js, so the request body is
    // streamed to hotspot-service untouched. Do not move a body parser above
    // mountProxies, or every webhook fails its signature check.
    apiPaths: [
      '/hotspots',
      '/webhooks',
      // Under user-service's /search — longer path, so it wins. See above.
      '/search/trending',
      '/catalog/requirements',
      '/catalog/tags',
      '/admin/requirements',
      '/admin/tags',
      '/admin/payout-accounts',
      '/admin/hotspot-reports',
      '/admin/hotspots', // AD-4
      '/admin/payments', // AD-6
    ],
    // Paths that may legitimately take longer than PROXY_TIMEOUT_MS, with their
    // own timeout. Payout onboarding is four Razorpay calls in a row, the create
    // alone allowed 30s — cutting it at 10s shows the host an error while the
    // service goes on and saves the account anyway. Every other path keeps the
    // default. Longer path than '/hotspots', so it wins the mount.
    slowPaths: {
      '/hotspots/me/payout-accounts': 60_000,
      '/hotspots/me/payout-account': 60_000,
    },
    rootPaths: ['/hotspot-uploads'],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
  {
    name: 'feed-service',
    key: 'feed',
    target: env.services.feed,
    // /admin overlaps with user-service, so those two entries are deliberately
    // more specific. mountProxies sorts by path length, which is what makes the
    // longer match win regardless of registry order.
    // /internal is deliberately absent. Those routes are called by user-service
    // straight to 127.0.0.1:4004, so exposing them through the public gateway
    // would add attack surface for nothing — the shared key would then be the
    // only thing standing between the internet and a bulk visibility rewrite.
    apiPaths: [
      '/posts',
      '/stories',
      '/comments',
      '/admin/reports',
      '/admin/posts',
      '/admin/comments',
    ],
    rootPaths: ['/feed-uploads'],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
  {
    name: 'notification-service',
    key: 'notification',
    target: env.services.notification,
    // /internal is absent on purpose. Notifications are written by other
    // services straight to 127.0.0.1:4005; exposing ingest at the public edge
    // would leave a shared key as the only thing between the internet and a
    // forged notification in somebody else's bell.
    apiPaths: ['/notifications'],
    rootPaths: [],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
  {
    name: 'chat-service',
    key: 'chat',
    target: env.services.chat,
    // Every prefix the chat slices will use, registered up front so a new slice
    // needs no gateway change. /internal is absent for the same reason as above.
    apiPaths: ['/conversations', '/messages', '/topics', '/groups', '/broadcasts', '/calls', '/chat'],
    // /chat-socket is the socket.io endpoint. Listed in wsPaths as well, so the
    // gateway forwards the WebSocket upgrade and not only the HTTP polling.
    rootPaths: ['/chat-uploads', '/chat-socket'],
    wsPaths: ['/chat-socket'],
    healthPath: '/api/v1/health',
    docsPath: '/docs.json',
  },
];
