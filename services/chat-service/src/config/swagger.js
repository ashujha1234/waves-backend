import path from 'node:path';
import { fileURLToPath } from 'node:url';

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

import { env } from './env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// glob patterns must use forward slashes, otherwise nothing matches on Windows
const srcDir = path.resolve(__dirname, '..').replace(/\\/g, '/');

export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Chum Chat Service',
      version: '1.0.0',
      description: [
        'Conversations, messages, topics, groups, broadcasts and calls for Chum.',
        '',
        'Owns `waves_chat`. Profiles, connections, blocks and privacy settings belong to',
        'user-service and are read over HTTP — this service never opens that database.',
        '',
        '### Real-time',
        '',
        `One socket.io connection per app session, at path \`${env.socket.path}\` on the gateway`,
        '(`http://localhost:3000`). Send the access token in the handshake:',
        '',
        '```',
        `io('http://localhost:3000', { path: '${env.socket.path}', auth: { token: '<accessToken>' } })`,
        '```',
        '',
        '| Event | Direction | Payload |',
        '| --- | --- | --- |',
        '| `connected` | server → app | `{ userId, socketId, serverTime }` once the handshake is accepted |',
        '| `connect_error` | server → app | `data.code`: AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED, ACCESS_TOKEN_INVALID |',
        '| `error` | server → app | `{ code, message }` for a bad event the app sent |',
        '| `presence.update` | server → app | `{ userId, isOnline, at }` — one of your connections came online or went offline. Never sent while their Show online status is off |',
        '| `conversation.updated` | server → app | `{ conversationId, reason }` — re-fetch GET /conversations/{conversationId} and replace that row |',
        '| `message.new` | server → app | `{ conversationId, message }` — to every member, the sender’s other devices too. `message.isMine`/`status` are not set: compare `senderId` with yourself |',
        '| `receipt.delivered` | server → app | `{ conversationId, userId, upTo, conversationUpTo }` — `userId` received up to `upTo`. Draw ticks from `conversationUpTo`: in a group it moves only when every member has received |',
        '| `receipt.read` | server → app | `{ conversationId, userId, topicId, upTo, conversationUpTo }` — `userId` read up to `upTo`; "seen" from `conversationUpTo` (in a group: read by everyone whose receipts you may see). Never sent when either side has read receipts off, or in an unaccepted request |',
        '| `member.added` / `member.removed` | server → app | `{ conversationId, userIds, by }` / `{ conversationId, userId, by, reason: removed \| left }` — refresh the group header and members |',
        '| `topic.created` | server → app | `{ conversationId, topic }` — add the chip. Per-viewer fields (unreadCount, muted, actions) are not in it: GET …/topics |',
        '| `topic.updated` | server → app | `{ conversationId, topic, reason }` — renamed, description, closed, reopened; muted / unmuted to your own devices only |',
        '| `typing.start` / `typing.stop` | app → server → app | send `{ conversationId, topicId }`; others receive `{ conversationId, topicId, userId }`. Not relayed in requests or across a block |',
        '',
        'Each slice adds its own events. After a reconnect, re-fetch from the last cursor —',
        'events missed while offline are not replayed.',
        '',
        '### Errors',
        '',
        'Every error body carries a top-level `code`. Switch on it, never on `message`.',
        '',
        '### Pagination',
        '',
        'Cursor based: `?limit=&cursor=`, `nextCursor: null` at the end. An over-ask clamps to',
        `${env.chat.maxPageSize} and says so in \`requestedLimit\`; a malformed limit is a 400.`,
      ].join('\n'),
      license: { name: 'ISC' },
    },
    servers: [
      { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
      { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
    ],
    tags: [
      { name: 'Conversations', description: 'The inbox and opening a chat' },
      { name: 'Messages', description: 'The thread: messages, read' },
      { name: 'Topics', description: 'Topics inside a chat: create, rename, close, mute' },
      { name: 'Groups', description: 'Create and run a group: info, members, admins, leave, delete, report' },
      { name: 'Requests', description: 'Message requests: accept, decline, withdraw; reporting a person' },
      { name: 'Message actions', description: 'Slice 6a: reactions, star, pin, forward, delete for me, search, jump to a message' },
      { name: 'Media', description: 'Slice 6b: uploads, polls, shared media (and the send body fields in Messages)' },
      { name: 'Scheduling', description: 'Slice 7: scheduled and repeating messages, broadcast' },
      { name: 'Invites', description: 'Slice 8: group invite links, joining, join requests, invites by name' },
      { name: 'Calls', description: 'Slice 9: voice and video calls (Agora): ring, answer, end, add people, history, rating, Remind me' },
      { name: 'Internal', description: 'Service-to-service, not for clients' },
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
      },
      schemas: {
        Pagination: {
          type: 'object',
          description:
            'Present on every list response. An over-ask clamps to maxLimit and sets requestedLimit; ' +
            'a malformed limit is a 400.',
          properties: {
            limit: { type: 'integer', example: 20, description: 'What was actually applied' },
            maxLimit: { type: 'integer', example: 50 },
            requestedLimit: {
              type: 'integer',
              example: 500,
              description: 'Only present when the request asked for something other than what was applied',
            },
          },
        },
        ProfileCard: {
          type: 'object',
          description: 'Read from user-service as the viewer may see it — never stored here.',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', example: 'Arjun Mehta' },
            username: { type: 'string', nullable: true, example: 'arjun_m' },
            avatarUrl: { type: 'string', nullable: true },
            identityVerified: { type: 'boolean' },
            isOnline: { type: 'boolean', description: 'Only ever true for an accepted connection' },
            hidden: { type: 'boolean', description: 'A blocked or deleted account, shown as a placeholder' },
          },
        },
        Category: {
          type: 'object',
          nullable: true,
          properties: {
            id: { type: 'string' },
            slug: { type: 'string', example: 'sports' },
            label: { type: 'string', example: 'Sports' },
          },
        },
        Conversation: {
          type: 'object',
          description: 'One inbox row, as this viewer sees it.',
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ['direct', 'group', 'hotspot'] },
            title: { type: 'string', nullable: true, description: 'The other person on a 1:1, the group or hotspot name otherwise' },
            avatarUrl: { type: 'string', nullable: true },
            peer: {
              allOf: [{ $ref: '#/components/schemas/ProfileCard' }],
              nullable: true,
              description: '1:1 only. null on groups and hotspots.',
            },
            memberCount: { type: 'integer', example: 2 },
            category: { $ref: '#/components/schemas/Category' },
            lastMessage: {
              type: 'object',
              nullable: true,
              properties: {
                kind: {
                  type: 'string',
                  enum: ['text', 'image', 'video', 'voice', 'doc', 'location', 'poll', 'card', 'story_ref', 'system'],
                  description: 'Unknown kinds: show text as is',
                },
                text: { type: 'string', example: 'See you at 6!' },
                senderId: { type: 'string', nullable: true },
                senderName: { type: 'string', nullable: true, description: 'For "Rohit: …" on group rows' },
                isMine: { type: 'boolean', description: 'For "You: …" and the tick' },
                durationMs: { type: 'integer', nullable: true, description: 'Voice and video' },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
            lastMessageAt: { type: 'string', format: 'date-time', nullable: true },
            unreadCount: { type: 'integer' },
            muted: { type: 'boolean' },
            pinned: { type: 'boolean' },
            archived: { type: 'boolean' },
            requestState: { type: 'string', enum: ['accepted', 'pending_in', 'pending_out'] },
            role: { type: 'string', enum: ['member', 'admin', 'host'] },
            readOnly: { type: 'boolean', description: 'Cancelled hotspot: history only' },
            hotspotId: { type: 'string', nullable: true },
          },
        },
        ConversationEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              allOf: [
                { $ref: '#/components/schemas/Conversation' },
                { type: 'object', properties: { created: { type: 'boolean' } } },
              ],
            },
          },
        },
        InboxCounts: {
          type: 'object',
          description: 'For the active category chip.',
          properties: {
            all: { type: 'integer', example: 12 },
            unread: { type: 'integer', example: 4, description: 'Chats with something unread' },
            unreadMessages: { type: 'integer', example: 8 },
            requests: { type: 'integer', example: 2 },
            sent: { type: 'integer', example: 3, description: 'Message requests I sent that are still waiting (filter=sent)' },
            archived: { type: 'integer', example: 4 },
            archivedMuted: { type: 'integer', example: 2, description: '"4 chats · 2 muted"' },
          },
        },
        InboxPage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                conversations: { type: 'array', items: { $ref: '#/components/schemas/Conversation' } },
                nextCursor: { type: 'string', nullable: true },
                limit: { type: 'integer' },
                maxLimit: { type: 'integer' },
                filter: { type: 'string' },
                category: { type: 'string', nullable: true },
                q: { type: 'string', description: 'Only when searching' },
                counts: { $ref: '#/components/schemas/InboxCounts' },
              },
            },
          },
        },
        Message: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            conversationId: { type: 'string' },
            topicId: { type: 'string' },
            clientMessageId: { type: 'string', nullable: true, description: 'Match it to the bubble you drew before the reply came' },
            kind: { type: 'string', example: 'text' },
            text: { type: 'string', example: 'See you at 6!' },
            senderId: { type: 'string', nullable: true, description: 'null on a system line' },
            isMine: { type: 'boolean' },
            status: {
              type: 'string',
              nullable: true,
              enum: ['sent', 'delivered', 'seen', null],
              description: 'Your own messages only',
            },
            system: {
              type: 'object',
              nullable: true,
              properties: { type: { type: 'string' }, data: { type: 'object' } },
            },
            sender: {
              type: 'object',
              nullable: true,
              description: 'Slice 6a. Null on a system line, and on socket events for other senders than the one who sent',
              properties: { userId: { type: 'string' }, displayName: { type: 'string' }, avatarUrl: { type: 'string' }, hidden: { type: 'boolean' } },
            },
            replyTo: {
              type: 'object',
              nullable: true,
              description: 'Slice 6a. A copy taken when the reply was sent',
              properties: {
                messageId: { type: 'string' },
                senderId: { type: 'string' },
                senderName: { type: 'string' },
                kind: { type: 'string' },
                preview: { type: 'string' },
              },
            },
            forwarded: { type: 'boolean', description: 'Slice 6a: draw the Forwarded label' },
            reactions: {
              type: 'array',
              description: 'Slice 6a: most used first',
              items: { type: 'object', properties: { emoji: { type: 'string' }, count: { type: 'integer' } } },
            },
            myReaction: { type: 'string', nullable: true },
            starred: { type: 'boolean', description: 'By you' },
            pinned: { type: 'boolean', description: 'In its topic, for everyone' },
            attachments: {
              type: 'array',
              description: 'Slice 6b: photos (1–5), or one video / voice / doc. Empty otherwise',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  kind: { type: 'string', enum: ['image', 'video', 'voice', 'doc'] },
                  url: { type: 'string' },
                  thumbnailUrl: { type: 'string', nullable: true },
                  mimeType: { type: 'string' },
                  sizeBytes: { type: 'integer' },
                  name: { type: 'string', nullable: true },
                  width: { type: 'integer', nullable: true },
                  height: { type: 'integer', nullable: true },
                  durationMs: { type: 'integer', nullable: true },
                  waveform: { type: 'array', nullable: true, items: { type: 'number' } },
                  fromCamera: { type: 'boolean' },
                },
              },
            },
            location: { type: 'object', nullable: true, description: 'Slice 6b: { lat, lng, address, city, country, source }' },
            poll: {
              type: 'object',
              nullable: true,
              description: 'Slice 6b: { question, allowMultiple, options: [{ id, text, votes }], voterCount, myVotes }',
            },
            story: {
              type: 'object',
              nullable: true,
              description: 'Slice 6b: { storyId, authorId, action: reply|like, mediaType, thumbnailUrl, expiresAt, expired }',
            },
            links: { type: 'array', description: 'Slice 6b: [{ url, domain, title }]', items: { type: 'object' } },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        MessageEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              allOf: [
                { $ref: '#/components/schemas/Message' },
                { type: 'object', properties: { created: { type: 'boolean' } } },
              ],
            },
          },
        },
        MessagePage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                topic: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string', example: 'General' },
                    isGeneral: { type: 'boolean' },
                    closed: { type: 'boolean' },
                  },
                },
                messages: { type: 'array', items: { $ref: '#/components/schemas/Message' }, description: 'Newest first' },
                nextCursor: { type: 'string', nullable: true },
                receipts: {
                  type: 'object',
                  properties: {
                    deliveredUpTo: { type: 'string', format: 'date-time', nullable: true },
                    readUpTo: { type: 'string', format: 'date-time', nullable: true },
                  },
                },
                limit: { type: 'integer' },
                maxLimit: { type: 'integer' },
              },
            },
          },
        },
        Topic: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string', example: 'Football Sunday' },
            description: { type: 'string', nullable: true },
            isGeneral: { type: 'boolean' },
            closed: { type: 'boolean', description: 'History readable, sending refused' },
            order: { type: 'integer', description: 'General is 0' },
            createdBy: { type: 'string' },
            notifyMembers: { type: 'boolean' },
            unreadCount: { type: 'integer', description: 'The dot on the chip' },
            muted: { type: 'boolean', description: 'Muted by you' },
            actions: {
              type: 'array',
              items: { type: 'string', enum: ['rename', 'close', 'reopen', 'mute', 'unmute'] },
              description: 'What you may do to this topic — show only these',
            },
          },
        },
        TopicEnvelope: {
          type: 'object',
          properties: { success: { type: 'boolean', example: true }, data: { $ref: '#/components/schemas/Topic' } },
        },
        TopicList: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                topics: { type: 'array', items: { $ref: '#/components/schemas/Topic' } },
                canCreate: { type: 'boolean', description: 'Show "+ Topic"' },
                maxTopics: { type: 'integer', example: 20 },
              },
            },
          },
        },
        GroupMember: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', nullable: true },
            username: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
            isOnline: { type: 'boolean' },
            hidden: { type: 'boolean' },
            role: { type: 'string', enum: ['admin', 'member'] },
            isMe: { type: 'boolean' },
            actions: { type: 'array', items: { type: 'string', enum: ['message', 'viewProfile', 'makeAdmin', 'remove'] } },
          },
        },
        Group: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Same as the conversation id' },
            title: { type: 'string', example: 'Weekend Hikers' },
            description: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
            groupType: { type: 'string', enum: ['open', 'private'] },
            category: { $ref: '#/components/schemas/Category' },
            createdAt: { type: 'string', format: 'date-time' },
            createdBy: { type: 'string' },
            memberCount: { type: 'integer', example: 6, description: 'You included' },
            onlineCount: { type: 'integer', example: 2, description: 'Only members you may see online' },
            adminCount: { type: 'integer' },
            me: { type: 'object', properties: { role: { type: 'string' }, muted: { type: 'boolean' }, joinedAt: { type: 'string', format: 'date-time' } } },
            actions: {
              type: 'array',
              items: { type: 'string', enum: ['editInfo', 'changePhoto', 'addMembers', 'removeMembers', 'makeAdmin', 'deleteGroup', 'leave', 'report', 'mute'] },
              description: 'What you may do — show only these rows',
            },
            membersPreview: { type: 'array', items: { $ref: '#/components/schemas/GroupMember' }, description: 'First 8: admins, then you, then by join date' },
            joinRequests: { type: 'array', items: { type: 'object' }, description: 'Slice 8; always empty now' },
            limits: { type: 'object', properties: { nameMax: { type: 'integer' }, descriptionMax: { type: 'integer' }, maxMembers: { type: 'integer' } } },
          },
        },
        GroupEnvelope: {
          type: 'object',
          properties: { success: { type: 'boolean', example: true }, data: { $ref: '#/components/schemas/Group' } },
        },
        GroupCreated: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                group: { $ref: '#/components/schemas/Group' },
                skipped: {
                  type: 'array',
                  items: { type: 'object', properties: { userId: { type: 'string' }, reason: { type: 'string', enum: ['NOT_CONNECTED', 'BLOCKED', 'ALREADY_MEMBER', 'SELF'] } } },
                },
              },
            },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'chat-service' },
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
              description: 'Always present — switch on this, never on message.',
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

const options = {
  explorer: true,
  customSiteTitle: 'Chum Chat Service Docs',
  swaggerOptions: { persistAuthorization: true },
};

export const mountSwagger = (app) => {
  app.get('/docs.json', (req, res) => res.json(swaggerSpec));
  app.use('/docs', swaggerUi.serveFiles(swaggerSpec, options), swaggerUi.setup(swaggerSpec, options));
};
