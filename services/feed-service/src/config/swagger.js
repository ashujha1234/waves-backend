import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// glob patterns must use forward slashes, otherwise nothing matches on Windows
const srcDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

/**
 * Two specs, not one.
 *
 * The app team reads these docs to build screens, and they were reading past a
 * moderation queue to do it — endpoints no client of theirs will ever call.
 * Admin is a different audience holding a different token, so it gets its own
 * page:
 *
 *   /docs        the API the app uses
 *   /admin-docs  the report queue and takedowns
 *
 * The split is by route file: `admin.routes.js` builds the admin spec, the rest
 * build the public one. A new route file therefore lands on the right page by
 * where it lives, rather than by anyone remembering to list it here.
 */
const routeFile = (name) => `${srcDir}/routes/${name}`;

/**
 * Shape fields, shared by every schema that carries media.
 *
 * Spread rather than `$ref`-ed because these sit inline next to `url` and
 * `durationSeconds` — a client reading the docs should see one flat media object,
 * not a nested "dimensions" wrapper it then has to unwrap in code.
 */
const dimensionProps = {
  width: {
    type: 'integer',
    nullable: true,
    description: 'Display width in pixels, rotation already applied.',
  },
  height: { type: 'integer', nullable: true, description: 'Display height in pixels.' },
  aspectRatio: {
    type: 'number',
    nullable: true,
    example: 0.8,
    description:
      'width / height. All three are null together on media uploaded before dimensions were recorded, and on a file ffprobe could not read — treat null as unknown and fall back to a square, not as an error.',
  },
};

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Chum Feed Service',
      version: '1.0.0',
      description: [
        'Posts, media, comments, likes, saves, views and reports for Chum.',
        '',
        'Owns `waves_feed`. Profiles, the connection graph and the interest catalog belong to',
        'user-service and are read over HTTP — this service never opens that database.',
        '',
        '### Stories are connections-only, always',
        '',
        'A story has **no visibility field**. The rule is a constant rather than a setting, so',
        'there is no state in which a story is public and nothing to misconfigure. It also means',
        'the privacy flip has nothing to downgrade for stories — a profile that goes private',
        'cannot have left a public one behind.',
        '',
        'If something should reach strangers, POST /posts is the right tool: permanent,',
        'categorised, and it shows up in interest feeds and search. A thing that vanishes within',
        'the day is a poor advert.',
        '',
        `Stories expire after ${env.story.ttlHours} hours. Expiry is enforced three ways, deliberately:`,
        '',
        '1. Every read filters expiresAt > now, so a lapsed story is invisible immediately.',
        '2. A TTL index removes the row — but Mongo sweeps only about once a minute, hence rule 1.',
        '3. A background sweeper deletes the **files** first. A TTL index knows nothing about disk,',
        '   so without it every story ever posted would leave its media behind forever.',
        '',
        '### The two tabs',
        '',
        '**Posts** is your own posts, your connections\' posts, and public posts by people you are',
        'not connected to in the interest categories you picked at step 5. That third source is why',
        'every card carries a `connectionState` — some of those authors are strangers.',
        '',
        '**Explore** is trending public posts by people you are *not* connected to. Ranked by score',
        'rather than recency, and excluding your own and your connections\' posts, because both',
        'already have a home in the Posts tab.',
        '',
        '### Who can read a post',
        '',
        '| post visibility | author profile | who sees it |',
        '| --- | --- | --- |',
        '| `private` | either | the author only |',
        '| `connections` | either | the author and accepted connections |',
        '| `public` | public | anyone, signed in or not |',
        '| `public` | private | the author and connections only |',
        '',
        'That last row matters. A post published while the profile was public keeps',
        '`visibility: "public"` after the author goes private, so reading that field alone would',
        'keep serving it to strangers. Pairing it with the stored `authorVisibility` is what makes',
        '"my profile is private" true, and it is why Explore filters on both.',
        '',
        'Going private also downgrades existing public posts to `connections`. Going public again',
        'does **not** re-publish them — narrowing access automatically is safe, widening it is not.',
        '',
        '### Visibility a private profile may choose',
        '',
        'A private profile can post `connections` or `private`, never `public`. The request is',
        'refused with 400 rather than silently downgraded, because a client that believes it',
        'published publicly would be lying to its user.',
        '',
        '### Pagination',
        '',
        'Cursor based on (createdAt, id), not page numbers. A feed gains rows while it is being',
        'read, and `skip` would repeat or drop posts as that happens. The same cursor lets the',
        'full-screen viewer keep swiping through the list the Explore grid was showing.',
        '',
        '### Media',
        '',
        `- Images up to ${Math.round(env.post.maxImageBytes / (1024 * 1024))}MB — JPG, PNG, WebP`,
        `- Video up to ${Math.round(env.post.maxVideoBytes / (1024 * 1024))}MB and ${env.post.maxVideoSeconds}s — MP4, MOV, WebM`,
        `- At most ${env.post.maxMedia} files per post`,
        '- Video poster frames are extracted server-side with ffmpeg. Extraction failing yields',
        '  `posterUrl: null` rather than a failed upload — losing the post is worse than losing',
        '  the thumbnail.',
        '- Duration is checked after the bytes land, since it cannot be measured in flight. An',
        '  over-long clip is rejected and its files deleted.',
        '- Every media object carries `width`, `height` and `aspectRatio`, measured with ffprobe',
        '  at upload — images included — with the rotation flag phones write already applied.',
        '  The Explore grid is a mosaic, so a tile has to know its shape before its bytes arrive.',
        '  All three are null together on media uploaded before this was recorded and on a file',
        '  that would not decode: treat null as unknown and fall back to a square.',
      ].join('\n'),
      license: { name: 'ISC' },
    },
    servers: [
      { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
      { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
    ],
    tags: [
      { name: 'Posts', description: 'Create, read, edit and delete posts' },
      { name: 'Stories', description: 'Ephemeral, connections-only media' },
      { name: 'Comments', description: 'Comments, replies and comment likes' },
      { name: 'Engagement', description: 'Likes, saves and views' },
      { name: 'Share', description: 'Share links' },
      { name: 'Moderation', description: 'Reporting' },
      { name: 'Internal', description: 'Service-to-service, not for clients' },
      { name: 'Health', description: 'Service health probes' },
    ],
    components: {
      /**
       * Two schemes rather than one, purely so Swagger UI's Authorize dialog
       * shows two boxes. Both send `Authorization: Bearer <token>` — the split
       * exists so a normal token and an admin token can both sit there at once.
       */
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
          description:
            'An account with role "admin". Used only by /admin/* routes here. Create one with POST /auth/admin, then log in as that account.',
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
         * ignored — most lists here are cursor-paginated, so `page` is refused; `nextCursor` is the way forward.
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
        ProfileCard: {
          type: 'object',
          description: 'Denormalised from user-service — never read from this database.',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', example: 'Rahul Mehta' },
            username: { type: 'string', example: 'rahul_m' },
            avatarUrl: { type: 'string', nullable: true },
            visibility: { type: 'string', enum: ['public', 'private'] },
            identityVerified: {
              type: 'boolean',
              description: 'Drives the ✓ badge next to the name',
            },
          },
        },
        Media: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['image', 'video'] },
            url: { type: 'string' },
            posterUrl: {
              type: 'string',
              nullable: true,
              description: 'Video only. null when ffmpeg could not extract a frame.',
            },
            durationSeconds: { type: 'number', nullable: true },
            ...dimensionProps,
            mimeType: { type: 'string' },
            sizeBytes: { type: 'integer' },
          },
        },
        Story: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            authorId: { type: 'string' },
            media: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['image', 'video'] },
                url: { type: 'string' },
                posterUrl: {
                  type: 'string',
                  nullable: true,
                  description: 'Video only. null when ffmpeg could not extract a frame.',
                },
                durationSeconds: { type: 'number', nullable: true },
                ...dimensionProps,
                mimeType: { type: 'string' },
                sizeBytes: { type: 'integer' },
              },
            },
            caption: {
              type: 'string',
              description:
                'Plain-text copy of the Aa overlay. The client burns the text into the image before upload; the server never draws it.',
            },
            location: {
              type: 'object',
              nullable: true,
              properties: {
                name: { type: 'string', example: 'South Mumbai' },
                lat: { type: 'number', nullable: true },
                lng: { type: 'number', nullable: true },
              },
            },
            isMine: { type: 'boolean' },
            viewedByMe: { type: 'boolean', description: 'Drives the grey vs coloured ring' },
            likedByMe: { type: 'boolean', description: 'Drives the filled heart. Always false on your own story.' },
            viewCount: {
              type: 'integer',
              description: 'Present only on your own stories — nobody else is shown the number',
            },
            likeCount: {
              type: 'integer',
              description: 'Present only on your own stories, like viewCount',
            },
            createdAt: { type: 'string', format: 'date-time' },
            expiresAt: { type: 'string', format: 'date-time' },
          },
        },
        StoryEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Story posted.' },
            data: { $ref: '#/components/schemas/Story' },
          },
        },
        StoryRing: {
          type: 'object',
          description: 'One circle in the row — one person, however many stories they have running.',
          properties: {
            author: { $ref: '#/components/schemas/ProfileCard' },
            storyCount: { type: 'integer', example: 3 },
            hasUnseen: {
              type: 'boolean',
              description:
                'Colours the ring. Without it a client cannot tell a watched circle from an unwatched one.',
            },
            latestAt: { type: 'string', format: 'date-time' },
            stories: { type: 'array', items: { $ref: '#/components/schemas/Story' } },
          },
        },
        StoryFeedResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                mine: {
                  allOf: [{ $ref: '#/components/schemas/StoryRing' }],
                  nullable: true,
                  description:
                    'Your own ring, kept out of rings[] so the client can draw it around the Add circle without hunting for itself in the list. null when you have none running.',
                },
                rings: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/StoryRing' },
                  description: 'Unseen first, then most recent',
                },
                isEmpty: {
                  type: 'boolean',
                  description:
                    'A new account is connected to nobody, so the row should collapse to just the Add circle rather than render an empty strip',
                },
                expiresAfterHours: { type: 'integer', example: 24 },
              },
            },
          },
        },
        Post: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            authorId: { type: 'string' },
            author: { $ref: '#/components/schemas/ProfileCard' },
            body: { type: 'string' },
            visibility: { type: 'string', enum: ['public', 'connections', 'private'] },
            category: {
              type: 'object',
              nullable: true,
              properties: {
                id: { type: 'string' },
                slug: { type: 'string', example: 'music' },
                label: { type: 'string', example: 'Music' },
              },
            },
            location: {
              type: 'object',
              nullable: true,
              properties: {
                name: { type: 'string', example: 'South Mumbai' },
                lat: { type: 'number', nullable: true },
                lng: { type: 'number', nullable: true },
              },
            },
            taggedUsers: { type: 'array', items: { $ref: '#/components/schemas/ProfileCard' } },
            media: { type: 'array', items: { $ref: '#/components/schemas/Media' } },
            counts: {
              type: 'object',
              properties: {
                likes: { type: 'integer', example: 214 },
                comments: { type: 'integer', example: 38 },
                views: { type: 'integer', example: 100000 },
                saves: { type: 'integer' },
              },
            },
            likedByMe: { type: 'boolean' },
            savedByMe: { type: 'boolean' },
            isMine: { type: 'boolean' },
            connectionState: {
              type: 'string',
              nullable: true,
              enum: ['none', 'connected', 'requested', 'awaiting_your_approval', null],
              description:
                'What the Connect button on this card should say. The Posts tab includes strangers whose post matched one of your interest categories, so a card cannot assume its author is a connection. null on unauthenticated share-link reads.',
            },
            shareUrl: {
              type: 'string',
              description: 'Hand this to the native share sheet',
              example: 'http://localhost:3000/p/k7Fq2mXb9dR',
            },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        PostEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { $ref: '#/components/schemas/Post' },
          },
        },
        FeedPage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                posts: { type: 'array', items: { $ref: '#/components/schemas/Post' } },
                nextCursor: {
                  type: 'string',
                  nullable: true,
                  description: 'Pass back as ?cursor=. null means the end.',
                },
                sources: {
                  type: 'object',
                  description: 'What went into this page',
                  properties: {
                    mine: { type: 'boolean' },
                    connections: { type: 'integer', description: 'How many connections contributed' },
                    discoveryCategories: {
                      type: 'integer',
                      description: 'Interest categories used to pull in strangers’ public posts',
                    },
                  },
                },
              },
            },
          },
        },
        ExploreItem: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            author: {
              type: 'object',
              description:
                'Who posted it. Replaces the flat authorId that used to sit here — same value, now at author.id. Only id is guaranteed: the rest is read from user-service, and an outage there leaves them null rather than failing the grid.',
              properties: {
                id: { type: 'string' },
                username: { type: 'string', nullable: true, example: 'ajeet_dev' },
                displayName: { type: 'string', nullable: true, example: 'Ajeet Sharma' },
                avatarUrl: { type: 'string', nullable: true },
                isVerified: {
                  type: 'boolean',
                  description: 'Drives the ✓ badge next to the name',
                },
              },
            },
            connectionState: {
              type: 'string',
              nullable: true,
              enum: ['none', 'requested', 'awaiting_your_approval'],
              description:
                'What the Connect button should say. Never "connected": Explore excludes posts by people the viewer is already connected to, so a follow flag would read false on every tile.',
            },
            type: { type: 'string', enum: ['image', 'video'] },
            thumbnailUrl: {
              type: 'string',
              description: 'The poster frame for video, the image itself otherwise',
            },
            url: { type: 'string' },
            durationSeconds: { type: 'number', nullable: true },
            ...dimensionProps,
            mediaCount: { type: 'integer' },
            stats: {
              type: 'object',
              description:
                'Every counter the tile reports. Replaces the flat views/likes/comments that used to sit beside it — same numbers, one place. There is no shares count: sharing is a link, not an event this service records.',
              properties: {
                likes: { type: 'integer', example: 1240 },
                comments: { type: 'integer', example: 86 },
                views: { type: 'integer', example: 45300 },
              },
            },
            viewerState: {
              type: 'object',
              description:
                'What this viewer has already done to the tile, so the full-screen viewer opens with the right buttons rather than correcting itself after a second call.',
              properties: {
                isLiked: { type: 'boolean' },
                isSaved: { type: 'boolean' },
              },
            },
            trendingScore: {
              type: 'number',
              description: 'Why the grid is ordered this way — see GET /posts/explore',
            },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        ExplorePage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                items: { type: 'array', items: { $ref: '#/components/schemas/ExploreItem' } },
                nextCursor: { type: 'string', nullable: true },
                sort: { type: 'string', enum: ['trending', 'recent'] },
                trendingWindowDays: {
                  type: 'integer',
                  nullable: true,
                  description: 'How far back the ranking looks. null when sort=recent.',
                },
              },
            },
          },
        },
        Comment: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            postId: { type: 'string' },
            parentId: {
              type: 'string',
              nullable: true,
              description: 'null for a top-level comment, the parent id for a reply',
            },
            authorId: { type: 'string' },
            author: { $ref: '#/components/schemas/ProfileCard' },
            body: { type: 'string', example: 'Awesome workout routine' },
            likeCount: { type: 'integer' },
            replyCount: { type: 'integer' },
            likedByMe: { type: 'boolean' },
            isMine: { type: 'boolean' },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        // A top-level comment as the thread list returns it: the comment itself
        // plus the first few replies under it. Replies are plain Comments — one
        // level only, so a reply never carries a `replies` array of its own.
        CommentThread: {
          allOf: [
            { $ref: '#/components/schemas/Comment' },
            {
              type: 'object',
              properties: {
                replies: {
                  type: 'array',
                  description: 'Up to repliesLimit replies, oldest first',
                  items: { $ref: '#/components/schemas/Comment' },
                },
                hasMoreReplies: {
                  type: 'boolean',
                  description:
                    'replyCount is larger than the preview — fetch the rest from /comments/{commentId}/replies',
                },
                repliesCursor: {
                  type: 'string',
                  nullable: true,
                  description:
                    'Where the preview stopped. Send it as ?cursor= to that endpoint so the thread continues instead of re-fetching the rows already shown. null when there is no more.',
                },
              },
            },
          ],
        },
        CommentPage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                comments: { type: 'array', items: { $ref: '#/components/schemas/CommentThread' } },
                nextCursor: {
                  type: 'string',
                  nullable: true,
                  description:
                    'Send it back as ?cursor= for the next page. Present whether this page was fetched by page or by cursor; null on the last page.',
                },
                total: {
                  type: 'integer',
                  description: 'The "Comments (N)" figure — includes replies',
                },
                topLevelTotal: {
                  type: 'integer',
                  description: 'Top-level comments only — what `pages` is computed from',
                },
                page: { type: 'integer' },
                limit: { type: 'integer' },
                pages: { type: 'integer' },
                repliesLimit: {
                  type: 'integer',
                  description: 'Replies embedded per comment, after clamping',
                },
                requestedRepliesLimit: {
                  type: 'integer',
                  description: 'Only present when the asked-for value was clamped',
                },
              },
            },
          },
        },
        MyStoriesResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                storyCount: { type: 'integer', example: 2 },
                stories: {
                  type: 'array',
                  description: 'Oldest first. Each carries viewCount and likeCount, since these are your own.',
                  items: { $ref: '#/components/schemas/Story' },
                },
              },
            },
          },
        },
        UserStoriesResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                author: {
                  allOf: [{ $ref: '#/components/schemas/ProfileCard' }],
                  description:
                    'From user-service. Only { userId } when that lookup failed — the stories still play.',
                },
                storyCount: { type: 'integer', example: 3 },
                stories: {
                  type: 'array',
                  description: 'Oldest first — the order they play in.',
                  items: { $ref: '#/components/schemas/Story' },
                },
              },
            },
          },
        },
        StoryViewResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                viewedByMe: { type: 'boolean', example: true },
                counted: {
                  type: 'boolean',
                  description:
                    'true only on the first watch by this viewer. false on a re-watch, and always false for the author.',
                },
              },
            },
          },
        },
        StoryViewersResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                viewCount: { type: 'integer', example: 12 },
                likeCount: { type: 'integer', example: 4 },
                viewers: {
                  type: 'array',
                  description: 'Most recent first.',
                  items: {
                    allOf: [
                      { $ref: '#/components/schemas/ProfileCard' },
                      {
                        type: 'object',
                        properties: {
                          viewedAt: { type: 'string', format: 'date-time' },
                          liked: {
                            type: 'boolean',
                            description: 'The small heart on a viewer row.',
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        StoryLikeResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                liked: { type: 'boolean' },
                changed: {
                  type: 'boolean',
                  description: 'false when it was already in that state',
                },
              },
            },
          },
        },
        LikeResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                liked: { type: 'boolean' },
                likes: { type: 'integer' },
                changed: {
                  type: 'boolean',
                  description: 'false when it was already in that state — the count did not move',
                },
              },
            },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'feed-service' },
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
              example: 'NOT_FOUND',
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
  // Every route file except the admin one.
  apis: [
    routeFile('post.routes.js'),
    routeFile('story.routes.js'),
    routeFile('comment.routes.js'),
    routeFile('internal.routes.js'),
    routeFile('health.routes.js'),
  ],
});

/**
 * The admin page.
 *
 * Reuses the schemas the public spec already built rather than keeping a second
 * copy — the two describe the same rows, and a duplicated `components` block is
 * a second place for a field to be renamed in only one of them.
 */
export const adminSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Chum Feed Service — Admin',
      version: '1.0.0',
      description:
        'The moderation queue: reported posts and comments, and takedowns. Every route ' +
        'here needs an account with role `admin`; the app never calls any of them.\n\n' +
        'The API the app uses is a separate page: **/docs**.',
    },
    servers: swaggerSpec.servers,
    tags: [{ name: 'Admin', description: 'Moderation queue and takedowns' }],
    components: {
      securitySchemes: { adminAuth: swaggerSpec.components.securitySchemes.adminAuth },
      schemas: swaggerSpec.components.schemas,
    },
  },
  apis: [routeFile('admin.routes.js')],
});

const publicOptions = {
  explorer: true,
  customSiteTitle: 'Chum Feed Service Docs',
  // Keeps the Authorize token across reloads — without it every refresh means
  // pasting a JWT again, which is most of the friction in testing this by hand.
  swaggerOptions: { persistAuthorization: true },
};
const adminOptions = {
  explorer: true,
  customSiteTitle: 'Chum Feed Service Admin Docs',
  swaggerOptions: { persistAuthorization: true },
};

/**
 * `serveFiles(doc, opts)` rather than the shared `swaggerUi.serve`.
 *
 * `serve` hands back a middleware that reads a **module-level** `swaggerInit`
 * string, and `setup()` overwrites that string every time it is called. With two
 * mounts, both pages therefore served whichever spec was set up last — /docs
 * rendered the admin document. `serveFiles` builds the init script per mount,
 * which is the only way two Swagger pages can coexist in one process.
 */
export const mountSwagger = (app) => {
  app.get('/docs.json', (req, res) => res.json(swaggerSpec));
  app.use(
    '/docs',
    swaggerUi.serveFiles(swaggerSpec, publicOptions),
    swaggerUi.setup(swaggerSpec, publicOptions)
  );

  app.get('/admin-docs.json', (req, res) => res.json(adminSpec));
  app.use(
    '/admin-docs',
    swaggerUi.serveFiles(adminSpec, adminOptions),
    swaggerUi.setup(adminSpec, adminOptions)
  );
};
