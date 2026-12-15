import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './env.js';
import {
  CATEGORIES,
  CATEGORY_FILTERS,
  CRITICAL_TYPES,
  PREFERENCE_DEFAULTS,
  TYPE_CATEGORY,
  TYPE_PREFERENCE,
} from './notificationCatalog.js';

/**
 * The type → category → toggle table, rendered from the catalog itself so the
 * docs cannot drift from what ingest actually enforces.
 */
const catalogTable = [
  '| type | category | toggle |',
  '| --- | --- | --- |',
  ...Object.entries(TYPE_CATEGORY).map(([type, category]) => {
    const toggle = CRITICAL_TYPES.has(type)
      ? '**critical** — always delivered'
      : TYPE_PREFERENCE[type]
        ? `\`${TYPE_PREFERENCE[type]}\``
        : '— (Pause all only)';
    return `| \`${type}\` | ${category} | ${toggle} |`;
  }),
].join('\n');

const preferenceProperties = Object.fromEntries(
  Object.entries(PREFERENCE_DEFAULTS).map(([key, value]) => [key, { type: 'boolean', example: value }])
);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// glob patterns must use forward slashes, otherwise nothing matches on Windows
const srcDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Chum Notification Service',
      version: '1.0.0',
      description: [
        'In-app notifications, fanned out from every other service.',
        '',
        'Owns `waves_notification`. Writes nothing of its own — every row arrives through',
        '`POST /internal/notifications`, called by user-service, feed-service or hotspot-service.',
        '',
        '### Clients read, services write',
        '',
        'A user must never be able to fabricate a notification for somebody else, so ingest is',
        'guarded by the shared `X-Internal-Key` rather than a bearer token, and the `/internal`',
        'routes are deliberately **not** routed through the public gateway. Everything a client can',
        'reach is read-only or acts on its own rows.',
        '',
        '### Snapshots, not references',
        '',
        '`actor` and `subject` are copied at write time — the name, the avatar URL, a short preview',
        'of the post. This service owns none of that data, and denormalising it buys two things:',
        'rendering a notification list costs **zero** cross-service calls, and a notification stays',
        'readable after the post it points at is deleted. That last part is honest rather than lazy:',
        '"Rahul liked your post" was true when it happened.',
        '',
        '### Grouping',
        '',
        'When an emitter supplies a `groupKey`, a matching **unread** row is incremented instead of a',
        'new one being inserted — so "5 people liked your post" is one row carrying `groupCount` and',
        'up to three names. Only unread rows collapse. Once you have seen a row, the next like is',
        'genuinely new information and earns its own.',
        '',
        '### What it will not do',
        '',
        '- **Notify you about your own action.** Liking your own post does not light up your own',
        '  bell. Enforced here rather than in every caller, because four services would each have to',
        '  remember.',
        '- **Fail the caller.** A like that succeeded must not report failure because its',
        '  notification could not be written. Emitters treat this service as fire-and-forget.',
        '',
        `### Retention`,
        '',
        `Notifications are not an archive. Rows expire after ${env.notification.ttlDays} days via a TTL index, so the`,
        'collection stays proportional to recent activity rather than to all history.',
        '',
        '### Categories and preferences',
        '',
        'Every row carries a derived `category`. The list chips map to `?category=`; the Hotspots',
        'chip (`hotspots`) also includes `payments`, because the design has no Payments chip.',
        '',
        'Settings → Notifications switches are enforced **at creation**: a muted type is never written.',
        '"Pause all" (`paused`) mutes everything except the critical types. A type with no toggle of',
        'its own is muted only by Pause all. Chat types and `card_scanned` are accepted and mapped,',
        'but nothing sends them yet.',
        '',
        catalogTable,
        '',
        '### Push',
        '',
        'The bell is in-app. Phones register their FCM (and iOS VoIP) tokens at `/notifications/devices`;',
        'other services push to them through `POST /internal/push` — chat-service rings calls with it.',
        'Bell rows are not pushed to phones yet.',
      ].join('\n'),
      license: { name: 'ISC' },
    },
    servers: [
      { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
      { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
    ],
    tags: [
      { name: 'Notifications', description: 'Reading and clearing your own notifications' },
      { name: 'Notification preferences', description: 'Settings → Notifications switches' },
      { name: 'Devices', description: 'Phones registered for push (FCM, iOS VoIP)' },
      { name: 'Internal', description: 'Service-to-service ingest, not for clients' },
      { name: 'Health', description: 'Service health probes' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Any signed-in account. Paste the accessToken from POST /auth/login.',
        },
        adminAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'An account with role "admin". Unused here so far.',
        },
      },
      schemas: {
        /**
         * The pagination contract, identical in all four services.
         *
         * An over-ask **clamps** — asking for 500 gives you `maxLimit` — and
         * `requestedLimit` appears only when that happened, so a truncation is visible
         * instead of silent. A malformed value (`limit=abc`, `limit=2.5`,
         * `limit[$gt]=1`) is a 400, because that is a broken request rather than a
         * greedy one. A parameter this list cannot honour is refused rather than
         * ignored — this list is cursor-paginated, so `page` is refused.
         */
        Pagination: {
          type: 'object',
          description:
            'Present on every list response. An over-ask clamps to maxLimit and sets requestedLimit; ' +
            'a malformed limit or page is a 400. page/pages appear only on offset-paginated lists.',
          properties: {
            limit: { type: 'integer', example: 20, description: 'What was actually applied' },
            maxLimit: { type: 'integer', example: 50, description: 'The ceiling. 50 in every service.' },
            requestedLimit: {
              type: 'integer',
              example: 500,
              description: 'Only present when the request asked for something other than what was applied',
            },
            page: { type: 'integer', example: 1, description: 'Offset-paginated lists only' },
            requestedPage: {
              type: 'integer',
              example: -3,
              description: 'Only present when page was clamped, e.g. page=-3 read as page 1',
            },
            total: { type: 'integer', example: 312 },
            pages: { type: 'integer', example: 7 },
          },
        },
        Notification: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: {
              type: 'string',
              example: 'post_liked',
              description: 'The prefix tells you which service produced it',
            },
            category: { $ref: '#/components/schemas/NotificationCategory' },
            actor: {
              type: 'object',
              nullable: true,
              description: 'Who caused it. null for system notifications such as a KYC decision.',
              properties: {
                userId: { type: 'string' },
                displayName: { type: 'string', example: 'Rahul Mehta' },
                username: { type: 'string' },
                avatarUrl: { type: 'string', nullable: true },
              },
            },
            subject: {
              type: 'object',
              nullable: true,
              description: 'What it is about — a snapshot, not a live lookup',
              properties: {
                kind: { type: 'string', enum: ['post', 'comment', 'story', 'hotspot', 'connection'] },
                id: { type: 'string' },
                preview: { type: 'string', example: 'Just wrapped an incredible rooftop…' },
                imageUrl: { type: 'string', nullable: true },
              },
            },
            deepLink: { type: 'string', nullable: true, example: '/posts/66b1f0c2e1a4f2a1b8c9d0e1' },
            isRead: { type: 'boolean' },
            readAt: { type: 'string', format: 'date-time', nullable: true },
            groupCount: {
              type: 'integer',
              example: 1,
              description: 'Above 1 means several events collapsed into this row',
            },
            groupActors: {
              type: 'array',
              items: { type: 'string' },
              example: ['Rahul Mehta', 'Priya Sharma'],
              description: 'Up to three names, for "Rahul, Priya and 3 others"',
            },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        NotificationPage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                notifications: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/Notification' },
                },
                nextCursor: {
                  type: 'string',
                  nullable: true,
                  format: 'date-time',
                  description: 'Pass back as ?cursor=. null means the end.',
                },
              },
            },
          },
          example: {
            success: true,
            data: { notifications: [], nextCursor: null, limit: 20, maxLimit: 50 },
          },
        },
        NotificationCategory: {
          type: 'string',
          enum: CATEGORIES,
          example: 'payments',
          description:
            "The row's category, derived from its type. 'other' only for a type the catalog does not map.",
        },
        NotificationCategoryFilter: {
          type: 'string',
          enum: Object.keys(CATEGORY_FILTERS),
          example: 'hotspots',
          description: 'A ?category= value. hotspots is the chip and includes payments rows.',
        },
        UnreadCount: {
          type: 'object',
          properties: {
            unread: { type: 'integer', example: 7, description: 'Capped at cap' },
            hasMore: { type: 'boolean', description: 'true means show "99+"' },
          },
        },
        UnreadCountResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              allOf: [
                { $ref: '#/components/schemas/UnreadCount' },
                {
                  type: 'object',
                  properties: {
                    cap: { type: 'integer', example: 99 },
                    category: {
                      type: 'string',
                      description: 'Echoed only when ?category= narrowed unread',
                    },
                    byCategory: {
                      type: 'object',
                      description: 'One entry per ?category= value; hotspots includes payments',
                      properties: Object.fromEntries(
                        Object.keys(CATEGORY_FILTERS).map((key) => [
                          key,
                          { $ref: '#/components/schemas/UnreadCount' },
                        ])
                      ),
                    },
                  },
                },
              ],
            },
          },
        },
        NotificationPreferences: {
          type: 'object',
          description: 'Every switch, defaults filled in. paused = Pause all notifications.',
          properties: {
            ...preferenceProperties,
            updatedAt: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              description: 'null until the first change',
            },
          },
        },
        NotificationPreferencesPatch: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          description: 'Any subset of the switches. Unknown keys are a 400.',
          properties: preferenceProperties,
        },
        NotificationPreferencesResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { $ref: '#/components/schemas/NotificationPreferences' },
          },
        },
        IngestResult: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                created: { type: 'boolean' },
                id: { type: 'string', description: 'The new or grouped row' },
                grouped: { type: 'boolean', description: 'Present when folded into an unread row' },
                groupCount: { type: 'integer' },
                reason: {
                  type: 'string',
                  enum: ['self_notification', 'muted_by_preference'],
                  description: 'Present when created is false and nothing was written',
                },
                mutedBy: {
                  type: 'string',
                  enum: ['paused', ...Object.keys(PREFERENCE_DEFAULTS).filter((k) => k !== 'paused')],
                  description: 'Which switch muted it',
                },
              },
            },
          },
        },
        PurgeResult: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                removed: { type: 'integer', example: 12, description: 'Notifications deleted' },
                preferencesRemoved: {
                  type: 'boolean',
                  description: 'false when the user never changed a preference',
                },
                devicesRemoved: { type: 'integer', example: 1, description: 'Push tokens deleted' },
              },
            },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'notification-service' },
            uptime: { type: 'number' },
            timestamp: { type: 'string', format: 'date-time' },
            environment: { type: 'string' },
            database: {
              type: 'object',
              properties: {
                state: { type: 'string', example: 'connected' },
                reachable: { type: 'boolean' },
              },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          required: ['success', 'code', 'message'],
          properties: {
            success: { type: 'boolean', example: false },
            code: {
              type: 'string',
              example: 'VALIDATION_FAILED',
              description:
                'Always present, in every service — switch on this, never on message. The specific reason when there is one (also kept in details.code where the thrower put it there); otherwise one from the status: BAD_REQUEST, VALIDATION_FAILED, AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED, ACCESS_TOKEN_INVALID, FORBIDDEN, NOT_FOUND, CONFLICT, DUPLICATE, INVALID_VALUE, INVALID_JSON, RATE_LIMITED, INTERNAL_ERROR, UPSTREAM_UNAVAILABLE, SERVICE_UNAVAILABLE.',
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

export const mountSwagger = (app) => {
  app.get('/docs.json', (req, res) => res.json(swaggerSpec));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      explorer: true,
      customSiteTitle: 'Chum Notification Service Docs',
      // Keeps the Authorize token across reloads.
      swaggerOptions: { persistAuthorization: true },
    })
  );
};
