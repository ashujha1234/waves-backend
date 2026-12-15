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
 * catalog CMS and a KYC review queue to do it — endpoints no client of theirs
 * will ever call. Admin is a different audience holding a different token, so it
 * gets its own page:
 *
 *   /docs        the API the app uses
 *   /admin-docs  the catalog CMS and the KYC queue
 *
 * The split is by route file: `admin.routes.js` builds the admin spec, the rest
 * build the public one. A new route file therefore lands on the right page by
 * where it lives, rather than by anyone remembering to list it here.
 *
 * `GET /users` is the exception that keeps `adminAuth` on the public page — it
 * needs an admin token but is not under /admin, so it documents itself alongside
 * the rest of the Users tag.
 */
const routeFile = (name) => `${srcDir}/routes/${name}`;

/**
 * Settings, blocking, account deletion and support — the own-profile batch of
 * 1 Oct 2026. Kept as one block so the shapes that reference each other sit
 * together; spread into `components.schemas` below, and shared with the admin
 * spec like every other schema here.
 */
const ok = { type: 'boolean', example: true };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const envelope = (data) => ({ type: 'object', properties: { success: ok, data } });

const ownProfileSchemas = {
  // --- username ----------------------------------------------------------
  UsernameMeta: {
    type: 'object',
    description:
      'Settings → Username. The first pick during onboarding does not start the 30-day clock; ' +
      'any later change does.',
    properties: {
      setAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        description: '"Set 12 Mar 2026". Falls back to the profile createdAt for handles set before this was tracked.',
      },
      changedAt: { type: 'string', format: 'date-time', nullable: true, description: 'Last change that started a cooldown' },
      nextChangeAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        description: 'When the next change is allowed; null when it is allowed now',
      },
      canChange: { type: 'boolean' },
      cooldownDays: { type: 'integer', example: 30 },
      minLength: { type: 'integer', example: 3 },
      maxLength: { type: 'integer', example: 20 },
    },
  },
  UsernameConflictError: {
    type: 'object',
    description:
      '409 on any username write. `code` is USERNAME_TAKEN or USERNAME_CHANGE_COOLDOWN; the cooldown ' +
      'variant carries `details.nextChangeAt`.',
    properties: {
      success: { type: 'boolean', example: false },
      message: { type: 'string', example: 'You can change your username once every 30 days' },
      code: { type: 'string', enum: ['USERNAME_TAKEN', 'USERNAME_CHANGE_COOLDOWN'] },
      details: {
        type: 'object',
        properties: {
          code: { type: 'string', enum: ['USERNAME_TAKEN', 'USERNAME_CHANGE_COOLDOWN'] },
          username: { type: 'string', example: 'Already taken' },
          changedAt: { type: 'string', format: 'date-time' },
          nextChangeAt: { type: 'string', format: 'date-time' },
          cooldownDays: { type: 'integer', example: 30 },
        },
      },
    },
  },
  EditProfileRequest: {
    type: 'object',
    description: 'PATCH /users/me/profile — every field optional; nested sections merge, arrays replace.',
    properties: {
      fullName: { type: 'string', minLength: 2, maxLength: 120, example: 'Aayushi Sharma' },
      username: {
        type: 'string',
        minLength: 3,
        maxLength: 20,
        example: 'aayushi.sharma',
        description:
          'New values 3–20 characters; an unchanged grandfathered longer handle is accepted. ' +
          'Once every 30 days after onboarding.',
      },
      dateOfBirth: { type: 'string', format: 'date', nullable: true },
      gender: { type: 'string', enum: ['male', 'female', 'other'], nullable: true },
      location: {
        type: 'object',
        properties: {
          address: { type: 'string', nullable: true },
          city: { type: 'string', nullable: true },
          country: { type: 'string', nullable: true, example: 'IN' },
          lat: { type: 'number', nullable: true },
          lng: { type: 'number', nullable: true },
          source: { type: 'string', enum: ['auto', 'manual'] },
        },
      },
      bio: { type: 'string', maxLength: 140 },
      professional: {
        type: 'object',
        properties: {
          jobTitle: { type: 'string', nullable: true },
          company: { type: 'string', nullable: true },
          industries: { type: 'array', items: { type: 'string' } },
          experienceBand: { type: 'string', enum: ['0-2', '3-5', '6-10', '10+'], nullable: true },
          skills: { type: 'array', items: { type: 'string' } },
          portfolioUrl: { type: 'string', nullable: true },
        },
      },
      interests: { type: 'array', items: { type: 'string' } },
      privacy: {
        type: 'object',
        properties: {
          showLocation: { type: 'boolean' },
          discoverableNearby: { type: 'boolean' },
          showConnectionCount: { type: 'boolean' },
        },
      },
    },
  },

  // --- privacy -----------------------------------------------------------
  AudienceLevel: { type: 'string', enum: ['everyone', 'connections', 'nobody'] },
  PrivacyUpdateRequest: {
    type: 'object',
    description:
      'Every field optional; at least one required. "Public profile" = visibility, "Show me on the map" = discoverableNearby.',
    properties: {
      visibility: { type: 'string', enum: ['private', 'public'] },
      showLocation: { type: 'boolean' },
      discoverableNearby: { type: 'boolean', description: '"Show me on the map". Off also clears stored coordinates.' },
      showConnectionCount: { type: 'boolean' },
      shareStatus: { type: 'boolean', description: 'Show online status. The dot is only ever sent to your accepted connections; off hides it from them too.' },
      messagesFrom: { allOf: [ref('AudienceLevel')], description: 'Default everyone. Enforced by chat.' },
      readReceipts: { type: 'boolean', description: 'Default true. Read receipts in chat. Enforced by chat.' },
    },
  },
  PrivacySettings: {
    type: 'object',
    properties: {
      visibility: { type: 'string', enum: ['private', 'public'] },
      publicProfile: { type: 'boolean', description: 'visibility === "public" — the "Public profile" switch' },
      showLocation: { type: 'boolean' },
      discoverableNearby: { type: 'boolean', description: '"Show me on the map"' },
      showConnectionCount: { type: 'boolean' },
      shareStatus: { type: 'boolean' },
      messagesFrom: ref('AudienceLevel'),
      readReceipts: { type: 'boolean' },
    },
  },
  PrivacySettingsResponse: envelope({
    allOf: [
      ref('PrivacySettings'),
      {
        type: 'object',
        properties: {
          blockedCount: { type: 'integer', example: 4, description: 'People you blocked' },
          hiddenHotspotsCount: {
            type: 'integer',
            nullable: true,
            example: 2,
            description: 'From hotspot-service; null when it could not be reached — show a dash',
          },
        },
      },
    ],
  }),

  // --- bulk / blocking ----------------------------------------------------
  BulkProfileCard: {
    type: 'object',
    description:
      'hidden: true rows are placeholders for a deleted account ("Deleted user", deleted: true) or a block ' +
      'in either direction (neutral "Chum user"); they carry nothing identifying.',
    properties: {
      userId: { type: 'string' },
      displayName: { type: 'string', nullable: true, example: 'Rahul Mehta' },
      username: { type: 'string', nullable: true },
      avatarUrl: { type: 'string', nullable: true },
      bio: { type: 'string' },
      visibility: { type: 'string', enum: ['public', 'private'] },
      identityVerified: { type: 'boolean' },
      jobTitle: { type: 'string', nullable: true },
      isOnline: { type: 'boolean' },
      hidden: { type: 'boolean' },
      deleted: { type: 'boolean', description: 'Present (true) only on a deleted account' },
    },
  },
  BulkProfileResponse: {
    type: 'object',
    properties: { success: ok, data: { type: 'array', items: ref('BulkProfileCard') } },
  },
  BlockedUser: {
    type: 'object',
    properties: {
      userId: { type: 'string' },
      displayName: { type: 'string', nullable: true, example: 'Rahul Mehta' },
      username: { type: 'string', nullable: true, example: 'rahul_m' },
      avatarUrl: { type: 'string', nullable: true },
      blockedAt: { type: 'string', format: 'date-time', description: '"blocked 2 Aug"' },
    },
  },
  BlockedUserPage: {
    type: 'object',
    properties: {
      success: ok,
      data: { type: 'array', items: ref('BlockedUser') },
      meta: {
        allOf: [
          ref('Pagination'),
          {
            type: 'object',
            properties: {
              blockedTotal: { type: 'integer', example: 4, description: 'Unfiltered — the "4 BLOCKED" heading' },
              nextCursor: { type: 'string', nullable: true },
              query: { type: 'string', nullable: true },
            },
          },
        ],
      },
    },
  },
  BlockResponse: {
    type: 'object',
    properties: {
      success: ok,
      message: { type: 'string', example: 'Blocked' },
      data: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          blocked: { type: 'boolean', example: true },
          blockedAt: { type: 'string', format: 'date-time' },
          connectionRemoved: { type: 'boolean', description: 'A connection or pending request was deleted' },
        },
      },
    },
  },
  UnblockResponse: {
    type: 'object',
    properties: {
      success: ok,
      message: { type: 'string', example: 'Unblocked' },
      data: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          blocked: { type: 'boolean', example: false },
          wasBlocked: { type: 'boolean' },
          connectionRestored: { type: 'boolean', example: false, description: 'Always false — connect again' },
        },
      },
    },
  },

  // --- internal -----------------------------------------------------------
  InternalBlockedIdsResponse: envelope({
    type: 'object',
    properties: { ids: { type: 'array', items: { type: 'string' }, description: 'Both directions' } },
  }),
  InternalPrivacyResponse: envelope({
    type: 'object',
    properties: {
      messagesFrom: ref('AudienceLevel'),
      readReceipts: { type: 'boolean' },
      visibility: { type: 'string', enum: ['private', 'public'] },
      shareStatus: { type: 'boolean', description: '"Show online status"' },
    },
  }),
  InternalConnectedResponse: envelope({
    type: 'object',
    properties: {
      connected: { type: 'boolean', description: 'Accepted connection; always false when blocked' },
      connectionState: {
        type: 'string',
        enum: ['none', 'requested', 'awaiting_your_approval', 'connected'],
        description: "From userId's side: requested = userId sent a pending request; awaiting_your_approval = the other one did. 'none' when blocked.",
      },
      connectionRequestId: { type: 'string', nullable: true, description: 'Pending request id, only when awaiting_your_approval' },
      blocked: { type: 'boolean', description: 'Either direction' },
      blockedByMe: { type: 'boolean', description: 'This user blocked the other (never says who blocked whom otherwise)' },
      blockedAt: { type: 'string', format: 'date-time', nullable: true, description: 'When, if blockedByMe' },
    },
  }),

  // --- cards ---------------------------------------------------------------
  PublicCardResponse: envelope({
    type: 'object',
    properties: {
      id: { type: 'string' },
      userId: { type: 'string' },
      kind: { type: 'string', enum: ['general', 'company', 'professional', 'business'] },
      status: { type: 'string', enum: ['published'] },
      title: { type: 'string' },
      headline: { type: 'string', nullable: true },
      name: { type: 'string', nullable: true },
      role: { type: 'string', nullable: true },
      bio: { type: 'string', nullable: true },
      city: { type: 'string', nullable: true },
      general: { type: 'object', nullable: true },
      work: { type: 'object', nullable: true },
      badge: {
        type: 'object',
        nullable: true,
        description: 'No email for non-owners',
        properties: { type: { type: 'string' }, domain: { type: 'string' }, verifiedAt: { type: 'string' }, expiresAt: { type: 'string' } },
      },
      fields: {
        type: 'array',
        description: 'Hidden rows never included. connect rows (and phone/email always) only for the owner and connections; withheld kinds are listed in gated.',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['email', 'phone', 'address', 'website', 'linkedin', 'instagram', 'x', 'github', 'youtube', 'snapchat', 'link', 'skill', 'language', 'certification', 'availability', 'number', 'service', 'custom'] },
            label: { type: 'string', example: 'Work email' },
            value: { type: 'string' },
            visibility: {
              type: 'string',
              enum: ['public', 'connect', 'hidden'],
              description: 'public = anyone; connect = owner + connections; hidden = owner only. Phone/email are connect-only whatever this says.',
            },
            isPrivate: { type: 'boolean', description: 'Old name; true exactly when visibility is hidden. Accepted on input as hidden.' },
          },
        },
      },
      gated: {
        type: 'array',
        items: { type: 'string' },
        description: 'Kinds withheld because the viewer is not a connection (e.g. ["phone","linkedin"]). [] when nothing was withheld. Hidden rows are never listed.',
      },
      theme: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['classic', 'centered', 'banner', 'minimal'] },
          colour: { type: 'string', enum: ['pitch', 'indigo', 'forest', 'ember', 'brick', 'rose', 'lilac', 'sand'], description: 'App Lavender = lilac, Amber = sand' },
          surface: { type: 'string', enum: ['dark', 'light'] },
          element: { type: 'string', enum: ['none', 'contour', 'rosette', 'orbit', 'facets', 'halftone', 'ribbons', 'aurora', 'grid'] },
          preset: { type: 'string', example: 'default', description: 'Pre-Card-Studio token' },
          accent: { type: 'string', nullable: true, description: 'Pre-Card-Studio token' },
        },
      },
      photoUrl: { type: 'string', nullable: true },
      slug: { type: 'string' },
      isActive: { type: 'boolean' },
      viewCount: { type: 'integer' },
      owner: {
        type: 'object',
        nullable: true,
        properties: {
          userId: { type: 'string' },
          displayName: { type: 'string', nullable: true },
          username: { type: 'string', nullable: true },
          avatarUrl: { type: 'string', nullable: true },
        },
      },
    },
  }),

  // --- account deletion ----------------------------------------------------
  Money: {
    type: 'object',
    properties: { amount: { type: 'number', example: 3200 }, currency: { type: 'string', example: 'INR' } },
  },
  DeletionBlockingHotspot: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      title: { type: 'string', example: 'Football match' },
      startsAt: { type: 'string', format: 'date-time' },
      joinedCount: { type: 'integer', example: 16 },
      heldAmount: { type: 'number', example: 3200, description: 'Rupees, same unit as the rest of the API' },
      currency: { type: 'string', example: 'INR' },
      coverUrl: { type: 'string', nullable: true },
    },
  },
  DeletionBlockers: {
    type: 'object',
    description: 'The "Cancel your hotspots first" sheet',
    properties: {
      hostedHotspots: { type: 'array', items: ref('DeletionBlockingHotspot') },
      hostedJoinedTotal: { type: 'integer', example: 18, description: '"with 18 people joined"' },
      unwithdrawnBalance: { allOf: [ref('Money')], nullable: true, description: 'null when nothing is unwithdrawn' },
    },
  },
  DeletionState: {
    type: 'object',
    nullable: true,
    description: 'The step log; null when no deletion was ever started',
    properties: {
      status: { type: 'string', enum: ['in_progress', 'completed'] },
      requestedAt: { type: 'string', format: 'date-time', nullable: true },
      completedAt: { type: 'string', format: 'date-time', nullable: true },
      attempts: { type: 'integer' },
      lastFailedStep: { type: 'string', nullable: true, enum: ['hotspot', 'feed', 'notifications', 'local', 'auth', null] },
      lastError: { type: 'string', nullable: true },
      steps: {
        type: 'object',
        description: 'When each step finished; null = not yet',
        properties: {
          hotspot: { type: 'string', format: 'date-time', nullable: true },
          feed: { type: 'string', format: 'date-time', nullable: true },
          notifications: { type: 'string', format: 'date-time', nullable: true },
          local: { type: 'string', format: 'date-time', nullable: true },
          auth: { type: 'string', format: 'date-time', nullable: true },
        },
      },
    },
  },
  AccountDeletionPreviewResponse: envelope({
    type: 'object',
    properties: {
      canDelete: { type: 'boolean' },
      alreadyDeleted: { type: 'boolean', description: 'Present only when the deletion already completed' },
      reasons: { type: 'array', items: { type: 'string', enum: ['hosted_hotspots', 'unwithdrawn_balance'] } },
      blockers: ref('DeletionBlockers'),
      willLose: {
        type: 'object',
        description: 'YOU WILL LOSE',
        properties: {
          cards: { type: 'integer', example: 3 },
          joinedHotspots: { type: 'integer', example: 5 },
          joinedUpcoming: { type: 'integer', example: 1 },
          hostedHotspots: { type: 'integer', example: 2 },
          connections: { type: 'integer', example: 156 },
          groups: { type: 'integer', nullable: true, example: null, description: 'Always null — no groups feature yet' },
          unwithdrawnBalance: ref('Money'),
        },
      },
      confirmPhrase: { type: 'string', example: 'DELETE' },
      deletion: ref('DeletionState'),
    },
  }),
  AccountDeletionRequest: {
    type: 'object',
    required: ['confirm'],
    properties: { confirm: { type: 'string', enum: ['DELETE'], description: 'Exactly "DELETE", case-sensitive' } },
  },
  AccountDeletionResult: {
    type: 'object',
    properties: {
      success: ok,
      message: { type: 'string', example: 'Your account has been deleted' },
      data: {
        type: 'object',
        properties: {
          deleted: { type: 'boolean', example: true },
          alreadyDeleted: { type: 'boolean' },
          deletion: ref('DeletionState'),
          results: { type: 'object', description: 'What each service reported, keyed by step' },
        },
      },
    },
  },
  AccountDeletionBlockedError: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: false },
      message: { type: 'string' },
      code: { type: 'string', enum: ['ACCOUNT_DELETION_BLOCKED', 'ACCOUNT_DELETION_IN_PROGRESS'] },
      details: {
        type: 'object',
        description:
          'Two shapes. Usually `reasons` + `blockers` (same as GET /users/me/account-deletion). ' +
          'If hotspot-service itself refuses during the delete (something changed after the check), ' +
          'it is `blocking` + `balance` instead. Either way: re-fetch GET /users/me/account-deletion ' +
          'and open the "Cancel your hotspots first" sheet from that.',
        properties: {
          code: { type: 'string', enum: ['ACCOUNT_DELETION_BLOCKED', 'ACCOUNT_DELETION_IN_PROGRESS'] },
          reasons: { type: 'array', items: { type: 'string', enum: ['hosted_hotspots', 'unwithdrawn_balance'] } },
          blockers: ref('DeletionBlockers'),
          blocking: {
            type: 'array',
            items: { type: 'object' },
            description: 'Second shape only — raw hotspot rows from hotspot-service',
          },
          balance: {
            type: 'object',
            description: 'Second shape only',
            properties: { unwithdrawn: { type: 'number', example: 3200 }, currency: { type: 'string', example: 'INR' } },
          },
        },
      },
    },
  },
  AccountDeletionIncompleteError: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: false },
      message: { type: 'string' },
      code: { type: 'string', enum: ['ACCOUNT_DELETION_INCOMPLETE'] },
      details: {
        type: 'object',
        properties: {
          code: { type: 'string', enum: ['ACCOUNT_DELETION_INCOMPLETE'] },
          failedStep: { type: 'string', enum: ['hotspot', 'feed', 'notifications', 'local', 'auth'] },
          service: { type: 'string', example: 'feed-service' },
          upstreamStatus: { type: 'integer', nullable: true },
          deletion: ref('DeletionState'),
        },
      },
    },
  },

  // --- support -------------------------------------------------------------
  SupportOption: {
    type: 'object',
    properties: {
      key: { type: 'string', example: 'refunds_cancellations' },
      label: { type: 'string', example: 'Refunds and cancellations' },
    },
  },
  SupportTopicsResponse: envelope({
    type: 'object',
    properties: {
      topics: { type: 'array', items: ref('SupportOption'), description: 'Email us — "What\'s it about?"' },
      reportCategories: { type: 'array', items: ref('SupportOption'), description: 'Report a problem — the five rows' },
      limits: {
        type: 'object',
        properties: {
          messageMaxLength: { type: 'integer', example: 1000 },
          maxAttachments: {
            type: 'object',
            properties: { email: { type: 'integer', example: 5 }, report: { type: 'integer', example: 3 } },
          },
          maxAttachmentBytes: { type: 'integer', example: 5242880 },
          attachmentTypes: { type: 'array', items: { type: 'string' } },
        },
      },
      expectedReply: { type: 'string', example: '2-3 working days' },
    },
  }),
  SupportEmailFormResponse: envelope({
    type: 'object',
    properties: {
      topics: { type: 'array', items: ref('SupportOption'), description: 'Email us — "What\'s it about?"' },
      limits: {
        type: 'object',
        properties: {
          messageMaxLength: { type: 'integer', example: 1000 },
          maxAttachments: { type: 'integer', example: 5 },
          maxAttachmentBytes: { type: 'integer', example: 5242880 },
          attachmentTypes: { type: 'array', items: { type: 'string' }, example: ['image/jpeg', 'image/png', 'image/webp'] },
        },
      },
      expectedReply: { type: 'string', example: '2-3 working days' },
      replyTo: { type: 'string', nullable: true, example: 'aayushi@gmail.com', description: 'Locked "Reply to". Null when auth-service is unreachable.' },
      hotspots: {
        type: 'array',
        description: '"Related hotspot (optional)". Empty when hotspot-service is unreachable.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', example: '66f1c2d3e4f5a6b7c8d9e0f1' },
            title: { type: 'string', example: 'Football match' },
            startsAt: { type: 'string', format: 'date-time', nullable: true, example: '2026-08-24T12:30:00.000Z' },
          },
        },
      },
    },
  }),
  CreateSupportTicketRequest: {
    type: 'object',
    required: ['kind', 'message'],
    description: 'JSON form (no attachments). replyTo is not accepted — it comes from the account email.',
    properties: {
      kind: { type: 'string', enum: ['email', 'report'] },
      topic: {
        type: 'string',
        enum: ['refunds_cancellations', 'payments', 'hotspots', 'account', 'cards', 'other'],
        description: 'Required for kind=email',
      },
      category: {
        type: 'string',
        enum: ['app_broken', 'payment_refund', 'behaviour', 'hotspot_or_post', 'other'],
        description: 'Required for kind=report',
      },
      message: { type: 'string', minLength: 1, maxLength: 1000 },
      hotspotId: { type: 'string', description: 'kind=email only — "Related hotspot (optional)"' },
      sendDevice: { type: 'boolean', default: true, description: 'kind=report only' },
      device: {
        type: 'object',
        description: 'kind=report, stored only when sendDevice is true',
        properties: {
          appVersion: { type: 'string', example: '1.0.4' },
          deviceModel: { type: 'string', example: 'iPhone 13' },
          osVersion: { type: 'string', example: 'iOS 18.2' },
        },
      },
    },
  },
  CreateSupportTicketForm: {
    type: 'object',
    required: ['kind', 'message'],
    description:
      'multipart/form-data. Same fields as the JSON form; device may be sent as device[appVersion] etc., ' +
      'as JSON text in `device`, or flat appVersion / deviceModel / osVersion.',
    properties: {
      kind: { type: 'string', enum: ['email', 'report'] },
      topic: { type: 'string', enum: ['refunds_cancellations', 'payments', 'hotspots', 'account', 'cards', 'other'] },
      category: { type: 'string', enum: ['app_broken', 'payment_refund', 'behaviour', 'hotspot_or_post', 'other'] },
      message: { type: 'string', minLength: 1, maxLength: 1000 },
      hotspotId: { type: 'string' },
      sendDevice: { type: 'boolean', default: true },
      appVersion: { type: 'string' },
      deviceModel: { type: 'string' },
      osVersion: { type: 'string' },
      attachments: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string', format: 'binary' },
        description: 'JPG/PNG/WebP, 5MB each. Up to 5 for email, 3 for report.',
      },
    },
  },
  SupportTicket: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      ref: { type: 'string', example: 'SP-1001' },
      kind: { type: 'string', enum: ['email', 'report'] },
      topic: { type: 'string', nullable: true },
      topicLabel: { type: 'string', nullable: true, example: 'Refunds and cancellations' },
      category: { type: 'string', nullable: true },
      categoryLabel: { type: 'string', nullable: true },
      message: { type: 'string' },
      hotspotId: { type: 'string', nullable: true },
      device: {
        type: 'object',
        nullable: true,
        properties: {
          appVersion: { type: 'string', nullable: true },
          deviceModel: { type: 'string', nullable: true },
          osVersion: { type: 'string', nullable: true },
        },
      },
      attachments: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer' },
            mimeType: { type: 'string' },
            sizeBytes: { type: 'integer' },
            url: { type: 'string', description: 'Signed, expires in minutes; needs your bearer token too' },
          },
        },
      },
      replyTo: { type: 'string', nullable: true, example: 'aayushi@gmail.com' },
      replyToSource: { type: 'string', enum: ['auth', 'unavailable', 'scrubbed'] },
      status: { type: 'string', enum: ['open', 'in_progress', 'waiting_on_user', 'resolved', 'closed'] },
      expectedReply: { type: 'string', example: '2-3 working days' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
      resolvedAt: { type: 'string', format: 'date-time', nullable: true },
    },
  },
  SupportTicketCreatedResponse: {
    type: 'object',
    properties: {
      success: ok,
      message: { type: 'string', example: "Thanks — we've got it. Your reference is SP-1001." },
      data: {
        allOf: [
          ref('SupportTicket'),
          {
            type: 'object',
            properties: {
              replyToMissing: { type: 'boolean', description: 'true when auth-service could not supply the email' },
              replyToNote: { type: 'string', description: 'Only when replyToMissing — show it to the user' },
            },
          },
        ],
      },
    },
  },
  SupportTicketResponse: envelope(ref('SupportTicket')),
  SupportTicketPage: {
    type: 'object',
    properties: { success: ok, data: { type: 'array', items: ref('SupportTicket') }, meta: ref('Pagination') },
  },
  HelpArticleSummary: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      slug: { type: 'string', example: 'refunds-and-cancellations' },
      title: { type: 'string', example: 'Refunds and cancellations' },
      topic: { type: 'string', example: 'refunds_cancellations' },
      icon: { type: 'string', nullable: true, example: 'wallet' },
      popular: { type: 'boolean' },
      order: { type: 'integer' },
      excerpt: { type: 'string' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  HelpArticleList: {
    type: 'object',
    properties: {
      success: ok,
      data: {
        type: 'array',
        items: {
          allOf: [
            ref('HelpArticleSummary'),
            {
              type: 'object',
              properties: { body: { type: 'string', description: 'Only with popular=true — the full article, paragraphs split by a blank line' } },
            },
          ],
        },
      },
      meta: {
        allOf: [
          ref('Pagination'),
          {
            type: 'object',
            properties: {
              nextCursor: { type: 'string', nullable: true, description: 'Send back as cursor for the next page; null = last page' },
              query: { type: 'string', nullable: true },
              expectedReply: { type: 'string', example: '2-3 working days', description: 'Only with popular=true — the "2–3 days" on the Email us row' },
            },
          },
        ],
      },
    },
  },
  HelpArticleResponse: envelope({
    allOf: [
      ref('HelpArticleSummary'),
      {
        type: 'object',
        properties: { body: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' } },
      },
    ],
  }),

  // --- support admin ---------------------------------------------------------
  AdminHelpArticle: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      slug: { type: 'string' },
      title: { type: 'string' },
      topic: { type: 'string' },
      body: { type: 'string' },
      icon: { type: 'string', nullable: true },
      popular: { type: 'boolean' },
      order: { type: 'integer' },
      published: { type: 'boolean' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  AdminHelpArticleList: {
    type: 'object',
    properties: { success: ok, data: { type: 'array', items: ref('AdminHelpArticle') } },
  },
  AdminHelpArticleResponse: envelope(ref('AdminHelpArticle')),
  HelpArticleCreateRequest: {
    type: 'object',
    required: ['title', 'body'],
    properties: {
      slug: { type: 'string', description: 'Derived from the title when omitted' },
      title: { type: 'string', minLength: 2, maxLength: 140 },
      topic: {
        type: 'string',
        enum: ['refunds_cancellations', 'payments', 'hotspots', 'account', 'cards', 'other'],
        default: 'other',
      },
      body: { type: 'string', maxLength: 20000 },
      icon: { type: 'string', nullable: true },
      popular: { type: 'boolean', default: false },
      order: { type: 'integer', default: 0 },
      published: { type: 'boolean', default: true },
    },
  },
  HelpArticleUpdateRequest: {
    type: 'object',
    description: 'Any subset of the create fields; at least one.',
    properties: {
      slug: { type: 'string' },
      title: { type: 'string', minLength: 2, maxLength: 140 },
      topic: { type: 'string', enum: ['refunds_cancellations', 'payments', 'hotspots', 'account', 'cards', 'other'] },
      body: { type: 'string', maxLength: 20000 },
      icon: { type: 'string', nullable: true },
      popular: { type: 'boolean' },
      order: { type: 'integer' },
      published: { type: 'boolean' },
    },
  },
  AdminSupportTicket: {
    allOf: [
      ref('SupportTicket'),
      {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          internalNote: { type: 'string', nullable: true },
          statusHistory: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                from: { type: 'string', nullable: true },
                to: { type: 'string' },
                by: { type: 'string', nullable: true },
                at: { type: 'string', format: 'date-time' },
              },
            },
          },
          user: {
            type: 'object',
            nullable: true,
            description: 'List view only',
            properties: {
              userId: { type: 'string' },
              displayName: { type: 'string', nullable: true },
              username: { type: 'string', nullable: true },
              status: { type: 'string' },
            },
          },
        },
      },
    ],
  },
  AdminSupportTicketPage: {
    type: 'object',
    properties: { success: ok, data: { type: 'array', items: ref('AdminSupportTicket') }, meta: ref('Pagination') },
  },
  AdminSupportTicketResponse: envelope(ref('AdminSupportTicket')),
  AdminSupportTicketUpdateRequest: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['open', 'in_progress', 'waiting_on_user', 'resolved', 'closed'] },
      internalNote: { type: 'string', nullable: true, maxLength: 2000 },
    },
  },
};


export const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'Waves User Service',
      version: '1.0.0',
      description:
        'Owns user profiles. Identity comes from the access token issued by auth-service; ' +
        'this service verifies the token locally and never queries the auth database.\n\n' +
        'Catalog administration and the KYC review queue are a separate page: **/admin-docs**.',
    },
    servers: [
      { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
      { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
    ],
    tags: [
      { name: 'Onboarding', description: 'The 5-step profile creation wizard' },
      { name: 'Identity', description: 'Step 4 — document upload and verification status' },
      { name: 'Catalog', description: 'Industries, skills, countries, documents, interests' },
      { name: 'Connections', description: 'The Connect button, requests and approvals' },
      { name: 'Users', description: 'Profile CRUD, stats, sharing, presence and account state' },
      { name: 'Cards', description: 'Digital ID Studio — design, share and scan cards' },
      { name: 'Search', description: 'The Search screen — results across hotspots and people, and Recent' },
      { name: 'Blocking', description: 'Settings → Privacy & safety → Blocked users, and the Block action' },
      { name: 'Account deletion', description: 'Settings → Delete account — preview, blockers and the resumable delete' },
      { name: 'Support', description: 'Help & support — Email us, Report a problem, help articles' },
      { name: 'Internal', description: 'Service-to-service only (X-Internal-Key). Never routed by the gateway.' },
      { name: 'Health', description: 'Service health probes' },
    ],
    components: {
      /**
       * Two schemes rather than one, purely so Swagger UI's Authorize dialog
       * shows two boxes. Both send `Authorization: Bearer <token>` — the split
       * exists so you can paste a normal token and an admin token once each and
       * stop re-authorising between every call.
       */
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'Any signed-in account. Get one from POST /auth/login on auth-service and paste the accessToken here.',
        },
        adminAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description:
            'An account with role "admin". Create one with POST /auth/admin, log in with it, and paste that accessToken here. Used only by /admin/* routes.',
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
         * ignored — these lists page by offset, so `cursor` is refused.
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
        DistanceBand: {
          type: 'object',
          nullable: true,
          description:
            'A band, deliberately never an exact distance. "0.4 km" next to a name and a photo is a stalking tool; this answers "near me?" without pinpointing anybody.',
          properties: {
            band: {
              type: 'string',
              enum: ['under_1km', '1_5km', '5_15km', '15_50km', 'far'],
            },
            label: { type: 'string', example: 'Under 1 km away' },
          },
        },
        SuggestionsResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                suggestions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      userId: { type: 'string' },
                      displayName: { type: 'string', example: 'Emma Wilson' },
                      username: { type: 'string' },
                      avatarUrl: { type: 'string', nullable: true },
                      bio: { type: 'string' },
                      visibility: { type: 'string', enum: ['public', 'private'] },
                      identityVerified: { type: 'boolean' },
                      jobTitle: { type: 'string', nullable: true, example: 'UX Researcher' },
                      mutualConnections: { type: 'integer', example: 3 },
                      sharedInterests: { type: 'integer', example: 2 },
                      distance: { $ref: '#/components/schemas/DistanceBand' },
                      score: {
                        type: 'number',
                        description: 'Why this order. Returned so the ranking can be checked.',
                      },
                    },
                  },
                },
                reason: {
                  type: 'string',
                  nullable: true,
                  enum: ['no_profile', 'no_candidates', null],
                  description:
                    'Set only when the first page is empty, so the client can pick an empty state. Always null on later pages.',
                },
                nextCursor: {
                  type: 'string',
                  nullable: true,
                  description: 'Send back as ?cursor= for the next page. null when there are no more.',
                },
                radiusKm: { type: 'integer', example: 50 },
                limit: { type: 'integer', example: 10 },
                requestedLimit: {
                  type: 'integer',
                  description: 'Present only when the asked limit was clamped',
                },
                maxLimit: { type: 'integer', example: 50 },
              },
            },
          },
        },
        OnboardingStep: {
          type: 'object',
          description: [
            "One wizard step's saved data, ready for a form to consume.",
            '',
            "`values` field names match that step's own PUT body exactly, so they can go straight",
            'back into the form and straight back into the API with no remapping. Ids are resolved',
            'to labels for the same reason — the client should not have to fetch three catalogs and',
            'join them by hand to re-render chips it already rendered once.',
          ].join(' '),
          properties: {
            step: { type: 'integer', example: 2, minimum: 1, maximum: 5 },
            name: {
              type: 'string',
              enum: ['photo', 'basic', 'professional', 'identity', 'interests'],
            },
            status: {
              type: 'string',
              enum: ['completed', 'skipped', 'not_started'],
              description: 'Never an error for a profile that does not exist yet — just not_started',
            },
            isRequired: {
              type: 'boolean',
              description: 'Only steps 2 and 5 gate completion; the design gives 1, 3 and 4 a Skip button',
            },
            canSkip: { type: 'boolean' },
            previousStep: { type: 'integer', nullable: true, example: 1 },
            nextStep: { type: 'integer', nullable: true, example: 3 },
            values: {
              type: 'object',
              description: [
                'The step\'s own fields. Shape depends on the step:',
                '',
                '- **1 photo** — avatarUrl',
                '- **2 basic** — fullName, displayName, username, dateOfBirth, gender, bio,',
                '  location{address,city,country,lat,lng,source}',
                '- **3 professional** — jobTitle, company, experienceBand, portfolioUrl,',
                '  industries[{id,slug,label}], skills[{id,slug,label}]',
                '- **4 identity** — status, countryCode, documentType, sidesSubmitted,',
                '  files[{side,originalName,mimeType,sizeBytes,status}], submittedAt, reviewedAt,',
                '  rejectionReason. **The scan itself is never returned** — see below.',
                '- **5 interests** — categories[{id,slug,label,imageUrl}]',
                '',
                'Step 4 carries everything about the submission except the document. That file is the',
                'only one in this system never served statically; the sole door to it is an admin',
                'route with a short-lived signed link. A URL returned here would end up in browser',
                'history, logs, crash reports and screenshots, which is a different blast radius from',
                'an avatar. The metadata answers both questions a user has on returning to the step:',
                'did it go through, and which document did I send.',
              ].join('\n'),
              additionalProperties: true,
            },
          },
        },
        StepDataResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { $ref: '#/components/schemas/OnboardingStep' },
          },
        },
        AllStepsResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                totalSteps: { type: 'integer', example: 5 },
                currentStep: { type: 'integer', example: 3 },
                isComplete: { type: 'boolean', example: false },
                steps: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/OnboardingStep' },
                },
              },
            },
          },
        },
        ConnectionStateResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            message: { type: 'string', example: 'Request sent, waiting for approval' },
            data: {
              type: 'object',
              properties: {
                state: {
                  type: 'string',
                  enum: ['none', 'connected', 'requested', 'awaiting_your_approval'],
                  description:
                    '"connected" when the target profile is public, "requested" when it is private and awaiting their approval',
                },
                userId: { type: 'string' },
              },
            },
          },
        },
        PrivacyResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                visibility: { type: 'string', enum: ['private', 'public'] },
                previous: { type: 'string', enum: ['private', 'public'] },
                privacy: {
                  type: 'object',
                  description: 'Every stored privacy toggle after the write',
                  properties: {
                    showLocation: { type: 'boolean' },
                    discoverableNearby: { type: 'boolean' },
                    showConnectionCount: { type: 'boolean' },
                    messagesFrom: { $ref: '#/components/schemas/AudienceLevel' },
                    readReceipts: { type: 'boolean' },
                  },
                },
                shareStatus: { type: 'boolean' },
                posts: {
                  type: 'object',
                  nullable: true,
                  description: 'What feed-service did to existing posts',
                  properties: {
                    postsRestamped: { type: 'integer' },
                    postsDowngradedToConnections: {
                      type: 'integer',
                      description: 'Public posts moved to "connections" by going private',
                    },
                  },
                },
                propagated: {
                  type: 'boolean',
                  description:
                    'false means feed-service was unreachable, so older public posts may still be public',
                },
              },
            },
          },
        },
        UpsertProfileRequest: {
          type: 'object',
          required: ['displayName'],
          properties: {
            displayName: { type: 'string', example: 'Ada L.' },
            username: {
              type: 'string',
              minLength: 3,
              maxLength: 20,
              example: 'aman_sharma',
              description:
                'Lowercased on save. New values 3–20 characters (an unchanged grandfathered longer handle is accepted). ' +
                'Once every 30 days after onboarding. Check availability first with /users/username-available',
            },
            bio: { type: 'string', maxLength: 500, example: 'Building things.' },
            avatarUrl: {
              type: 'string',
              format: 'uri',
              nullable: true,
              example: 'https://example.com/a.png',
            },
            phone: { type: 'string', nullable: true, example: '+91 90000 00000' },
            location: { type: 'string', nullable: true, example: 'Pune, IN' },
            preferences: {
              type: 'object',
              properties: {
                language: { type: 'string', example: 'en' },
                timezone: { type: 'string', example: 'Asia/Kolkata' },
                newsletter: { type: 'boolean', example: false },
              },
            },
          },
        },
        Profile: {
          type: 'object',
          description:
            'The owner view of a profile — GET /users/me and every write that returns the profile. ' +
            'Interest and industry ids are not populated.',
          properties: {
            id: { type: 'string', example: '66b1f0c2e1a4f2a1b8c9d0e2', description: 'Profile document id' },
            userId: {
              type: 'string',
              example: '66b1f0c2e1a4f2a1b8c9d0e1',
              description: 'auth-service account id — use this one everywhere else',
            },
            fullName: { type: 'string', example: 'Aayushi Sharma' },
            displayName: { type: 'string', example: 'Aayushi Sharma', description: 'Kept equal to fullName' },
            username: { type: 'string', nullable: true, example: 'aayushi_s' },
            usernameSetAt: { type: 'string', format: 'date-time', nullable: true },
            usernameChangedAt: { type: 'string', format: 'date-time', nullable: true },
            dateOfBirth: { type: 'string', format: 'date-time', nullable: true },
            gender: { type: 'string', nullable: true, example: 'female' },
            bio: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true, description: 'Built from PUBLIC_BASE_URL' },
            location: {
              type: 'object',
              nullable: true,
              properties: {
                address: { type: 'string', nullable: true },
                city: { type: 'string', nullable: true, example: 'Pune' },
                country: { type: 'string', nullable: true, example: 'IN' },
                coordinates: {
                  type: 'object',
                  nullable: true,
                  properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                },
                source: { type: 'string', enum: ['auto', 'manual'] },
              },
            },
            professional: {
              type: 'object',
              properties: {
                jobTitle: { type: 'string', nullable: true },
                company: { type: 'string', nullable: true },
                industries: { type: 'array', items: { type: 'string' } },
                experienceBand: { type: 'string', nullable: true, example: '3-5' },
                skills: { type: 'array', items: { type: 'string' } },
                portfolioUrl: { type: 'string', nullable: true },
              },
            },
            visibility: { type: 'string', enum: ['public', 'private'] },
            privacy: { $ref: '#/components/schemas/PrivacySettings' },
            presence: {
              type: 'object',
              properties: {
                lastSeenAt: { type: 'string', format: 'date-time', nullable: true },
                shareStatus: { type: 'boolean' },
              },
            },
            isOnline: { type: 'boolean' },
            status: { type: 'string', example: 'active' },
            deactivatedAt: { type: 'string', format: 'date-time', nullable: true },
            interests: { type: 'array', items: { type: 'string' }, description: 'Interest ids' },
            onboarding: {
              type: 'object',
              properties: {
                currentStep: { type: 'integer' },
                completedSteps: { type: 'array', items: { type: 'integer' } },
                skippedSteps: { type: 'array', items: { type: 'integer' } },
                completedAt: { type: 'string', format: 'date-time', nullable: true },
                completenessScore: { type: 'integer' },
                missing: { type: 'array', items: { type: 'string' } },
              },
            },
            deletion: {
              type: 'object',
              description: 'Internal account-deletion bookkeeping — ignore; use GET /users/me/account-deletion',
            },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        ShareLink: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                url: {
                  type: 'string',
                  example: 'https://33fb8j99-3000.inc1.devtunnels.ms/u/aayushi_s',
                  description: 'PUBLIC_BASE_URL + /u/<username> (the account id when there is no username). Print this — do not build it.',
                },
                deepLink: { type: 'string', example: 'chum://user/aayushi_s' },
                title: { type: 'string', example: 'Aayushi Sharma' },
                text: { type: 'string', example: 'Aayushi Sharma on Chum' },
                avatarUrl: { type: 'string', nullable: true },
                bio: { type: 'string', nullable: true },
                visibility: { type: 'string', enum: ['public', 'private'] },
              },
            },
          },
        },
        Card: {
          type: 'object',
          properties: {
            id: { type: 'string', example: '6700a1b2c3d4e5f600112233' },
            userId: { type: 'string' },
            kind: { type: 'string', enum: ['general', 'company', 'professional', 'business'] },
            title: { type: 'string', example: 'Cricket' },
            headline: { type: 'string', nullable: true, example: 'Product designer at Techverse' },
            status: { type: 'string', enum: ['draft', 'published'], description: 'Drafts never resolve by slug, share or QR' },
            name: { type: 'string', nullable: true, description: 'Name printed on the card; null = profile name' },
            role: { type: 'string', nullable: true, example: 'Opening batter' },
            bio: { type: 'string', nullable: true },
            city: { type: 'string', nullable: true, example: 'Pune' },
            general: {
              type: 'object',
              nullable: true,
              description: 'General card only',
              properties: {
                categoryId: { type: 'string', nullable: true },
                categorySlug: { type: 'string', nullable: true, example: 'sports' },
                categoryLabel: { type: 'string', nullable: true, example: 'Sports' },
                activityId: { type: 'string', nullable: true },
                activity: { type: 'string', nullable: true, example: 'Cricket' },
                activityPending: { type: 'boolean', description: 'Typed by the owner, not in the catalog yet' },
                team: { type: 'string', nullable: true },
                tags: { type: 'array', items: { type: 'string' } },
              },
            },
            work: {
              type: 'object',
              nullable: true,
              description: 'Company / Professional / Business cards',
              properties: {
                company: { type: 'string', nullable: true, example: 'Zerodha' },
                domain: { type: 'string', nullable: true, example: 'zerodha.com' },
                department: { type: 'string', nullable: true },
                profession: { type: 'string', nullable: true },
                industry: { type: 'string', nullable: true },
                experience: { type: 'string', nullable: true, example: '5 years' },
                openToWork: { type: 'boolean' },
              },
            },
            badge: {
              type: 'object',
              nullable: true,
              description: 'Set by the server only (work email check). email is sent to the owner only.',
              properties: {
                type: { type: 'string', enum: ['work_email'] },
                email: { type: 'string' },
                domain: { type: 'string' },
                verifiedAt: { type: 'string', format: 'date-time' },
                expiresAt: { type: 'string', format: 'date-time' },
                expired: { type: 'boolean', description: 'Past the yearly re-check. Owner view only — others get no badge then.' },
              },
            },
            fields: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['email', 'phone', 'address', 'website', 'linkedin', 'instagram', 'x', 'github', 'youtube', 'snapchat', 'link', 'skill', 'language', 'certification', 'availability', 'number', 'service', 'custom'] },
                  label: { type: 'string', example: 'Work email' },
                  value: { type: 'string' },
                  visibility: {
                    type: 'string',
                    enum: ['public', 'connect', 'hidden'],
                    description: 'public = anyone; connect = owner + connections; hidden = owner only. Phone/email are connect-only whatever this says.',
                  },
                  isPrivate: { type: 'boolean', description: 'Old name; true exactly when visibility is hidden. Accepted on input as hidden.' },
                },
              },
            },
            theme: {
              type: 'object',
              properties: {
                format: { type: 'string', enum: ['classic', 'centered', 'banner', 'minimal'] },
                colour: { type: 'string', enum: ['pitch', 'indigo', 'forest', 'ember', 'brick', 'rose', 'lilac', 'sand'], description: 'App Lavender = lilac, Amber = sand' },
                surface: { type: 'string', enum: ['dark', 'light'] },
                element: { type: 'string', enum: ['none', 'contour', 'rosette', 'orbit', 'facets', 'halftone', 'ribbons', 'aurora', 'grid'] },
                preset: { type: 'string', example: 'default', description: 'Pre-Card-Studio token' },
                accent: { type: 'string', nullable: true, description: 'Pre-Card-Studio token' },
              },
            },
            slug: { type: 'string', example: 'k7Pq2xZ9' },
            reach: { type: 'string', enum: ['everyone', 'nearby', 'connections', 'link'], description: 'Stored only; behaviour not decided yet' },
            showInHotspots: { type: 'boolean' },
            isPrimary: { type: 'boolean', description: 'At most one per user; the newest live card takes over when it goes' },
            isActive: { type: 'boolean', description: 'false = archived' },
            archivedAt: { type: 'string', format: 'date-time', nullable: true },
            publishedAt: { type: 'string', format: 'date-time', nullable: true },
            viewCount: { type: 'integer' },
            lastSharedAt: { type: 'string', format: 'date-time', nullable: true },
            photoUrl: { type: 'string', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        MyCardsResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { type: 'array', items: { $ref: '#/components/schemas/Card' } },
            meta: {
              type: 'object',
              properties: {
                total: { type: 'integer', example: 4 },
                active: { type: 'integer', example: 2, description: 'Published and switched on' },
                drafts: { type: 'integer', example: 1 },
                archived: { type: 'integer', example: 1 },
                allowance: { type: 'integer', example: 5, description: 'Most live cards allowed' },
              },
            },
          },
        },
        ProfileStats: {
          type: 'object',
          description:
            'The stats bar. A count that could not be fetched is null, not 0 — render a dash. ' +
            'connections is omitted entirely when the owner has hidden it.',
          properties: {
            userId: { type: 'string', example: '66b1f0c2e1a4f2a1b8c9d0e1' },
            posts: { type: 'integer', nullable: true, example: 24 },
            hotspots: {
              type: 'integer',
              nullable: true,
              example: 8,
              description: 'Hotspots hosted, not attended',
            },
            connections: { type: 'integer', example: 156 },
            connectionsHidden: { type: 'boolean', example: false },
          },
        },
        ProfileEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              allOf: [
                { $ref: '#/components/schemas/Profile' },
                {
                  type: 'object',
                  properties: {
                    stats: {
                      allOf: [{ $ref: '#/components/schemas/ProfileStats' }],
                      description: 'Present on GET /users/me only',
                    },
                    usernameMeta: {
                      allOf: [{ $ref: '#/components/schemas/UsernameMeta' }],
                      description: 'Present on GET /users/me only — Settings → Username',
                    },
                  },
                },
              ],
            },
          },
        },
        OnboardingState: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                currentStep: { type: 'integer', example: 3, minimum: 1, maximum: 5 },
                totalSteps: { type: 'integer', example: 5 },
                completedSteps: { type: 'array', items: { type: 'integer' }, example: [1, 2] },
                skippedSteps: { type: 'array', items: { type: 'integer' }, example: [] },
                completenessScore: {
                  type: 'integer',
                  example: 45,
                  description: 'photo 15 + basic 30 + professional 25 + identity 15 + interests 15',
                },
                missing: {
                  type: 'array',
                  items: { type: 'string' },
                  example: ['professional', 'identity', 'interests'],
                },
                missingSteps: {
                  type: 'array',
                  description:
                    'Required steps still outstanding (2 basic, 5 interests). Empty once Finish Setup can succeed. Unlike missing, never lists skippable sections.',
                  items: {
                    type: 'object',
                    properties: { step: { type: 'integer' }, name: { type: 'string' } },
                  },
                  example: [{ step: 2, name: 'basic' }],
                },
                isComplete: { type: 'boolean', example: false },
                completedAt: { type: 'string', format: 'date-time', nullable: true },
                summary: { $ref: '#/components/schemas/OnboardingSummary' },
              },
            },
          },
        },
        OnboardingSummary: {
          type: 'object',
          description:
            'Everything the Setup Complete screen draws. Returned by GET /users/me/onboarding, PUT /users/me/interests and POST /users/me/onboarding/complete.',
          properties: {
            firstName: {
              type: 'string',
              nullable: true,
              example: 'Aayushi',
              description: 'First word of fullName — "You\'re all set, Aayushi"',
            },
            photo: {
              type: 'object',
              properties: {
                status: { type: 'string', enum: ['added', 'skipped'], example: 'added' },
                url: { type: 'string', nullable: true },
              },
            },
            interests: {
              type: 'object',
              description: '"5 interests · Sports, Music and 3 more"',
              properties: {
                count: { type: 'integer', example: 5 },
                preview: { type: 'array', items: { type: 'string' }, example: ['Sports', 'Music'] },
                remaining: { type: 'integer', example: 3 },
              },
            },
            identity: {
              type: 'object',
              properties: {
                status: {
                  type: 'string',
                  enum: ['not_started', 'pending', 'verified'],
                  example: 'pending',
                  description:
                    'pending shows "Checking — soon". A rejected document also reads as pending until the screen has a design for it.',
                },
              },
            },
            nextUp: {
              type: 'object',
              nullable: true,
              description: 'The "Next up" block. null once the user has any card — hide the block.',
              properties: { type: { type: 'string', enum: ['create_card'] } },
            },
          },
        },
        BasicInfoRequest: {
          type: 'object',
          required: ['fullName', 'username'],
          properties: {
            fullName: { type: 'string', example: 'Aman Sharma', minLength: 2, maxLength: 120 },
            username: {
              type: 'string',
              example: 'aman_sharma',
              minLength: 3,
              maxLength: 20,
              description: 'New values 3–20 characters. Free to change until onboarding is finished.',
            },
            dateOfBirth: {
              type: 'string',
              format: 'date',
              example: '1998-04-12',
              description: 'YYYY-MM-DD. Must put the user at 13 or older.',
            },
            gender: {
              type: 'string',
              enum: ['male', 'female', 'other'],
              nullable: true,
              description: 'Marked Optional on the screen',
            },
            location: {
              type: 'object',
              properties: {
                address: {
                  type: 'string',
                  maxLength: 250,
                  example: '14 Turner Road, Bandra West',
                },
                city: { type: 'string', example: 'Mumbai' },
                country: { type: 'string', example: 'IN' },
                lat: { type: 'number', example: 19.076 },
                lng: { type: 'number', example: 72.8777 },
                source: {
                  type: 'string',
                  enum: ['auto', 'manual'],
                  description: 'auto backs the "Auto-detected" chip',
                },
              },
            },
            bio: {
              type: 'string',
              maxLength: 140,
              example: 'Product designer building things people keep.',
              description: 'The on-screen counter reads 0/140',
            },
          },
        },
        ProfessionalInfoRequest: {
          type: 'object',
          properties: {
            jobTitle: { type: 'string', example: 'Product Designer' },
            company: { type: 'string', example: 'Arc Inc.' },
            industries: {
              type: 'array',
              items: { type: 'string' },
              maxItems: 5,
              description: 'Industry ids from /catalog/industries',
            },
            experienceBand: { type: 'string', enum: ['0-2', '3-5', '6-10', '10+'], example: '3-5' },
            skills: {
              type: 'array',
              items: { type: 'string' },
              example: ['UI Design', 'Figma', 'Prototyping'],
              description: 'Free text allowed — unknown values are recorded as custom skills',
            },
            portfolioUrl: { type: 'string', format: 'uri', example: 'https://dribbble.com/aman' },
          },
        },
        CountryList: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  code: { type: 'string', example: 'IN' },
                  name: { type: 'string', example: 'India' },
                  flagEmoji: { type: 'string', example: '🇮🇳' },
                  flagUrl: { type: 'string', nullable: true },
                  dialCode: { type: 'string', example: '+91' },
                },
              },
            },
          },
        },
        DocumentTypeList: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  countryCode: { type: 'string', example: 'IN' },
                  slug: { type: 'string', example: 'aadhaar' },
                  label: { type: 'string', example: 'Aadhaar Card' },
                  iconUrl: { type: 'string', nullable: true },
                  isMandatory: { type: 'boolean', example: true },
                  requiresBackSide: { type: 'boolean', example: true },
                },
              },
            },
          },
        },
        InterestCategoryList: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                minimumSelection: { type: 'integer', example: 1 },
                selectionLevel: {
                  type: 'string',
                  example: 'category',
                  description: 'Step 5 submits categories[].id.',
                },
                categories: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: {
                        type: 'string',
                        description: 'Submit this id to PUT /users/me/interests',
                      },
                      slug: { type: 'string', example: 'music' },
                      label: { type: 'string', example: 'Music' },
                      imageUrl: { type: 'string', nullable: true, description: 'Tile artwork' },
                      iconUrl: { type: 'string', nullable: true, description: 'Chip icon (SVG) for category filters' },
                      color: {
                        type: 'string',
                        nullable: true,
                        example: '#5B5BD6',
                        description: 'Tile tint on the Search screen\'s BROWSE BY CATEGORY. #RRGGBB, null until set.',
                      },
                      sortOrder: { type: 'integer', example: 1 },
                      isActive: { type: 'boolean', example: true },
                    },
                  },
                },
              },
            },
          },
        },
        InterestCatalog: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                minimumSelection: { type: 'integer', example: 1 },
                selectionLevel: {
                  type: 'string',
                  example: 'category',
                  description: 'Step 5 submits categories[].id, not the nested interest ids.',
                },
                categories: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: {
                        type: 'string',
                        description: 'Submit this id to PUT /users/me/interests',
                      },
                      slug: { type: 'string', example: 'music' },
                      label: { type: 'string', example: 'Music' },
                      imageUrl: { type: 'string', nullable: true, description: 'Tile artwork' },
                      iconUrl: { type: 'string', nullable: true, description: 'Chip icon (SVG) for category filters' },
                      interests: {
                        description:
                          'Reference data — read by the hotspot pickers, not selectable here.',
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string' },
                            slug: { type: 'string', example: 'hip-hop' },
                            label: { type: 'string', example: 'Hip-Hop' },
                            imageUrl: { type: 'string', nullable: true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        KycStatus: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                status: {
                  type: 'string',
                  enum: ['not_started', 'draft', 'pending', 'in_review', 'verified', 'rejected'],
                  example: 'pending',
                },
                rejectionReason: { type: 'string', nullable: true },
                documents: {
                  type: 'array',
                  description: 'Metadata only — the scan itself is never returned here',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      countryCode: { type: 'string', example: 'IN' },
                      documentType: { type: 'string', example: 'aadhaar' },
                      side: { type: 'string', enum: ['front', 'back'] },
                      mimeType: { type: 'string', example: 'image/jpeg' },
                      sizeBytes: { type: 'integer', example: 482113 },
                      status: { type: 'string', example: 'pending' },
                      submittedAt: { type: 'string', format: 'date-time', nullable: true },
                    },
                  },
                },
              },
            },
          },
        },
        ReorderRequest: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'sortOrder'],
                properties: {
                  id: { type: 'string' },
                  sortOrder: { type: 'integer' },
                },
              },
            },
          },
        },
        UsernameAvailability: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                username: { type: 'string', example: 'aman_sharma' },
                available: { type: 'boolean', example: false },
                suggestions: {
                  type: 'array',
                  items: { type: 'string' },
                  example: ['aman_sharma_', 'aman_sharma1', 'aman_sharma26'],
                  description: 'Empty when the requested username is available. Each ≤ 20 characters.',
                },
                isCurrent: { type: 'boolean', description: "It is the caller's own current username" },
                current: { type: 'string', nullable: true, description: "The caller's current username" },
                canChange: {
                  type: 'boolean',
                  description: 'Whether the caller may change their username now (30-day rule; always true mid-onboarding)',
                },
                nextChangeAt: { type: 'string', format: 'date-time', nullable: true },
                cooldownDays: { type: 'integer', example: 30 },
                maxLength: { type: 'integer', example: 20 },
              },
            },
          },
        },
        PersonCard: {
          type: 'object',
          description: 'A person row in search — GET /search and GET /users/search.',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', example: 'Rahul Mehta' },
            username: { type: 'string', example: 'rahul_m' },
            avatarUrl: { type: 'string', nullable: true },
            bio: { type: 'string' },
            visibility: { type: 'string', enum: ['public', 'private'] },
            identityVerified: { type: 'boolean' },
            jobTitle: { type: 'string', nullable: true },
            location: {
              type: 'object',
              nullable: true,
              properties: { city: { type: 'string' }, country: { type: 'string' } },
            },
            isOnline: { type: 'boolean' },
            connectionState: {
              type: 'string',
              enum: ['none', 'requested', 'awaiting_your_approval', 'connected'],
              description: 'The Connect button — same states as GET /users/{userId}/connect',
            },
            interests: {
              type: 'array',
              description: 'Step-5 interest categories, labels resolved — the "Sports, Music" line',
              items: {
                type: 'object',
                properties: { id: { type: 'string' }, label: { type: 'string', example: 'Sports' } },
              },
            },
          },
        },
        PersonCardPage: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { type: 'array', items: { $ref: '#/components/schemas/PersonCard' } },
            meta: { $ref: '#/components/schemas/Pagination' },
          },
        },
        SearchTab: {
          type: 'object',
          description:
            'One entry of the Search tab bar. Always four, in display order: all, hotspots, people, cards.',
          properties: {
            key: {
              type: 'string',
              enum: ['all', 'hotspots', 'people', 'cards'],
              description: 'Send back as `type`. Branch on this, never on the label.',
            },
            label: { type: 'string', example: 'Hotspots' },
            count: {
              type: 'integer',
              nullable: true,
              example: 3,
              description:
                'Total matches for the tab. `all` is hotspots + people. null on hotspots and all when hotspot-service did not answer.',
            },
            enabled: {
              type: 'boolean',
              description: 'false only on cards — the QR / Digital ID section is pending and type=cards is a 400.',
            },
            unavailable: {
              type: 'boolean',
              description: 'Present and true only on hotspots, when hotspot-service could not be reached',
            },
          },
          example: { key: 'hotspots', label: 'Hotspots', count: 3, enabled: true },
        },
        SearchPage: {
          type: 'object',
          description: 'GET /search with type=hotspots or type=people — one tab, paged.',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'array',
              description:
                'type=people: PersonCard rows. type=hotspots: hotspot cards exactly as GET /hotspots returns them.',
              items: { oneOf: [{ $ref: '#/components/schemas/PersonCard' }, { type: 'object' }] },
            },
            tabs: {
              type: 'array',
              description: 'The same tab bar as type=all, so the counts stay right after a tab switch.',
              items: { $ref: '#/components/schemas/SearchTab' },
            },
            meta: {
              allOf: [
                { $ref: '#/components/schemas/Pagination' },
                {
                  type: 'object',
                  properties: {
                    type: { type: 'string', enum: ['hotspots', 'people'] },
                    query: { type: 'string', example: 'football' },
                  },
                },
              ],
            },
          },
        },
        SearchAllResults: {
          type: 'object',
          description: 'GET /search with type=all — the All tab.',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'object',
              properties: {
                query: { type: 'string', example: 'football' },
                tabs: {
                  type: 'array',
                  description: 'The tab bar — all, hotspots, people, cards — with each count.',
                  items: { $ref: '#/components/schemas/SearchTab' },
                },
                hotspots: {
                  type: 'object',
                  properties: {
                    total: { type: 'integer', nullable: true, example: 3, description: 'null when unavailable' },
                    items: {
                      type: 'array',
                      description: 'Hotspot cards exactly as GET /hotspots returns them (hotspot-service schema Hotspot)',
                      items: { type: 'object' },
                    },
                    unavailable: {
                      type: 'boolean',
                      description: 'Present and true only when hotspot-service could not be reached',
                    },
                  },
                },
                people: {
                  type: 'object',
                  properties: {
                    total: { type: 'integer', example: 2 },
                    items: { type: 'array', items: { $ref: '#/components/schemas/PersonCard' } },
                  },
                },
              },
            },
            meta: { $ref: '#/components/schemas/Pagination' },
          },
        },
        RecentSearchList: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'For DELETE /search/recent/{id}' },
                  query: { type: 'string', example: 'Football match' },
                  searchedAt: { type: 'string', format: 'date-time' },
                },
              },
            },
          },
        },
        RecentSearchCleared: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { type: 'object', properties: { deleted: { type: 'integer', example: 4 } } },
          },
        },
        ProfileListResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: true },
            data: { type: 'array', items: { $ref: '#/components/schemas/Profile' } },
            meta: {
              type: 'object',
              properties: {
                page: { type: 'integer', example: 1 },
                limit: { type: 'integer', example: 20 },
                total: { type: 'integer', example: 42 },
                pages: { type: 'integer', example: 3 },
              },
            },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', example: 'ok' },
            service: { type: 'string', example: 'user-service' },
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
            message: { type: 'string' },
            code: {
              type: 'string',
              description:
                'Always present, in every service — switch on this, never on message. The specific reason when there is one (also kept in details.code where the thrower put it there); otherwise one from the status: BAD_REQUEST, VALIDATION_FAILED, AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED, ACCESS_TOKEN_INVALID, FORBIDDEN, NOT_FOUND, CONFLICT, DUPLICATE, INVALID_VALUE, INVALID_JSON, RATE_LIMITED, INTERNAL_ERROR, UPSTREAM_UNAVAILABLE, SERVICE_UNAVAILABLE.',
              example: 'USERNAME_CHANGE_COOLDOWN',
            },
            details: { type: 'object', nullable: true },
          },
        },
        ...ownProfileSchemas,
      },
    },
  },
  // Every route file except the admin one.
  apis: [
    routeFile('user.routes.js'),
    routeFile('onboarding.routes.js'),
    routeFile('catalog.routes.js'),
    routeFile('connection.routes.js'),
    routeFile('card.routes.js'),
    routeFile('kyc.routes.js'),
    routeFile('profileExtras.routes.js'),
    routeFile('search.routes.js'),
    routeFile('health.routes.js'),
    routeFile('block.routes.js'),
    routeFile('support.routes.js'),
    routeFile('internal.routes.js'),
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
      title: 'Waves User Service — Admin',
      version: '1.0.0',
      description:
        'Catalog administration and identity document review. Every route here needs ' +
        'an account with role `admin`; the app never calls any of them.\n\n' +
        'The API the app uses is a separate page: **/docs**.',
    },
    servers: swaggerSpec.servers,
    tags: [
      { name: 'Admin Catalog', description: 'CRUD over industries, skills, countries, documents and interests' },
      { name: 'Admin KYC', description: 'Identity document review queue' },
      { name: 'Admin Support', description: 'Help articles and the support ticket queue' },
    ],
    components: {
      securitySchemes: { adminAuth: swaggerSpec.components.securitySchemes.adminAuth },
      schemas: swaggerSpec.components.schemas,
    },
  },
  apis: [routeFile('admin.routes.js')],
});

const publicOptions = {
  explorer: true,
  customSiteTitle: 'Waves User Service Docs',
  // Keeps the Authorize token across reloads — without it every refresh means
  // pasting a JWT again, which is most of the friction in testing this by hand.
  swaggerOptions: { persistAuthorization: true },
};
const adminOptions = {
  explorer: true,
  customSiteTitle: 'Waves User Service Admin Docs',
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
