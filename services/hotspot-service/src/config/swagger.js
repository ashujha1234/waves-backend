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
 * catalog CMS and a moderation queue to do it — endpoints no client of theirs
 * will ever call. Admin is a different audience with a different token, so it
 * gets its own page:
 *
 *   /docs        the API the app uses
 *   /admin-docs  the catalog and moderation tools
 *
 * The split is by route file. `admin.routes.js` builds the admin spec, every
 * other route file builds the public one, so a new route file joins the right
 * page by where it lives rather than by anyone remembering to list it here.
 */
const routeFile = (name) => `${srcDir}/routes/${name}`;

const shared = {
  openapi: '3.0.3',
  servers: [
    { url: `http://localhost:${env.port}${env.apiPrefix}`, description: 'Direct (service port)' },
    { url: `http://localhost:3000${env.apiPrefix}`, description: 'Via API gateway' },
  ],
};

const bearerAuth = {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
  description:
    'Any signed-in account. Get one from POST /auth/login on auth-service and paste the accessToken here.',
};

const adminAuth = {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
  description:
    'An account with role "admin". Create one with POST /auth/admin, log in with it, and paste that accessToken here.',
};

/**
 * Schemas both pages need: the shared error envelope and the two catalog rows
 * that the app reads and the admin tools edit.
 */
const sharedSchemas = {
  /**
   * The pagination contract, identical in all four services.
   *
   * An over-ask **clamps** — asking for 500 gives you `maxLimit` — and
   * `requestedLimit` appears only when that happened, so a truncation is visible
   * instead of silent. A malformed value (`limit=abc`, `limit=2.5`,
   * `limit[$gt]=1`) is a 400, because that is a broken request rather than a
   * greedy one. A parameter this list cannot honour is refused rather than
   * ignored — every list here pages by offset.
   */
  Pagination: {
    type: 'object',
    description:
      'Present on every list response. An over-ask clamps to maxLimit and sets requestedLimit; ' +
      'a malformed limit or page is a 400. page/pages appear only on offset-paginated lists, ' +
      'and so do hasNext/hasPrev/nextUrl/prevUrl — follow nextUrl rather than building the ' +
      'next request by hand, and stop when it is null.',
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
      hasNext: { type: 'boolean', example: true, description: 'Offset-paginated lists only' },
      hasPrev: { type: 'boolean', example: false, description: 'Offset-paginated lists only' },
      nextUrl: {
        type: 'string',
        nullable: true,
        example: 'http://localhost:3000/api/v1/hotspots/me/hosting?phase=all&sort=soonest&page=2&limit=20',
        description:
          'The same request with page+1, carrying every filter that was sent. null on the last page. ' +
          'limit is rewritten to what was actually applied, so a clamped over-ask stays clamped.',
      },
      prevUrl: {
        type: 'string',
        nullable: true,
        example: null,
        description: 'The same request with page-1. null on page 1.',
      },
    },
  },
  /** `{ success, message }` — what an action with nothing to return answers with. */
  MessageResponse: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string' },
    },
  },
  Requirement: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      slug: { type: 'string', example: 'shin-guards' },
      label: { type: 'string', example: 'Shin guards' },
      iconUrl: {
        type: 'string',
        description:
          'Never null. Falls back to a shared grey placeholder until the real icon is uploaded, so the tile grid never renders blank squares.',
      },
      hasCustomIcon: {
        type: 'boolean',
        description: 'false means `iconUrl` is the placeholder, not artwork for this requirement.',
      },
      isUniversal: {
        type: 'boolean',
        description:
          'Applies to every activity — Water bottle. File these under a "Common" heading; they sort after the activity-specific tiles.',
      },
      isOptional: {
        type: 'boolean',
        description:
          'Suggested rather than needed, for the activity requested. Present only when `activityId` was sent — the same row can be optional for football and required for cricket, so there is no answer without an activity. Universal rows are always optional. Render these below the required tiles, or greyed.',
      },
      sortOrder: { type: 'integer' },
      isActive: { type: 'boolean' },
    },
  },
  Tag: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      slug: { type: 'string', example: 'casual-play' },
      label: { type: 'string', example: 'Casual play' },
      isCustom: {
        type: 'boolean',
        description:
          'false for the designed chips, which sort above organic tags in the public list however often those are used.',
      },
      usageCount: {
        type: 'integer',
        description: 'Hotspots carrying this tag. Counts hotspots, not saves — an edit does not re-count.',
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
        example: 'HOTSPOT_NOT_FINISHED',
        description:
          'Always present, in every service — switch on this, never on message. The specific reason when there is one (also kept in details.code where the thrower put it there); otherwise one from the status: BAD_REQUEST, VALIDATION_FAILED, AUTH_REQUIRED, ACCESS_TOKEN_EXPIRED, ACCESS_TOKEN_INVALID, FORBIDDEN, NOT_FOUND, CONFLICT, DUPLICATE, INVALID_VALUE, INVALID_JSON, RATE_LIMITED, INTERNAL_ERROR, UPSTREAM_UNAVAILABLE, SERVICE_UNAVAILABLE.',
      },
      message: { type: 'string' },
      details: { type: 'object', nullable: true },
    },
  },
};

const payoutAddress = {
  type: 'object',
  required: ['street1', 'street2', 'city', 'state', 'postalCode'],
  properties: {
    street1: { type: 'string', maxLength: 100, example: '12, MG Road' },
    street2: { type: 'string', minLength: 1, maxLength: 100, example: 'Near Metro Station', description: 'Required — Razorpay refuses the account without it.' },
    city: { type: 'string', example: 'Pune' },
    state: { type: 'string', example: 'DL', description: 'State code from GET /hotspots/me/payout-accounts/states (a full name is accepted too). Stored and returned as the code; Razorpay is sent the name upper-cased.' },
    postalCode: { type: 'string', pattern: '^\\d{6}$', example: '411001' },
  },
};

const payoutSettlementInput = {
  description:
    'Where payouts land — exactly one. **Bank only (UPI dropped from the design for now, 2026-09-27):** UPI answers 400 "UPI payouts are not available yet" until Razorpay enables VPA settlement on the merchant account (`RAZORPAY_UPI_SETTLEMENT_ENABLED=true`). UPI payouts are capped at ₹1,00,000 per transfer.',
  oneOf: [
    {
      type: 'object',
      title: 'Bank account',
      required: ['method', 'accountNumber', 'ifsc', 'beneficiaryName'],
      properties: {
        method: { type: 'string', enum: ['bank'] },
        accountNumber: { type: 'string', pattern: '^[A-Za-z0-9]{5,20}$', example: '50100123456789' },
        ifsc: { type: 'string', pattern: '^[A-Z]{4}0[A-Z0-9]{6}$', example: 'HDFC0001234' },
        beneficiaryName: { type: 'string', example: 'Rahul Sharma', description: 'Must match the name on PAN.' },
      },
    },
    {
      type: 'object',
      title: 'UPI ID',
      required: ['method', 'vpa', 'beneficiaryName'],
      properties: {
        method: { type: 'string', enum: ['upi'] },
        vpa: { type: 'string', example: 'rahul@okhdfcbank' },
        beneficiaryName: { type: 'string', example: 'Rahul Sharma' },
      },
    },
  ],
  discriminator: { propertyName: 'method' },
};

const publicSchemas = {
  PayoutAccountInput: {
    type: 'object',
    required: ['legalName', 'phone', 'pan', 'address', 'settlement', 'tncAccepted'],
    description:
      "The whole payout form, one Submit. Individual hosts only — business type, category and settlement defaults are fixed by the backend. PAN and account number go to Razorpay and are **not stored** here beyond the last four.",
    properties: {
      legalName: { type: 'string', minLength: 4, maxLength: 200, example: 'Rahul Sharma', description: 'Full name exactly as on PAN.' },
      email: { type: 'string', format: 'email', description: "Defaults to the signed-in account's email." },
      phone: { type: 'string', example: '+91 98765 43210', description: 'Any formatting; +91 or leading 0 dropped, sent as 10 digits.' },
      pan: { type: 'string', pattern: '^[A-Z]{3}P[A-Z]\\d{4}[A-Z]$', example: 'ABCPE1234F', description: 'Personal PAN — 4th character P.' },
      address: payoutAddress,
      settlement: payoutSettlementInput,
      makeDefault: { type: 'boolean', description: 'Second or third account: the "Make this my default account" toggle. The first account is always the default. Only an active account can be default: applied now only if the current default is not active; otherwise the account becomes default by itself on activation if the default then is still not active.' },
      tncAccepted: { type: 'boolean', enum: [true] },
    },
  },
  PayoutAccountUpdate: {
    type: 'object',
    minProperties: 1,
    description: 'Any of the fields — what Razorpay asked for in `requirements`, or a new bank / UPI ID.',
    properties: {
      legalName: { type: 'string', minLength: 4, maxLength: 200 },
      phone: { type: 'string' },
      pan: { type: 'string', pattern: '^[A-Z]{3}P[A-Z]\\d{4}[A-Z]$' },
      address: payoutAddress,
      settlement: payoutSettlementInput,
    },
  },
  PayoutAccountItem: {
    type: 'object',
    description: 'One payout account (one Razorpay Route linked account). Never a full PAN or account number — none is stored.',
    properties: {
      id: { type: 'string', example: '66f6b1c2e4a1f20012ab34cd', description: "Our id — send as a hotspot's `payoutAccountId`, and in the /payout-accounts/{id} paths." },
      status: {
        type: 'string',
        enum: ['incomplete', 'under_review', 'needs_clarification', 'activated', 'rejected', 'suspended'],
        description: [
          'incomplete — Setup not finished (see `issue`); resubmit the whole form.',
          'under_review — Verification in progress (badge Verifying).',
          'needs_clarification — Verification failed, needs a fix (badge Needs fix); PATCH the `issue.fields`.',
          'activated — Payouts are on (badge Verified).',
          'rejected — cannot be edited; add a different account (badge Rejected).',
          'suspended — contact support.',
        ].join(' '),
      },
      canReceivePayouts: { type: 'boolean', description: 'true only when activated.' },
      isDefault: { type: 'boolean', description: 'The Default tag. Hotspots that picked no account pay into it.' },
      provider: { type: 'string', example: 'razorpay' },
      accountId: { type: 'string', nullable: true, example: 'acc_Q1abcDEFghiJKL', description: "Razorpay's linked account id — for display and support only. Never send it in the /payout-accounts/{id} paths; use `id`." },
      step: { type: 'string', nullable: true, enum: ['account', 'stakeholder', 'product', 'configured', null] },
      legalName: { type: 'string', example: 'Anshul Sharma' },
      email: { type: 'string', example: 'anshul@gmail.com', description: "The host's own email (receipts). Razorpay may hold a +2 alias of it." },
      phone: { type: 'string', example: '9876543210' },
      panLast4: { type: 'string', example: '234F', description: 'Tax details row: "PAN ending 234F".' },
      address: {
        type: 'object',
        nullable: true,
        properties: {
          street1: { type: 'string' },
          street2: { type: 'string' },
          city: { type: 'string' },
          state: { type: 'string', example: 'DL', description: 'State code.' },
          stateName: { type: 'string', example: 'Delhi', description: 'Print "Delhi (DL)".' },
          postalCode: { type: 'string', example: '110085' },
          country: { type: 'string', example: 'IN' },
        },
      },
      settlement: { $ref: '#/components/schemas/PayoutSettlement' },
      pendingSettlement: {
        nullable: true,
        description: 'A new bank still verifying on an activated account — the "New bank verifying — payouts still go to ••••1625" banner. Null otherwise.',
        allOf: [{ $ref: '#/components/schemas/PayoutSettlement' }],
      },
      timeline: {
        type: 'array',
        description: 'Verification in progress: always 4 steps in order — submitted, kyc_check, bank_check, payouts_on.',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', enum: ['submitted', 'kyc_check', 'bank_check', 'payouts_on'] },
            label: { type: 'string', example: 'PAN and address check' },
            state: { type: 'string', enum: ['done', 'in_progress', 'next', 'failed'] },
            at: { type: 'string', format: 'date-time', nullable: true, description: 'When it happened, when known.' },
          },
        },
      },
      issue: {
        type: 'object',
        nullable: true,
        description: 'Verification Failed / Setup not finished. Null when nothing is wrong.',
        properties: {
          kind: { type: 'string', enum: ['needs_fix', 'rejected', 'suspended', 'incomplete', 'needs_support'], description: '`needs_support` — our team is finishing the setup (Razorpay already has the account, we lost its reply). Show title + message, no form, no button; `canResubmit` is false. A `payout_account_setup_resumed` notification arrives when the host can Continue setup.' },
          title: { type: 'string', example: "Bank details don't match" },
          message: { type: 'string', nullable: true, example: 'Entered bank details are incorrect, please share signatory personal account details' },
          fixStep: { type: 'string', nullable: true, enum: ['details', 'address', 'bank', null], description: 'The setup screen "Fix and resubmit" / "Continue setup" opens.' },
          fields: { type: 'array', items: { type: 'string' }, example: ['settlements.account_number'] },
          canResubmit: { type: 'boolean', description: 'false for rejected / suspended — show "Add a different account" and "Contact support". Also false for needs_support — show nothing to act on.' },
        },
      },
      requirements: {
        type: 'array',
        description: "Razorpay's raw list of what to fix — `issue` is the readable form.",
        items: {
          type: 'object',
          properties: {
            fieldReference: { type: 'string', example: 'settlements.account_number' },
            reasonCode: { type: 'string', example: 'needs_clarification' },
            description: { type: 'string' },
            status: { type: 'string', example: 'required' },
            resolutionUrl: { type: 'string', nullable: true },
          },
        },
      },
      lastError: { type: 'string', nullable: true, description: "Razorpay's sentence from the last failed Submit." },
      submittedAt: { type: 'string', format: 'date-time', nullable: true },
      activatedAt: { type: 'string', format: 'date-time', nullable: true },
      payoutDelayHours: { type: 'integer', example: 24, description: 'Money is released this long after the hotspot ends.' },
      usage: {
        type: 'object',
        description: 'Only on GET /hotspots/me/payout-accounts/{id} — the hotspots linked to this account. Information only; whether Remove is allowed is `canRemove`.',
        properties: {
          count: { type: 'integer', example: 1 },
          hotspots: { type: 'array', items: { $ref: '#/components/schemas/PayoutAccountUsage' } },
        },
      },
      canRemove: { type: 'boolean', example: false, description: 'Only on GET /hotspots/me/payout-accounts/{id}. false while a linked hotspot has not ended (or this is the default and other accounts exist) — disable Remove.' },
      removeBlockedReason: { type: 'string', nullable: true, example: "This account is linked to 2 hotspots that haven't ended yet — you can remove it once they end", description: 'Only on GET /{id}. Print under the disabled Remove; null when canRemove is true. Reasons: linked hotspot not ended, only active account, default with other accounts.' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },
  PayoutSettlement: {
    type: 'object',
    properties: {
      method: { type: 'string', enum: ['bank', 'upi'], example: 'bank' },
      beneficiaryName: { type: 'string', example: 'Anshul Sharma' },
      accountLast4: { type: 'string', nullable: true, example: '1625', description: 'Print ••••1625.' },
      ifsc: { type: 'string', nullable: true, example: 'HDFC0001234' },
      bankName: { type: 'string', nullable: true, example: 'HDFC Bank', description: 'From the IFSC lookup; null if it was down at submit.' },
      branch: { type: 'string', nullable: true, example: 'ROHINI SECTOR 9' },
      city: { type: 'string', nullable: true, example: 'NEW DELHI' },
      vpa: { type: 'string', nullable: true },
      requestedAt: { type: 'string', format: 'date-time', description: 'pendingSettlement only.' },
    },
  },
  PayoutAccountUsage: {
    type: 'object',
    properties: {
      hotspotId: { type: 'string' },
      name: { type: 'string', example: 'Board Game Night' },
      startsAt: { type: 'string', format: 'date-time', nullable: true },
      endsAt: { type: 'string', format: 'date-time', nullable: true },
      upcoming: { type: 'boolean', description: 'Published and not ended yet.' },
      paidSeats: { type: 'integer', example: 6 },
      onHold: { type: 'number', example: 3200, description: 'Rupees of this hotspot still held in this account.' },
      releaseAt: { type: 'string', format: 'date-time', nullable: true },
      canMove: { type: 'boolean', description: "true → the hotspot's payoutAccountId can be changed in hotspot edit. Informational — Remove no longer offers a move flow." },
      usesDefault: { type: 'boolean', description: 'The hotspot picked no account and follows the default.' },
    },
  },
  PayoutAccountResponse: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: 'Payout details submitted — Razorpay is verifying them' },
      data: { $ref: '#/components/schemas/PayoutAccountItem' },
    },
  },
  PayoutAccountList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          accounts: { type: 'array', items: { $ref: '#/components/schemas/PayoutAccountItem' } },
          defaultId: { type: 'string', nullable: true },
          count: { type: 'integer', example: 2 },
          max: { type: 'integer', example: 3 },
          canAddMore: { type: 'boolean', description: 'false → hide "Add another account".' },
          paidPublishing: {
            type: 'object',
            description: 'The paid-publish gate (REQUIRE_ACTIVE_PAYOUT_FOR_PAID). required false → anything goes (development). required true → a paid hotspot publishes only into an activated account; canPublishPaid false → Paid can only be saved as a draft.',
            properties: { required: { type: 'boolean', example: false }, canPublishPaid: { type: 'boolean', example: true } },
          },
          payoutDelayHours: { type: 'integer', example: 24 },
        },
      },
    },
  },
  IfscBranch: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          ifsc: { type: 'string', example: 'HDFC0001234' },
          bank: { type: 'string', example: 'HDFC Bank' },
          bankCode: { type: 'string', example: 'HDFC' },
          branch: { type: 'string', example: 'ROHINI SECTOR 9' },
          address: { type: 'string' },
          city: { type: 'string', example: 'NEW DELHI' },
          district: { type: 'string' },
          state: { type: 'string', example: 'DELHI' },
        },
      },
    },
  },
  RefundRetryResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: '2 refund(s) sent again' },
      data: {
        type: 'object',
        properties: {
          retried: { type: 'integer', example: 2 },
          sent: { type: 'integer', example: 2 },
          failed: { type: 'integer', example: 0 },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                userId: { type: 'string' },
                reference: { type: 'string', example: 'CHM-RF-8K2P4X' },
                sent: { type: 'boolean' },
                error: { type: 'string', nullable: true },
              },
            },
          },
        },
      },
    },
  },
  RefundResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: 'Refunded and removed' },
      data: {
        type: 'object',
        properties: {
          refunded: { type: 'boolean' },
          amount: { type: 'number', example: 125 },
        },
      },
    },
  },
  PayoutStatus: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          currency: { type: 'string', example: 'INR' },
          collected: { type: 'number', description: 'Everything captured, before refunds' },
          refunded: { type: 'number' },
          net: { type: 'number', description: 'What the host is actually owed' },
          payoutStatus: {
            type: 'string',
            enum: ['not_applicable', 'pending', 'settled'],
            description: "This service's own record, which a host settling in cash can mark by hand.",
          },
          settledAt: { type: 'string', format: 'date-time', nullable: true },
          hold: {
            type: 'object',
            description:
              "The host's share sits **on hold in their own linked account** until `endsAt` + `PAYOUT_DELAY_HOURS` (24h), then Razorpay releases it to their bank on its own. Read from the ledger, so it is right even while Razorpay is unreachable.",
            properties: {
              status: {
                type: 'string',
                enum: ['not_applicable', 'held', 'released'],
                description:
                  'not_applicable — nothing was transferred to a linked account (free hotspot, or the host had no activated payout account when people paid). held — before the release time. released — after it.',
              },
              releaseAt: {
                type: 'string',
                format: 'date-time',
                nullable: true,
                description: 'When the held share is released — the "Paid out on 26 Sep, 9:00 pm" line.',
              },
              amount: { type: 'number', description: 'Host share transferred and not reversed by a refund (major units).' },
              untransferred: {
                type: 'number',
                description:
                  'Captured with no linked account attached — held by the platform and settled by hand. Non-zero means the host paid in before finishing payout setup.',
              },
            },
          },
          provider: {
            type: 'object',
            description:
              "What Razorpay says. not_applicable until the host finishes onboarding; unknown if the provider is unreachable.",
            properties: {
              status: { type: 'string', enum: ['not_applicable', 'pending', 'settled', 'unknown'] },
              settledAt: { type: 'string', format: 'date-time', nullable: true },
            },
          },
        },
      },
    },
  },
  ApprovalResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: 'Approved — seat held until they pay' },
      data: {
        type: 'object',
        properties: {
          requestId: { type: 'string' },
          status: { type: 'string', example: 'approved' },
          participantStatus: {
            type: 'string',
            enum: ['reserved', 'going'],
            description:
              'reserved on a paid hotspot — the seat is held, not confirmed. going on a free one.',
          },
          holdExpiresAt: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description: 'When the held seat returns to the pool. Null on a free hotspot.',
          },
          amountDue: { type: 'number', example: 125 },
          spotsLeft: { type: 'integer' },
        },
      },
    },
  },
  PaymentIntent: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          paymentId: { type: 'string', description: "This service's ledger row, not the provider's" },
          provider: {
            type: 'string',
            enum: ['razorpay'],
            description: 'Always razorpay (INR) — the only provider.',
          },
          orderId: { type: 'string', description: 'Pass to the Razorpay SDK' },
          keyId: { type: 'string', description: 'Razorpay publishable key' },
          /**
           * Major units, not minor.
           *
           * The gateway payload carries the provider's minor-unit figure, but
           * `chargeLines` is spread over it afterwards and wins — see
           * `createPaymentIntent`. That is deliberate: these four lines are the
           * display copy under the Pay button, and the SDK is driven by
           * `orderId` / `clientSecret`, which already carry the real charge.
           * This field was documented as minor units and was not.
           */
          amount: {
            type: 'number',
            example: 200,
            description: 'The host\'s price, in major units — 200 is ₹200.00, not 20000.',
          },
          processingFee: {
            type: 'number',
            example: 4,
            description:
              'Added on top and shown to the attendee before they pay. Frozen onto the ledger row when the order is created, so a rate change between the sheet opening and the money arriving cannot move it.',
          },
          processingFeePercent: {
            type: 'number',
            example: 2,
            description:
              'The rate the fee came from, for the "incl. 2% fee" line. Do NOT re-derive processingFee from this — round independently and the breakdown stops adding up to the amount the payment sheet is about to take.',
          },
          total: {
            type: 'number',
            example: 204,
            description: 'amount + processingFee. What actually leaves the attendee\'s account.',
          },
          currency: { type: 'string', example: 'INR' },
          expiresAt: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description: 'The hold deadline. Paying after this fails — the seat has gone.',
          },
        },
      },
    },
  },
  PaymentStatus: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          participantStatus: {
            type: 'string',
            enum: ['reserved', 'going', 'expired', 'waitlist', 'left'],
            description: 'The answer that matters. going means confirmed.',
          },
          paymentStatus: { type: 'string', enum: ['not_required', 'pending', 'paid', 'refunded'] },
          amount: { type: 'number', example: 200, description: 'The host’s price.' },
          processingFee: { type: 'number', example: 4 },
          processingFeePercent: { type: 'number', example: 2 },
          total: {
            type: 'number',
            example: 204,
            description: 'Price plus fee — what the sheet charged. Read from the ledger row, which froze the rate at order time.',
          },
          currency: { type: 'string' },
          holdExpiresAt: { type: 'string', format: 'date-time', nullable: true },
          holdSecondsRemaining: {
            type: 'integer',
            nullable: true,
            example: 15120,
            description:
              'Seconds left, off the server’s clock. Polled while the provider’s sheet is open and the clock keeps running behind it. Null once the seat is no longer `reserved`.',
          },
          holdMinutes: { type: 'integer', example: 360, description: 'The pay window in minutes — 30 on a seat offered off the waitlist (WAITLIST_OFFER_MINUTES), else PAYMENT_HOLD_HOURS × 60. Prefer it: holdHours can be 0.5.' },
          holdHours: {
            type: 'number',
            example: 6,
            description: 'The "Complete payment within 6 hours" figure. Configuration, so the copy cannot go stale.',
          },
          settledAt: { type: 'string', format: 'date-time', nullable: true },
          method: {
            type: 'string',
            nullable: true,
            enum: ['upi', 'card', 'netbanking', 'wallet', 'emi', 'bank_transfer', 'manual', 'other', null],
            description: 'The rail, for the receipt line. Null until the payment is captured.',
          },
          ledgerStatus: {
            type: 'string',
            nullable: true,
            enum: ['created', 'captured', 'failed', 'refunded', null],
          },
          failureReason: { type: 'string', nullable: true },
          passReady: {
            type: 'boolean',
            description:
              'Whether the entry pass can be fetched. Read this rather than inferring from `paymentStatus`, which flips to `paid` a moment before the seat is confirmed.',
          },
        },
      },
    },
  },
  InviteList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            inviteId: { type: 'string' },
            invitedBy: { type: 'string', description: 'userId of the host who sent it' },
            invitedAt: { type: 'string', format: 'date-time' },
            bypassesApproval: {
              type: 'boolean',
              description:
                'true when the hotspot is approval-mode. Accepting still goes straight in, so the button reads "Accept", never "Request to Join".',
            },
            hotspot: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string', example: 'Sunday Football Match' },
                slug: { type: 'string' },
                startsAt: { type: 'string', format: 'date-time' },
                spotsLeft: { type: 'integer' },
                pricing: {
                  type: 'object',
                  description: 'What accepting will cost, so the card can say so before it is tapped.',
                  properties: {
                    mode: { type: 'string', enum: ['free', 'paid'] },
                    amount: { type: 'number', example: 125 },
                    currency: { type: 'string', example: 'INR' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  InviteAccepted: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: 'Joined' },
      data: {
        type: 'object',
        properties: {
          hotspotId: { type: 'string' },
          state: { type: 'string', example: 'going' },
          spotsLeft: { type: 'integer' },
          payment: {
            type: 'object',
            description:
              'Accepting is not paying. On a paid hotspot this comes back `pending` with the amount owed.',
            properties: {
              status: { type: 'string', enum: ['not_required', 'pending'] },
              amount: { type: 'number', example: 125 },
              currency: { type: 'string', example: 'INR' },
            },
          },
        },
      },
    },
  },
  TagList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/Tag' } },
    },
  },
  RequirementList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/Requirement' } },
    },
  },
  RecommendedHotspots: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          allOf: [{ $ref: '#/components/schemas/Hotspot' }],
          description: 'A hotspot plus the reason it was recommended',
        },
      },
      meta: {
        allOf: [
          { $ref: '#/components/schemas/Pagination' },
          {
            type: 'object',
            properties: {
              nextCursor: {
                type: 'string',
                nullable: true,
                example: 'eyJwIjoibSIsInYiOltmYWxzZSwwLjQ3LCIyMDI2LTExLTE4VDA1OjUzOjAwLjAwMFoiLCI2YWY2YTVlNzM3YmYzNWMzMjRkNzdiNmIiXX0',
                description: 'Send back as `cursor` for the next page. Null on the last page. No page/pages/nextUrl on this list.',
              },
              hasNext: { type: 'boolean', example: true },
              sort: { type: 'string', enum: ['recommended', 'soonest', 'popular', 'price_asc'] },
              matchedByInterest: {
                type: 'integer',
                description: 'How many on **this page** came from the viewer\'s own interest categories',
              },
              filledIn: {
                type: 'integer',
                description: 'How many on **this page** were topped up from what is popular nearby',
              },
              interestCategories: {
                type: 'integer',
                description: 'How many categories the viewer has picked. 0 means the category pass was skipped.',
              },
              windowDays: { type: 'integer', example: 30 },
            },
          },
        ],
        description:
          '`total` counts every page: interest matches first, then the top-up. Infinite scroll keeps going while `hasNext` is true, either by following `nextUrl` or by asking for `page + 1`.',
      },
    },
  },
  /**
   * Every field a hotspot can carry, with **nothing marked required**.
   *
   * The required list lives on the wrappers below, not here, because `allOf`
   * *unions* the required arrays of its members. Referencing a schema that
   * already declares seven required fields and adding `required: [name]` beside
   * it does not narrow anything — it produces all seven, which is how the draft
   * endpoint came to document six fields it happily accepts without.
   */
  HotspotFields: {
    type: 'object',
    properties: {
      name: { type: 'string', example: 'Sunday Football Match', maxLength: 120 },
      heading: {
        type: 'string',
        maxLength: 120,
        nullable: true,
        example: 'A good game, better company',
        description:
          'The bold line above the description on the detail screen. Its own field rather than the first sentence of `description`, because the screen sets the two differently — this is the pitch, in a heavier weight, and the paragraph beneath is the detail. Splitting the description on its first full stop instead would break the moment somebody opened with "Meet at 10 a.m. sharp". Send `null` to clear it.',
      },
      description: {
        type: 'string',
        maxLength: 2000,
        example: 'An easy-going 5-a-side match for anyone who wants a run around.',
      },
      categoryId: {
        type: 'string',
        description: 'InterestCategory id from user-service GET /catalog/interests',
      },
      activityId: {
        type: 'string',
        description: 'Interest id, must belong to the category above',
      },
      requirementIds: {
        type: 'array',
        maxItems: 12,
        items: { type: 'string' },
        description:
          'Requirement ids from GET /catalog/requirements?activityId=… — each must be valid for the activity above, or the write is rejected with 400. Re-fetch and clear the selection whenever the activity changes.',
      },
      tags: {
        type: 'array',
        maxItems: 10,
        items: { type: 'string', maxLength: 40 },
        example: ['All levels', 'Casual play', 'Bring a friend'],
        description:
          'Free text — chips picked from GET /catalog/tags and anything typed into "+ Add tag", mixed together. Each is checked for shape (no links, emails, phone numbers; 2–40 characters, at most 5 words) and against a wordlist; a failure rejects the whole write with 400 naming the offending tag. A tag an admin has rejected is refused outright. Accepted tags go onto this hotspot immediately but are NOT suggested to other hosts until approved.',
      },
      date: {
        type: 'string',
        pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        example: '2026-08-24',
        description:
          'The Date control, as YYYY-MM-DD. Sent with startTime and endTime — all three or none; the server combines them into the startsAt / endsAt every response carries. startsAt and endsAt are no longer accepted on the way in — sending them sets nothing.',
      },
      startTime: {
        type: 'string',
        example: '10:00AM',
        description:
          'The Start time control. 12-hour ("10:00AM", "10:00 am") or 24-hour ("22:00") — both are accepted, so send whatever the picker produces.',
      },
      endTime: {
        type: 'string',
        example: '12:00PM',
        description:
          'The End time control, same formats as startTime. An end earlier than the start means the hotspot runs past midnight and is placed on the next day — 10:00PM to 1:00AM is a three-hour hotspot. An end equal to the start is rejected.',
      },
      timezone: {
        type: 'string',
        example: 'Asia/Kolkata',
        description:
          'Optional IANA name the date and times are read in. Omitted, the server uses HOTSPOT_DEFAULT_TIMEZONE (Asia/Kolkata). Send the device zone if the host may be creating a hotspot from another country.',
      },
      location: {
        type: 'object',
        required: ['name', 'lat', 'lng'],
        properties: {
          name: { type: 'string', example: 'Aryan stadium' },
          addressNote: { type: 'string', example: 'Pitch 3' },
          city: { type: 'string', example: 'Mumbai' },
          lat: { type: 'number', example: 19.076 },
          lng: { type: 'number', example: 72.8777 },
          locationType: {
            type: 'string',
            enum: ['public_place', 'paid_venue'],
            default: 'public_place',
          },
        },
      },
      maxSpots: { type: 'integer', minimum: 2, example: 16 },
      teamSize: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        nullable: true,
        example: 8,
        description:
          'The "8 per team" hint under Max Spots. Optional — most activities have no teams. `maxSpots` must divide by it exactly, or the write is rejected with 400: "8 per team" on fourteen spots would print a lie under the counter. Send `null` to clear it — in multipart, where a real null cannot travel, send `""` or `"null"`. The response returns the derived `teamCount`.',
      },
      arriveMinutesEarly: {
        type: 'integer',
        minimum: 0,
        maximum: 240,
        default: 10,
        example: 10,
        description:
          '"Please arrive 10 minutes early", under the time on the detail screen. A field rather than fixed copy because the number is a fact about the venue: a turf booked to the minute needs ten, a park bench needs none. `0` hides the line.',
      },
      visibility: {
        type: 'string',
        enum: ['public', 'connections_only', 'private'],
        default: 'public',
        description:
          'The Visibility control. **Not the same question as the join policy** — this decides who can *see* the hotspot; the policy decides what happens when they tap the button, and every mode is still approval-gated. `connections_only` drops it from every feed and recommendation for anyone not connected to the host, and makes GET /hotspots/{id}, GET /hotspots/by-slug/{slug} and the join and request endpoints answer **404** for them — the share link is otherwise the leak. `private` is the same 404 behaviour with no connection exception at all: only the host and people already on the hotspot may open it, reachable only by invite. People already on the hotspot keep access whether or not the connection still stands.',
      },
      pricing: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['free', 'paid'], default: 'free' },
          currency: { type: 'string', example: 'INR' },
          totalCost: { type: 'number', example: 2000 },
        },
        description: 'splitPerPerson is computed, not supplied',
      },
      payoutAccountId: {
        type: 'string',
        nullable: true,
        example: '66f6b1c2e4a1f20012ab34cd',
        description:
          'Create Hotspot → "Where should the money go?": an `id` from GET /hotspots/me/payout-accounts. Omit or `null` = the host\'s default account. Accepted on create, draft, PATCH and duplicate; 400 if the account is not the host\'s, removed, rejected or suspended. A still-verifying account is allowed — its share waits until it is verified. Returned to the host only. PATCH it to move a hotspot off an account before removing that account. Paid hotspots only: on a free hotspot it is ignored (no check) and stored as null, and editing a paid hotspot to free clears it.',
      },
      hostNote: {
        type: 'string',
        maxLength: 280,
        example: 'Keeping it friendly and low-pressure. New faces always welcome!',
      },
    },
  },

  /**
   * Publishing straight away — everything the hotspot needs to go live.
   *
   * The `example` is here rather than on the route because three endpoints share
   * these fields, and Swagger UI prefills "Try it out" from the schema. Without
   * it every one of them opened with an empty box and had to be typed by hand.
   *
   * `categoryId` and `activityId` are the one pair that cannot be a fixed
   * example — they are real ids from user-service and differ per database. The
   * description says where to get them; everything else can be sent as-is.
   */
  CreateHotspotRequest: {
    allOf: [
      { $ref: '#/components/schemas/HotspotFields' },
      {
        type: 'object',
        required: ['name', 'categoryId', 'activityId', 'date', 'startTime', 'endTime', 'location', 'maxSpots'],
      },
    ],
    example: {
      name: 'Sunday Football Match',
      heading: 'A good game, better company',
      description:
        'An easy-going 5-a-side match for anyone who wants a run around, a few laughs, and to meet new people. All experience levels welcome.',
      categoryId: 'PASTE_A_CATEGORY_ID_FROM_/catalog/interest-categories',
      activityId: 'PASTE_AN_ACTIVITY_ID_FROM_/catalog/interests?categoryId=…',
      requirementIds: [],
      tags: ['All levels', 'Casual play', 'Bring a friend'],
      date: '2026-09-20',
      startTime: '10:00AM',
      endTime: '12:00PM',
      location: {
        name: 'Aryan stadium',
        addressNote: 'Pitch 3',
        city: 'Mumbai',
        lat: 19.076,
        lng: 72.8777,
        locationType: 'paid_venue',
      },
      maxSpots: 16,
      teamSize: 8,
      arriveMinutesEarly: 10,
      visibility: 'public',
      pricing: { mode: 'paid', currency: 'INR', totalCost: 2000 },
      hostNote: 'Keeping it friendly and low-pressure. New faces always welcome!',
    },
  },

  /**
   * Parking a half-filled form. **Only `name` is required** — the whole point of
   * a draft is that the rest has not been decided yet, and the response's
   * `missingForPublish` lists what is still outstanding.
   */
  DraftHotspotRequest: {
    allOf: [
      { $ref: '#/components/schemas/HotspotFields' },
      { type: 'object', required: ['name'] },
    ],
    // Deliberately thin. A draft exists because the rest is not decided yet, and
    // an example that filled every field would demonstrate the wrong thing.
    example: {
      name: 'Sunday run club',
      heading: 'Easy pace, good company',
    },
  },

  /** Editing. Every field optional; at least one must be sent. */
  UpdateHotspotRequest: {
    allOf: [
      { $ref: '#/components/schemas/HotspotFields' },
      {
        type: 'object',
        minProperties: 1,
        properties: { isFeatured: { type: 'boolean', description: 'Admin only.' } },
      },
    ],
    /**
     * A small edit, not the whole object.
     *
     * An example listing every field would invite a client to PATCH all of them
     * on every save, and two of those fields have side effects worth avoiding by
     * accident: changing `activityId` re-resolves the requirements, and changing
     * `name` or the date re-slugs a published hotspot (share links use the id, so they survive).
     */
    example: {
      heading: 'A good game, better company',
      arriveMinutesEarly: 15,
      maxSpots: 20,
    },
  },

  Hotspot: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string', example: 'Football match' },
      heading: {
        type: 'string',
        nullable: true,
        example: 'A good game, better company',
        description: 'The bold line above the description. Null when the host left it blank.',
      },
      description: { type: 'string' },
      coverUrl: { type: 'string', nullable: true },
      category: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          slug: { type: 'string', example: 'sports' },
          label: { type: 'string', example: 'Sports' },
        },
      },
      activity: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          slug: { type: 'string', example: 'football' },
          label: { type: 'string', example: 'Football' },
          imageUrl: { type: 'string', nullable: true },
        },
      },
      requirements: {
        type: 'array',
        description:
          'What to bring. Frozen at write time against this hotspot\'s activity, so a later catalog edit does not rewrite a kit list people have already read.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            slug: { type: 'string', example: 'shin-guards' },
            label: { type: 'string', example: 'Shin guards' },
            iconUrl: {
              type: 'string',
              description: 'Never null — the shared placeholder until real artwork is uploaded.',
            },
            isOptional: {
              type: 'boolean',
              description: 'Suggested rather than needed. Render as "Optional: gloves" beside the required kit.',
            },
          },
        },
      },
      tags: { type: 'array', items: { type: 'string' } },
      startsAt: { type: 'string', format: 'date-time' },
      endsAt: { type: 'string', format: 'date-time' },
      location: {
        type: 'object',
        properties: {
          name: { type: 'string', example: 'Aryan stadium' },
          addressNote: { type: 'string', example: 'Pitch 3' },
          city: { type: 'string', example: 'Mumbai' },
          lat: { type: 'number' },
          lng: { type: 'number' },
          locationType: { type: 'string', enum: ['public_place', 'paid_venue'] },
        },
      },
      maxSpots: {
        type: 'integer',
        example: 16,
        description:
          'Places for other people. The host is **not** counted among them and holds no participant row on their own hotspot, so a new hotspot starts at joinedCount 0 and totalCost divides evenly across the spots that are actually sold.',
      },
      joinedCount: { type: 'integer', example: 10 },
      spotsLeft: { type: 'integer', example: 6, description: 'maxSpots - joinedCount' },
      isFull: { type: 'boolean' },
      hasStarted: { type: 'boolean' },
      distanceKm: {
        type: 'number',
        nullable: true,
        example: 1.2,
        description: 'Present only when lat/lng were supplied',
      },
      pricing: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['free', 'paid'] },
          currency: { type: 'string', example: 'INR' },
          totalCost: { type: 'number', example: 2000 },
          splitPerPerson: { type: 'number', example: 125 },
        },
      },
      isFeatured: { type: 'boolean' },
      status: {
        type: 'string',
        enum: ['draft', 'published', 'cancelled', 'completed'],
      },
      cancellation: {
        type: 'object',
        nullable: true,
        description:
          '**Absent unless the hotspot is cancelled** — dropped entirely rather than sent null-filled, so a card does not have to test six fields to decide whether to draw the strip. Carries the "Refunds processing · within 24h" and "₹196 refunded per person" lines.',
        allOf: [{ $ref: '#/components/schemas/Cancellation' }],
        properties: {
          refundsSettleBy: {
            type: 'string',
            format: 'date-time',
            description: '`cancelledAt` plus `refundProcessingHours`.',
          },
          refundsProcessing: {
            type: 'boolean',
            description:
              'Whether that window is still open. Derived rather than stored — the refunds were all requested at cancellation time, so what is outstanding is the provider’s settlement, and a stored flag would need a job to turn it off.',
          },
        },
      },
      host: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          displayName: { type: 'string', example: 'Riya Sharma' },
          username: { type: 'string' },
          avatarUrl: { type: 'string', nullable: true },
          note: {
            type: 'string',
            nullable: true,
            example: 'Keeping it friendly and low-pressure.',
          },
          identityVerified: {
            type: 'boolean',
            description: 'The ✓ on "Verified host". Comes from user-service KYC.',
          },
          hostedCount: {
            type: 'integer',
            example: 12,
            description:
              'The "12 hotspots" half of "Verified host · 12 hotspots". Published and completed only, drafts and archived excluded — the number is a claim about what this person has actually run. **Detail endpoint only**: counting it per card in a twenty-item listing would be twenty queries to draw one screen.',
          },
          messaging: {
            type: 'object',
            nullable: true,
            description:
              "**Detail endpoint only.** Can the viewer message the host — drives the host card's chat icon. Same rule chat-service enforces on POST /conversations/direct. Null when the viewer is the host, or when user-service could not answer (keep the plain icon).",
            properties: {
              canMessage: { type: 'boolean', example: false },
              messagesFrom: { type: 'string', enum: ['everyone', 'connections', 'nobody'], example: 'connections' },
              connectionState: {
                type: 'string',
                enum: ['none', 'requested', 'awaiting_your_approval', 'connected'],
                example: 'none',
                description: "From the viewer's side. Offer \"Send connection request\" on none, \"Requested\" on requested, \"Accept\" on awaiting_your_approval.",
              },
              connectionRequestId: {
                type: 'string',
                nullable: true,
                description: 'For POST /users/me/connections/requests/{id}/accept — only when awaiting_your_approval',
              },
              asRequest: {
                type: 'boolean',
                description: "canMessage but not connected: the message lands in the host's Requests (\"Message will be sent as a request\")",
              },
            },
          },
        },
      },
      avatars: {
        type: 'array',
        maxItems: 3,
        description:
          'The face pile on a card — three people, beside `joinedCount` for the "+16 joined" label. **Listing endpoints only** (`/hotspots`, `/hotspots/recommended`); the detail response has the fuller `participants` instead. Two fields rather than one because shipping the 20-strong stack for every card on the home screen would be eighty objects to draw twelve faces. Read from the snapshot on each participant row, so it costs no call to user-service.',
        items: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', nullable: true },
            username: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
          },
        },
      },
      participants: {
        type: 'array',
        description: 'Avatar stack, up to 20. Detail endpoint only — see `avatars` for cards.',
        items: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
            role: { type: 'string', enum: ['host', 'member'] },
            displayName: { type: 'string', nullable: true },
            username: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
            joinedAt: { type: 'string', format: 'date-time' },
          },
        },
      },
      isJoined: {
        type: 'boolean',
        description:
          'True only when the viewer is confirmed — a held seat does not count. It answers "definitely coming", so read `requestState` for anything finer.',
      },
      isSaved: { type: 'boolean' },

      /**
       * The one field the detail screen's primary button needs. Documented at
       * length because getting it wrong is the difference between a working
       * screen and one that offers a place somebody no longer has.
       */
      requestState: {
        type: 'string',
        enum: ['none', 'requested', 'reserved', 'going', 'waitlisted', 'expired', 'declined', 'withdrawn'],
        description: [
          'Drives the primary button on the detail screen, on its own. Present on GET /hotspots/{id} only.',
          '',
          '- `none` — never asked, or they left and may start over. Button: **Request to Join**.',
          '- `requested` — waiting on the host. Button disabled, with a Withdraw link (DELETE /hotspots/{id}/requests).',
          '- `reserved` — approved, seat held, money owed. Button: **Pay** — see `myHold` for the amount and deadline.',
          '- `going` — confirmed. Nothing to tap; offer Leave as a secondary action.',
          '- `waitlisted` — the host approved but the hotspot was full, so they are queued. Button: **View waitlist** — see `myWaitlist` for position and people ahead.',
          '- `expired` — their hold ran out and the seat went back to the pool. They are **not** in and **may ask again**; say why, or the screen looks like it forgot them.',
          '- `declined` — the host said no. The only terminal state: a re-request answers 409.',
          '- `withdrawn` — they pulled out before a decision. They may ask again.',
        ].join('\n'),
      },
      myHold: {
        type: 'object',
        nullable: true,
        description:
          "The viewer's own held seat, so \"Pay ₹125 — 4 hours left\" needs no second call. Null unless `requestState` is `reserved`.",
        properties: {
          expiresAt: { type: 'string', format: 'date-time' },
          amount: { type: 'number', example: 125 },
          currency: { type: 'string', example: 'INR' },
          holdMinutes: { type: 'integer', example: 360, description: 'The pay window in minutes — 30 on a seat offered off the waitlist (WAITLIST_OFFER_MINUTES), else PAYMENT_HOLD_HOURS × 60. Prefer it: holdHours can be 0.5.' },
          holdHours: {
            type: 'number',
            example: 24,
            description:
              'The policy line — "Pay within 24 hours or your spot is released to the waitlist". Sent rather than hard-coded on the client, because the window is configuration and the copy would go stale the first time it was tuned.',
          },
        },
      },
      myRequest: {
        type: 'object',
        nullable: true,
        description:
          'The two timestamps the Request Status timeline prints. Here as well as on GET /hotspots/{id}/requests/me because the viewer arrives from the approval notification, and a screen showing "Requested" with the timeline one fetch behind flickers through the wrong state before settling. Detail endpoint only; null when they have never asked.',
        properties: {
          status: { type: 'string', enum: ['pending', 'approved', 'declined', 'withdrawn', 'expired'] },
          requestedAt: { type: 'string', format: 'date-time', example: '2026-08-12T08:40:00.000Z' },
          decidedAt: { type: 'string', format: 'date-time', nullable: true },
          decidedBy: {
            type: 'object',
            nullable: true,
            description: 'Who acted — "Rahul approved your request · 2h ago".',
            properties: {
              userId: { type: 'string' },
              displayName: { type: 'string', nullable: true },
            },
          },
        },
      },
      myPass: {
        type: 'object',
        nullable: true,
        description:
          'Whether there is an entry pass to show, and **nothing more**. The code and the QR are deliberately absent: this response is readable by anyone who can see the hotspot and is cached by clients, and a credential does not belong in it. GET /hotspots/{id}/pass is the one place the code is served.',
        properties: {
          status: {
            type: 'string',
            enum: ['none', 'awaiting_payment', 'pending', 'active', 'used', 'void'],
          },
          usedAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      timing: {
        type: 'object',
        description: [
          'The eyebrow above the date. **Purely a message** — it exists so somebody remembers to',
          'put the hotspot in their own calendar. Nothing is tappable and no flow hangs off it.',
          '',
          'Two states, answered by two different kinds of question, which is why this is an object',
          'and not a boolean:',
          '',
          '- `startsSoon` is a **duration** — starting inside the configured window (48h by',
          '  default). The server answers this correctly for everyone.',
          '- `startsToday` is a **calendar boundary**, and calendar days belong to the reader. A',
          '  hotspot at 00:30 in Mumbai is today for a Mumbai reader and still yesterday in UTC.',
          '  Send `?tz=Asia/Kolkata` (an IANA name) and it is resolved server-side; without it you',
          '  get **`null`, not `false`**, so you can tell "not computed" from "not today" and',
          '  upgrade the label yourself from `startsAt`. Guessing UTC would be wrong for most',
          '  readers rather than merely unhelpful. An unrecognised timezone is ignored, not an error.',
          '',
          '`label` is `"STARTS TODAY"` when today is known and true, `"STARTS SOON"` when only the',
          'window matched, and `null` otherwise — today outranks soon, since on the day itself the',
          'more specific line is the one worth printing.',
        ].join('\n'),
        properties: {
          startsSoon: { type: 'boolean' },
          startsToday: { type: 'boolean', nullable: true },
          label: {
            type: 'string',
            nullable: true,
            enum: ['STARTS TODAY', 'STARTS SOON', null],
          },
        },
      },
      teamCount: {
        type: 'integer',
        nullable: true,
        example: 2,
        description: '"2 teams of 8". Derived from maxSpots / teamSize; null when no team size is set.',
      },
      visibility: { type: 'string', enum: ['public', 'connections_only', 'private'] },
      joinPolicy: {
        type: 'object',
        description:
          'Not the same question as `visibility` — that decides who can *see* the hotspot; this decides what happens when someone who can see it taps the button. Screen 88 "Close Entries?" is the only way `closed` changes.',
        properties: {
          mode: {
            type: 'string',
            enum: ['approval'],
            description: 'Always "approval" — every hotspot is approval-gated, there is no open-join mode.',
          },
          closed: {
            type: 'boolean',
            description:
              'The host has stopped taking new requests. `POST /hotspots/{id}/requests` answers 409 while this is true; it does not touch anyone already confirmed or already pending — see `PATCH /hotspots/{id}/join-policy`.',
          },
          pendingRequestCount: {
            type: 'integer',
            description: 'Requests still waiting on a decision. Unaffected by closing — closing stops new asks, not existing ones.',
          },
        },
      },
      arriveMinutesEarly: { type: 'integer', example: 10 },
      directions: {
        type: 'object',
        nullable: true,
        description:
          'The "Get directions" button, resolved server-side. Three links because three platforms, and the shape of each was previously being rediscovered per client — including once with the lat/lng order swapped, which is a silent failure that sends somebody to the middle of the Atlantic. Null on a hotspot with no coordinates yet.',
        properties: {
          lat: { type: 'number' },
          lng: { type: 'number' },
          label: { type: 'string', nullable: true, example: 'Aryan stadium, Mumbai' },
          googleMapsUrl: { type: 'string' },
          appleMapsUrl: { type: 'string' },
          geoUri: { type: 'string', example: 'geo:19.076,72.8777?q=19.076,72.8777(Aryan%20stadium)' },
        },
      },
      paidCount: {
        type: 'integer',
        description: 'Participants who have actually paid, or free-hotspot attendees.',
      },
      reservedCount: {
        type: 'integer',
        description:
          'Seats held but unpaid. `spotsLeft` counts these as taken — a held seat is a taken seat — but "16 / 16 full" is a lie without this split.',
      },
      editLocks: { $ref: '#/components/schemas/EditLocks' },
      isHidden: {
        type: 'boolean',
        description: 'Host view only. Hidden from the public profile (Settings → Hidden hotspots).',
      },
      canHide: {
        type: 'boolean',
        description: 'Host view only. Offer "Hide from profile" in the card ⋯ menu — true on a past or cancelled hotspot that is not hidden.',
      },
    },
  },
  EditLocks: {
    type: 'object',
    description:
      'Host view only (GET /hotspots/{id} as host, /hotspots/me/hosting cards, PATCH response). Which Edit Hotspot fields to grey out. ' +
      'Locked once joinedCount > 0 (held seats count) or a captured payment is still held; drafts never. ' +
      'While locked, PATCH changing pricing, date/time (date/startTime/endTime) or location answers 409 HOTSPOT_FIELDS_LOCKED. ' +
      'Title, heading, description, cover, maxSpots (not below joinedCount — the per-person price is kept and totalCost follows), visibility, tags, requirements, teamSize, hostNote stay editable.',
    properties: {
      locked: { type: 'boolean', example: true },
      lockedFields: {
        type: 'array',
        items: { type: 'string', enum: ['pricing', 'schedule', 'location'] },
        example: ['pricing', 'schedule', 'location'],
        description: 'Empty when not locked.',
      },
      reason: {
        type: 'string',
        nullable: true,
        example: '12 people have already joined, so the price, date & time and location can no longer be changed. Cancel the hotspot and duplicate it for a bigger change.',
      },
      joinedCount: { type: 'integer', example: 12 },
    },
  },
  HotspotLockedError: {
    allOf: [{ $ref: '#/components/schemas/ErrorResponse' }],
    type: 'object',
    properties: {
      details: {
        type: 'object',
        properties: {
          code: { type: 'string', enum: ['HOTSPOT_FIELDS_LOCKED'] },
          lockedFields: {
            type: 'array',
            items: { type: 'string', enum: ['pricing', 'schedule', 'location'] },
            description: 'Only the groups this request actually tried to change (values compared, unchanged ones pass).',
          },
          joinedCount: { type: 'integer', example: 12 },
        },
      },
    },
  },
  CheckInRefused: {
    allOf: [{ $ref: '#/components/schemas/ErrorResponse' }],
    type: 'object',
    description:
      'A check-in that was refused. Switch on `details.reason`, never on the message. `check_in_not_open` and `check_in_closed` carry `opensAt` and `closesAt`: check-in runs from 2 hours before `startsAt` (HOTSPOT_CHECK_IN_OPENS_HOURS) until `endsAt`.',
    properties: {
      details: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            enum: [
              'check_in_not_open',
              'check_in_closed',
              'on_waitlist',
              'payment_pending',
              'pass_already_used',
              'wrong_hotspot',
            ],
            description: 'The last two come from the scan route only.',
          },
          opensAt: { type: 'string', format: 'date-time', example: '2026-10-09T02:47:00.000Z' },
          closesAt: { type: 'string', format: 'date-time', example: '2026-10-09T06:47:00.000Z' },
          amountDue: { type: 'number', description: 'With `payment_pending`' },
          usedAt: { type: 'string', format: 'date-time', description: 'With `pass_already_used`' },
        },
      },
    },
  },
  CodedError: {
    allOf: [{ $ref: '#/components/schemas/ErrorResponse' }],
    type: 'object',
    properties: {
      details: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            enum: ['HOTSPOT_NOT_FINISHED', 'ACCOUNT_DELETION_BLOCKED', 'REFUND_FAILED'],
          },
        },
        additionalProperties: true,
      },
    },
  },
  HideResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: {
        type: 'string',
        example: 'Hidden from your profile — reviews, payouts and insights are untouched',
        description: 'Hide: this text. Unhide: "Back on your profile".',
      },
      data: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          hidden: { type: 'boolean', description: 'true after hide, false after unhide (hiddenAt then null)' },
          hiddenAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
    },
  },
  UnhideAllResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: '2 back on your profile' },
      data: { type: 'object', properties: { unhidden: { type: 'integer', example: 2 } } },
    },
  },
  HostCardAction: {
    type: 'object',
    properties: {
      kind: { type: 'string', example: 'unhide' },
      label: { type: 'string', example: 'Unhide' },
      endpoint: { type: 'string', example: 'DELETE /hotspots/66f6b1c2e4a1f20012ab34cd/hide' },
      destructive: { type: 'boolean' },
    },
  },
  HiddenHotspotCard: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      title: { type: 'string', example: 'Cricket match' },
      startsAt: { type: 'string', format: 'date-time', nullable: true },
      endsAt: { type: 'string', format: 'date-time', nullable: true },
      phase: { type: 'string', enum: ['past', 'cancelled'] },
      location: {
        type: 'object',
        properties: {
          name: { type: 'string', nullable: true, example: 'Aryan stadium' },
          city: { type: 'string', nullable: true },
        },
      },
      coverUrl: { type: 'string', nullable: true },
      attended: { type: 'integer', example: 18, description: 'Checked in — the insights headline figure.' },
      rating: {
        type: 'object',
        properties: { average: { type: 'number', example: 4.8 }, count: { type: 'integer', example: 12 } },
      },
      collected: { type: 'number', example: 3600, description: "Rupees. The host's price summed — never the processing fee." },
      currency: { type: 'string', example: 'INR' },
      pricingMode: { type: 'string', enum: ['free', 'paid'] },
      payoutStatus: { type: 'string', enum: ['not_applicable', 'pending', 'settled'], example: 'settled' },
      hiddenAt: { type: 'string', format: 'date-time', description: '"Hidden 2 Sep".' },
      actions: {
        type: 'array',
        items: { $ref: '#/components/schemas/HostCardAction' },
        description: 'Always unhide, recap, insights, delete — in that order.',
      },
    },
  },
  HiddenHotspotList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/HiddenHotspotCard' } },
      meta: {
        allOf: [{ $ref: '#/components/schemas/Pagination' }],
        description: '`total` is the "2 HIDDEN" header.',
      },
    },
  },
  HotspotRecap: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string', example: 'Cricket match' },
          phase: { type: 'string', enum: ['past', 'cancelled'] },
          startsAt: { type: 'string', format: 'date-time', nullable: true },
          endsAt: { type: 'string', format: 'date-time', nullable: true },
          location: {
            type: 'object',
            properties: {
              name: { type: 'string', nullable: true },
              addressNote: { type: 'string', nullable: true },
              city: { type: 'string', nullable: true },
              lat: { type: 'number', nullable: true },
              lng: { type: 'number', nullable: true },
            },
          },
          coverUrl: { type: 'string', nullable: true },
          photos: {
            type: 'array',
            maxItems: 6,
            items: { type: 'string' },
            description: 'Up to 6. Today only the cover — hotspots have no gallery yet.',
          },
          attended: { type: 'integer', example: 18 },
          joined: { type: 'integer', example: 20, description: 'funnel.joined — historical, does not fall when someone leaves.' },
          rating: {
            type: 'object',
            properties: { average: { type: 'number', example: 4.8 }, count: { type: 'integer', example: 12 } },
          },
          revenue: {
            type: 'object',
            properties: {
              collected: { type: 'number', example: 3600 },
              currency: { type: 'string', example: 'INR' },
              payoutStatus: { type: 'string', enum: ['not_applicable', 'pending', 'settled'] },
            },
          },
          isHidden: { type: 'boolean' },
          shareUrl: { type: 'string', example: 'http://localhost:3000/h/6ae4879ad912e0a487703a77' },
        },
      },
    },
  },
  AccountSummary: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          hosting: {
            type: 'object',
            properties: {
              total: { type: 'integer', description: 'Hosted, not drafts, not host-deleted (hidden included).' },
              blocking: {
                type: 'array',
                description: 'Hosted live/upcoming (published, not ended) hotspots with joinedCount > 0. Any → deletion blocked.',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    title: { type: 'string', example: 'Football match' },
                    startsAt: { type: 'string', format: 'date-time', nullable: true },
                    joinedCount: { type: 'integer', example: 16 },
                    heldAmount: {
                      type: 'number',
                      example: 3200,
                      description:
                        'Rupees. Host share (amountMinor, the price — never the fee) of captured, unrefunded payments on this hotspot not yet released: ' +
                        'linked-account rows while payoutHoldUntil is in the future or unknown; platform-held rows (no linked account) until the hotspot is marked settled.',
                    },
                    currency: { type: 'string', example: 'INR' },
                    coverUrl: { type: 'string', nullable: true },
                  },
                },
              },
            },
          },
          joined: {
            type: 'object',
            properties: {
              upcoming: { type: 'integer', description: 'Seats (going/reserved) on published hotspots not yet ended.' },
              total: { type: 'integer', description: 'Seats (going/reserved) held as an attendee, any date.' },
            },
          },
          balance: {
            type: 'object',
            properties: {
              unwithdrawn: { type: 'number', example: 3600, description: 'Sum of heldAmount over every hosted hotspot, finished ones included. > 0 → deletion blocked.' },
              currency: { type: 'string', example: 'INR' },
            },
          },
          hiddenCount: { type: 'integer', example: 2 },
        },
      },
    },
  },
  AccountDeletedResult: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          requestsCancelled: { type: 'integer', description: 'Pending join requests withdrawn + waitlist rows removed.' },
          seatsReleased: { type: 'integer', description: 'Seats on not-yet-ended hotspots released via the leave path (refund per leave policy).' },
          hotspotsCancelled: { type: 'integer', description: 'Hosted live/upcoming hotspots with zero joined, cancelled.' },
          joinRequestsWithdrawn: { type: 'integer' },
          waitlistLeft: { type: 'integer' },
          refundsIssued: { type: 'integer' },
          reviewsAnonymised: { type: 'integer' },
        },
      },
    },
  },
  HotspotEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/Hotspot' },
    },
  },
  HotspotList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/Hotspot' } },
      meta: {
        allOf: [{ $ref: '#/components/schemas/Pagination' }],
        description:
          '`total` is the filtered count — the "Show 14 hotspots" button reads it from a limit=1 call.',
        properties: { sort: { type: 'string', example: 'soonest' } },
      },
    },
  },
  AreaList: {
    type: 'object',
    description: 'The "OR CHECK" rows on the Nothing Nearby screen, nearest first.',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            city: { type: 'string', example: 'Gurugram' },
            distanceKm: {
              type: 'number',
              example: 18.2,
              description: 'To the nearest upcoming hotspot in that city, not to a city centre',
            },
            hotspotCount: { type: 'integer', example: 4 },
          },
        },
      },
      meta: {
        type: 'object',
        properties: {
          beyondKm: { type: 'number', example: 5 },
          maxKm: { type: 'number', example: 100 },
          limit: { type: 'integer', example: 5 },
        },
      },
    },
  },
  TrendingSearchList: {
    type: 'object',
    description: 'The "TRENDING NEAR YOU" chips — activities of upcoming hotspots nearby, busiest first.',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', example: 'Cricket', description: 'Chip text. Tap runs GET /search?q=<label>.' },
            activityId: { type: 'string' },
            categoryId: { type: 'string' },
            hotspotCount: { type: 'integer', example: 6 },
          },
        },
      },
      meta: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['nearby', 'everywhere'] },
          radiusKm: { type: 'number', example: 25, description: 'Present when scope is nearby' },
          windowDays: { type: 'integer', example: 30 },
          limit: { type: 'integer', example: 8 },
        },
      },
    },
  },

  /**
   * The money split that appears on three screens and has to read the same on
   * all of them.
   *
   * Request Status prints it forwards — "₹200 + ₹4 fee = ₹204" — and the
   * cancellation screen prints it backwards — "paid ₹200, fee −₹4". Same rate,
   * two directions, which is why both shapes are documented rather than one
   * generic "amount".
   */
  FeeBreakdown: {
    type: 'object',
    description:
      'What the attendee is charged. `base` is the host’s price and the only figure that reaches the host’s takings; `processingFee` is added on top and is not returned on a refund; `total` is what the payment sheet asks for.',
    properties: {
      base: { type: 'number', example: 200 },
      processingFee: { type: 'number', example: 4 },
      total: { type: 'number', example: 204 },
      processingFeePercent: { type: 'number', example: 2 },
      currency: { type: 'string', example: 'INR' },
    },
  },
  RefundBreakdown: {
    type: 'object',
    description:
      'What comes back when a hotspot is cancelled. `paidTotal` is what left the attendee’s account, `refund` is what returns, and the difference is the processing fee the gateway keeps whether or not the hotspot happened.',
    properties: {
      base: { type: 'number', example: 200 },
      processingFee: { type: 'number', example: 4 },
      paidTotal: { type: 'number', example: 204 },
      refund: { type: 'number', example: 200 },
      processingFeePercent: { type: 'number', example: 2 },
      currency: { type: 'string', example: 'INR' },
    },
  },

  CancelHotspotRequest: {
    type: 'object',
    description:
      'Both fields optional. Omitting `message` sends the apology drafted by the preview endpoint, so a cancellation is never silent by accident.',
    properties: {
      reason: {
        type: 'string',
        enum: ['bad_weather', 'not_enough_people', 'venue_issue', 'other'],
        description:
          'Optional. The reason chips were on the Cancel Hotspot — Confirm screen, which the design removed on 29 Sep 2026 — the kept Hotspot Cancelled screen sends only `message`. Still accepted; attendees see it as `cancellation.reasonLabel` when sent.',
        example: 'bad_weather',
      },
      message: {
        type: 'string',
        maxLength: 1000,
        description: 'The apology sent to every enrolled attendee — the "Add a note for attendees" box.',
        example:
          "Hi everyone, I'm really sorry, but I've had to cancel Football match. You'll receive a refund of ₹200 for your spot within 24 hours.",
      },
      notify: {
        type: 'boolean',
        default: true,
        description:
          'Set false to cancel without the fan-out — admin cleanup, or a hotspot nobody joined. Refunds still run: silence is about notification, never about money.',
      },
    },
  },

  /**
   * The Cancel screen, before anything is cancelled.
   *
   * Its own shape rather than a slice of `Hotspot`, because none of what it
   * carries is on the hotspot: the refund figure comes from the fee rate frozen
   * on each payment, and the headcount depends on holds that may have lapsed
   * since the client's last read.
   */
  CancelPreview: {
    type: 'object',
    properties: {
      hotspot: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string', example: 'Football match' },
          startsAt: { type: 'string', format: 'date-time', nullable: true },
          locationName: { type: 'string', nullable: true, example: 'Aryan stadium' },
        },
      },
      recipients: {
        type: 'integer',
        example: 16,
        description: '"This message will be sent to all 16 people enrolled in this hotspot."',
      },
      refundable: {
        type: 'integer',
        example: 16,
        description:
          'How many of those actually paid — smaller than `recipients` on a hotspot carrying unpaid holds.',
      },
      perPerson: { $ref: '#/components/schemas/RefundBreakdown' },
      totals: {
        type: 'object',
        description:
          'Summed per payment rather than multiplied out: everybody was charged what the price was on the day they joined, and a host who raised it since is not refunding the current figure.',
        properties: {
          refund: { type: 'number', example: 3200 },
          processingFee: { type: 'number', example: 64 },
          currency: { type: 'string', example: 'INR' },
        },
      },
      refundProcessingHours: { type: 'integer', example: 24 },
      reasons: {
        type: 'array',
        description: 'The reason chips, in order. Unused since the Confirm screen was removed (29 Sep 2026); send `key` back as `reason` only if a screen offers them again.',
        items: { type: 'object', properties: { key: { type: 'string', example: 'bad_weather' }, label: { type: 'string', example: 'Bad weather' } } },
      },
      cancelLimit: {
        type: 'object',
        description:
          'The warning under the buttons — "If you frequently cancel 3 hotspots, you won\'t be able to post hotspots for a while". `recent` counted cancellations are already inside the window; `counts` is whether this one would count (only when somebody holds a seat); `wouldBlock` means confirming starts a block that ends at `blockedUntil`. See GET /hotspots/me/posting-status.',
        properties: {
          limit: { type: 'integer', example: 3 },
          windowDays: { type: 'integer', example: 30 },
          blockDays: { type: 'integer', example: 14 },
          recent: { type: 'integer', example: 2 },
          counts: { type: 'boolean', example: true },
          wouldBlock: { type: 'boolean', example: true },
          blockedUntil: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      message: {
        type: 'string',
        description:
          'A drafted apology, already naming the refund and the withheld fee. The screen shows it in an editable box; whatever comes back is what gets sent.',
      },
    },
  },
  CancelPreviewEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/CancelPreview' },
    },
  },

  Cancellation: {
    type: 'object',
    description:
      'What the cancellation did. Also returned on a cancelled `Hotspot` as `cancellation`, so the card can print "Refunds processing · within 24h" days later without recomputing it.',
    properties: {
      cancelledAt: { type: 'string', format: 'date-time' },
      message: { type: 'string', nullable: true },
      reason: { type: 'string', nullable: true, enum: ['bad_weather', 'not_enough_people', 'venue_issue', 'other', null], example: 'bad_weather' },
      reasonLabel: { type: 'string', nullable: true, example: 'Bad weather' },
      refunded: { type: 'integer', example: 16 },
      refundedAmount: { type: 'number', example: 3200 },
      refundsFailed: {
        type: 'integer',
        example: 0,
        description:
          'Refunds the provider rejected and not yet resent. Non-zero means money is still with somebody who is owed it — surface it with a Retry button rather than swallowing it. Failed refunds are also retried on a timer, and this count goes down as they succeed.',
      },
      refundPerPerson: { type: 'number', nullable: true, example: 200 },
      processingFeePerPerson: { type: 'number', nullable: true, example: 4 },
      refundProcessingHours: { type: 'integer', example: 24 },
      currency: { type: 'string', example: 'INR' },
      recipients: {
        type: 'integer',
        description: 'How many people were notified. Only on the cancel response, not on the card.',
      },
    },
  },
  CancellationEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      message: { type: 'string', example: 'Hotspot cancelled — 1 refund(s) could not be sent and will be retried' },
      data: {
        allOf: [
          { $ref: '#/components/schemas/Cancellation' },
          {
            type: 'object',
            properties: {
              refundWarning: {
                type: 'object',
                nullable: true,
                description:
                  'Only on the cancel response, and only when a refund failed. Show `message` and a Retry button (POST /hotspots/{id}/refunds/retry) instead of returning to Profile as if all went well. Failed refunds are also retried automatically.',
                properties: {
                  failed: { type: 'integer', example: 1 },
                  message: {
                    type: 'string',
                    example: "1 refund(s) could not be sent. We'll keep retrying automatically — you can also retry now.",
                  },
                },
              },
            },
          },
        ],
      },
    },
  },

  /**
   * The Request Status screen, whole.
   *
   * Documented in this much detail because the screen has nine states and the
   * rule for which timeline row reads "Now" is genuinely not obvious — it is the
   * first unfinished step unless an earlier one failed, in which case nothing
   * after it is pending at all.
   */
  RequestStatus: {
    type: 'object',
    properties: {
      state: {
        type: 'string',
        enum: [
          'none',
          'pending',
          'approved_awaiting_payment',
          'confirmed',
          'waitlisted',
          'expired',
          'declined',
          'withdrawn',
          'hosting',
          'cancelled',
        ],
        description: [
          'Resolved from the seat first and the request second, and that order matters:',
          'an `approved` request whose hold has lapsed is not an approval any more, and',
          'reporting it as one put a Pay button on a screen for a seat that had gone.',
          '',
          '- `none` — never asked, or asked and withdrew long ago.',
          '- `pending` — waiting on the host.',
          '- `approved_awaiting_payment` — seat held, money owed, clock running. See `payment.holdExpiresAt`.',
          '- `confirmed` — in. The entry pass is at GET /hotspots/{id}/pass.',
          '- `waitlisted` — in the queue, no seat.',
          '- `expired` — the hold ran out. **They may ask again.**',
          '- `declined` — the host said no. Terminal: a re-request answers 409.',
          '- `withdrawn` — they pulled out before a decision. They may ask again.',
          '- `hosting` — the viewer is the host. Send them to the attendees screen.',
          '- `cancelled` — the host cancelled the hotspot. **Overrides whatever the seat says**: whatever',
          '  the participant row reads, nobody is going. Refunds have already been issued, so there is',
          '  deliberately no action on this state.',
        ].join('\n'),
      },
      hotspot: {
        type: 'object',
        description: 'The summary row at the top of the screen.',
        properties: {
          id: { type: 'string' },
          name: { type: 'string', example: 'Football match' },
          slug: { type: 'string', nullable: true },
          coverUrl: { type: 'string', nullable: true },
          startsAt: { type: 'string', format: 'date-time' },
          endsAt: { type: 'string', format: 'date-time' },
          arriveMinutesEarly: { type: 'integer', example: 10 },
          location: {
            type: 'object',
            properties: {
              name: { type: 'string', nullable: true, example: 'Aryan stadium' },
              addressNote: { type: 'string', nullable: true, example: 'Pitch 3' },
              city: { type: 'string', nullable: true },
            },
          },
          pricing: {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['free', 'paid'] },
              currency: { type: 'string', example: 'INR' },
              splitPerPerson: { type: 'number', example: 200 },
            },
          },
        },
      },
      host: {
        type: 'object',
        description: 'The "Rahul Mehta · Verified host · 12 hotspots" row.',
        properties: {
          userId: { type: 'string' },
          displayName: { type: 'string', nullable: true },
          username: { type: 'string', nullable: true },
          avatarUrl: { type: 'string', nullable: true },
          identityVerified: { type: 'boolean' },
          hostedCount: { type: 'integer', example: 12 },
        },
      },
      request: {
        type: 'object',
        nullable: true,
        description:
          'Null for somebody who arrived by invite or waitlist promotion — they have a seat and never made a request, and this screen still has to work for them. That is why the participant row is the primary source and this is history.',
        properties: {
          requestId: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'approved', 'declined', 'withdrawn', 'expired'] },
          message: { type: 'string', nullable: true },
          requestedAt: { type: 'string', format: 'date-time' },
          decidedAt: { type: 'string', format: 'date-time', nullable: true },
          decidedBy: {
            type: 'object',
            nullable: true,
            properties: {
              userId: { type: 'string' },
              displayName: { type: 'string', nullable: true },
            },
          },
        },
      },
      timeline: {
        type: 'array',
        description:
          'The rows of the timeline, in order, each carrying its own state so the client does not have to work out which one reads "Now". The payment row is **omitted entirely** on a free hotspot rather than shown as satisfied — "Payment — done" on something that cost nothing invites the question of what was paid.',
        items: {
          type: 'object',
          properties: {
            key: {
              type: 'string',
              enum: ['requested', 'joined', 'approved', 'decided', 'payment'],
            },
            label: { type: 'string', example: 'Host approved' },
            at: { type: 'string', format: 'date-time', nullable: true },
            state: { type: 'string', enum: ['done', 'now', 'pending', 'failed'] },
            detail: { type: 'string', nullable: true, example: 'Pending — pay now' },
          },
        },
      },
      payment: {
        type: 'object',
        properties: {
          required: {
            type: 'boolean',
            description:
              'Distinguishes a free hotspot from a paid one already settled. Both have nothing left to pay; only one of them ever did, and the screen prints a receipt for exactly one of them.',
          },
          status: {
            type: 'string',
            enum: ['not_required', 'pending', 'paid', 'refunded'],
          },
          amount: {
            type: 'number',
            example: 200,
            description: 'The host’s price. **Not** what the Pay button charges — see `total`.',
          },
          processingFee: { type: 'number', example: 4 },
          processingFeePercent: {
            type: 'number',
            example: 2,
            description:
              'Sent as well as the money so "Includes a 2% payment processing fee" can be built without dividing one by the other and rendering "2.0000000000000004%".',
          },
          total: {
            type: 'number',
            example: 204,
            description:
              'What the payment sheet asks for, and what the Pay button must say. A button quoting `amount` while the sheet takes `total` is the one discrepancy this screen must never show.',
          },
          currency: { type: 'string', example: 'INR' },
          method: {
            type: 'string',
            nullable: true,
            enum: ['upi', 'card', 'netbanking', 'wallet', 'emi', 'bank_transfer', 'manual', 'other', null],
            description:
              'The rail, for the "₹200 paid · 12 Aug, 4:12 PM · UPI" line. Null until captured. `manual` means the host recorded it by hand — cash, or a transfer out of band — and must not be shown as a rail.',
          },
          paidAt: { type: 'string', format: 'date-time', nullable: true },
          holdExpiresAt: { type: 'string', format: 'date-time', nullable: true },
          holdSecondsRemaining: {
            type: 'integer',
            nullable: true,
            example: 18000,
            description:
              'Seconds left on the hold, off the **server’s** clock — seed the countdown with this and decrement locally. `holdExpiresAt` alone is not enough: a device a few minutes fast reaches zero while the seat is still held, or keeps ticking after the sweeper gave it away. Clamped at 0, never negative. Null when no hold is running (free hotspot, already paid, already expired).',
          },
          holdMinutes: { type: 'integer', example: 360, description: 'The pay window in minutes — 30 on a seat offered off the waitlist (WAITLIST_OFFER_MINUTES), else PAYMENT_HOLD_HOURS × 60. Prefer it: holdHours can be 0.5.' },
          holdHours: {
            type: 'number',
            example: 6,
            description:
              'For the "Complete payment within 6 hours" line, and the "6 hour window passed" that follows it. Configuration, so the copy never goes stale.',
          },
          refundCutoffHours: {
            type: 'integer',
            nullable: true,
            description:
              'The refund terms frozen onto this person when they paid. A host changing the policy afterwards does not rewrite what somebody already accepted.',
          },
        },
      },
      cancellation: {
        type: 'object',
        nullable: true,
        description:
          'Only on a hotspot the host called off. A receipt rather than an offer — the refund was issued by the cancellation itself, so there is no button here to request one.',
        properties: {
          cancelledAt: { type: 'string', format: 'date-time', nullable: true },
          message: {
            type: 'string',
            nullable: true,
            description: 'The host’s apology, as sent.',
          },
          refundProcessingHours: { type: 'integer', example: 24 },
          refund: {
            allOf: [{ $ref: '#/components/schemas/RefundBreakdown' }],
            nullable: true,
            description:
              'Null for somebody who never paid. Names the withheld processing fee, because a refund that is ₹4 short with no explanation reads as an error.',
          },
          refundedAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      pass: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['none', 'awaiting_payment', 'pending', 'active', 'used', 'void'],
          },
        },
      },
      nextAction: {
        type: 'object',
        description:
          'The primary button, as an intent plus the endpoint it targets. `endpoint` is included because the target is genuinely not guessable from the state — paying, viewing a pass and re-requesting are three different routes — and a client hard-coding the mapping breaks when one of them moves.',
        properties: {
          kind: {
            type: 'string',
            enum: ['request', 'withdraw', 'pay', 'view_pass', 'wait', 'manage', 'none'],
          },
          label: {
            type: 'string',
            example: 'Pay ₹204 Now',
            description: 'The total, fee included — not the host’s price.',
          },
          endpoint: { type: 'string', nullable: true },
        },
      },
    },
  },
  RequestStatusEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/RequestStatus' },
    },
  },

  /** The "You Are In" screen — pass, receipt, summary card, directions. */
  EntryPass: {
    type: 'object',
    properties: {
      state: {
        type: 'string',
        enum: ['active', 'used'],
        description:
          '`used` is the "It stops working once the host checks you in" state. A spent pass is refused at the scanner with 409, not silently accepted — the attendee should not find out at the gate that somebody else used their screenshot.',
      },
      pass: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            example: 'CHM4821RM',
            description:
              'Canonical form: no separators, uppercase, unique within this hotspot. **Not rendered** — the design dropped the printed code, and screen 76 is the QR alone. Kept on the response because it is what a support ticket and a server log refer to, and what `usedAt` is a fact about. Draw `qrPayload`, never this.',
          },
          qrPayload: {
            type: 'string',
            example: 'https://chum.app/h/6ae4879ad912e0a487703a77/pass/CHM4821RM',
            description:
              'A URL rather than the bare code. **Render this, never `code`.** Note that nothing serves the URL today — no route answers `/h/...`, so an outside camera opening it gets a 404; the shape is forward-looking. It does not matter to check-in: the host app posts this whole string to the scan endpoint, which keeps only the last path segment, so the base URL is never read.',
          },
          issuedAt: { type: 'string', format: 'date-time' },
          usedAt: { type: 'string', format: 'date-time', nullable: true },
          showTo: {
            type: 'string',
            nullable: true,
            example: 'Rahul Mehta',
            description:
              '"Show this to Rahul at the venue." Doing real work: it tells an attendee not to hand the code to whoever asks for it.',
          },
        },
      },
      payment: {
        type: 'object',
        description:
          'The receipt line — "₹204 paid · 12 Aug, 4:12 PM · Netbanking". Print `total` (what left the account, fee included), not `amount` (the host\'s price, which is also what a refund returns).',
        properties: {
          status: { type: 'string', enum: ['not_required', 'pending', 'paid', 'refunded'] },
          amount: { type: 'number', example: 200, description: "The host's price for the seat." },
          processingFee: { type: 'number', example: 4, description: 'Charged on top, not refunded. 0 on a free seat.' },
          total: { type: 'number', example: 204, description: 'What the attendee actually paid: amount + processingFee.' },
          currency: { type: 'string', example: 'INR' },
          method: { type: 'string', nullable: true, example: 'upi' },
          paidAt: { type: 'string', format: 'date-time', nullable: true },
          reference: { type: 'string', nullable: true },
          refundCutoffHours: { type: 'integer', nullable: true },
        },
      },
      hotspot: {
        type: 'object',
        description: 'The summary card under the QR.',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          slug: { type: 'string', nullable: true },
          coverUrl: { type: 'string', nullable: true },
          startsAt: { type: 'string', format: 'date-time' },
          endsAt: { type: 'string', format: 'date-time' },
          arriveMinutesEarly: { type: 'integer' },
          phase: { type: 'string', enum: ['draft', 'upcoming', 'live', 'past', 'cancelled'] },
          location: {
            type: 'object',
            properties: {
              name: { type: 'string', nullable: true },
              addressNote: { type: 'string', nullable: true },
              city: { type: 'string', nullable: true },
              lat: { type: 'number', nullable: true },
              lng: { type: 'number', nullable: true },
            },
          },
        },
      },
      host: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          displayName: { type: 'string', nullable: true },
          username: { type: 'string', nullable: true },
          avatarUrl: { type: 'string', nullable: true },
          identityVerified: { type: 'boolean' },
        },
      },
      checkedInAt: { type: 'string', format: 'date-time', nullable: true },
      directions: { type: 'object', nullable: true, description: 'Same shape as on the detail response.' },

    },
  },
  EntryPassEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/EntryPass' },
    },
  },

  /** The host's Payments screen — GET /hotspots/{id}/payments. */
  PaymentList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            userId: { type: 'string' },
            displayName: { type: 'string', nullable: true },
            username: { type: 'string', nullable: true },
            avatarUrl: { type: 'string', nullable: true },
            joinedAt: { type: 'string', format: 'date-time' },
            status: { type: 'string', enum: ['paid', 'pending', 'refunded'] },
            amount: { type: 'number', example: 200 },
            currency: { type: 'string', example: 'INR' },
            method: {
              type: 'string',
              nullable: true,
              description: 'The rail — "₹200 · UPI · 12 Aug, 4:12 PM". Null while pending.',
            },
            paidAt: { type: 'string', format: 'date-time', nullable: true },
            refundedAt: { type: 'string', format: 'date-time', nullable: true },
            holdSecondsRemaining: {
              type: 'integer',
              nullable: true,
              example: 15120,
              description:
                'Seconds left on this person’s hold, off the server’s clock. The design’s pending row reads "payment link sent"; with a six-hour window "2h 10m left" is the more useful line, and this is the field for it. Null for anyone not holding.',
            },
            holdExpiresAt: { type: 'string', format: 'date-time', nullable: true },
            reference: { type: 'string', nullable: true },
            pendingReason: {
              type: 'string',
              nullable: true,
              enum: ['link_sent', 'no_payment_yet', null],
              description:
                'Which pending subtitle to print. `link_sent` → "payment link sent" (an order exists at the provider); `no_payment_yet` → "no payment yet". Null once there is nothing to chase.',
            },
            lastReminderAt: { type: 'string', format: 'date-time', nullable: true },
            canRemind: { type: 'boolean', description: 'Whether a Remind button belongs on this row.' },
            refundCount: {
              type: 'integer',
              example: 2,
              description: 'Refunds this person has had on this hotspot. More than one when they left (refund), came back, paid again and were refunded again. Row subtitle: "₹400 returned · 2 refunds · 27 Sep" when > 1, the design\'s "₹200 returned · 12 Aug" when 1. On a refunded row `amount` is the total returned.',
            },
            refundedTotal: { type: 'number', example: 400, description: 'Sum of `refunds[].amount`, rupees.' },
            refunds: {
              type: 'array',
              description: 'Newest first. Empty when never refunded.',
              items: {
                type: 'object',
                properties: {
                  amount: { type: 'number', example: 200 },
                  reason: { type: 'string', nullable: true, enum: ['hotspot_cancelled', 'removed_by_host', 'left_before_cutoff', null] },
                  reasonLabel: { type: 'string', nullable: true, example: 'Hotspot cancelled by host' },
                  reference: { type: 'string', nullable: true, example: 'CHM-RF-XWM3N7' },
                  status: { type: 'string', nullable: true, enum: ['processing', 'processed', 'failed', null] },
                  refundedAt: { type: 'string', format: 'date-time', nullable: true },
                },
              },
            },
          },
        },
      },
      meta: {
        type: 'object',
        properties: {
          hotspot: { type: 'object' },
          summary: {
            type: 'object',
            properties: {
              collected: { type: 'number', example: 3200 },
              expected: {
                type: 'number',
                example: 4000,
                description:
                  'The sum of what the people on the hotspot were each asked for, frozen when they joined — **not** `maxSpots × splitPerPerson`. A host who raised the price is still owed the old amount by everybody who joined before.',
              },
              pendingAmount: { type: 'number', example: 800 },
              refundedAmount: { type: 'number', example: 200 },
              currency: { type: 'string', example: 'INR' },
              payoutStatus: { type: 'string', enum: ['not_applicable', 'pending', 'settled'] },
              payoutSettledAt: { type: 'string', format: 'date-time', nullable: true },
              payoutEtaAt: {
                type: 'string',
                format: 'date-time',
                nullable: true,
                description: 'The "Payout settles to your account 24h after the hotspot ends" line.',
              },
              payoutDelayHours: { type: 'integer', example: 24 },
            },
          },
          counts: {
            type: 'object',
            description: 'The chips: "All 21 · Paid 16 · Pending 4 · Refunded 1".',
            properties: {
              all: { type: 'integer' },
              paid: { type: 'integer' },
              pending: { type: 'integer' },
              refunded: { type: 'integer' },
            },
          },
          status: { type: 'string' },
        },
      },
    },
  },

  /** The Joined Hotspots screen — GET /hotspots/me/joined. */
  JoinedHotspotList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        description:
          'A full hotspot object per row, plus the attendee-state fields below. The same `state` vocabulary as GET /hotspots/{id}/requests/me, deliberately — the row and the screen it opens must not disagree.',
        items: {
          type: 'object',
          properties: {
            state: {
              type: 'string',
              enum: [
                'confirmed',
                'payment_due',
                'awaiting_host',
                'waitlisted',
                'attended',
                'missed',
                'expired',
                'declined',
                'cancelled',
              ],
              description: [
                'Resolved from the seat first and the request second — an `approved` request whose',
                'hold lapsed is `expired`, not confirmed.',
                '',
                '- `confirmed` — seat held and paid (or free). **Show pass.**',
                '- `payment_due` — approved, clock running. **Pay ₹204** (`totalDue`, fee included). See `holdExpiresAt`. A failed attempt stays here — details on the payment API.',
                '- `awaiting_host` — request pending, no seat. **View.**',
                '- `waitlisted` — the host approved on a full hotspot, so they are queued. **View** → detail (Waitlist screen). `waitlist` gives "#1 · 0 people ahead".',
                '- `attended` — checked in. **Recap** → detail; `review` says whether Rate & Review is open or done.',
                '- `missed` — held a seat on something that has ended, never checked in. Derived from `checkedInAt`, so a host correcting attendance moves it.',
                '- `expired` — the hold ran out. **Ask again.**',
                '- `declined` — the host said no. Terminal.',
                '- `cancelled` — the host cancelled the hotspot. Overrides whatever the seat says. Paid → **Track refund** (`view_refund` → Refund Status screen); not paid → **View**.',
                '',
                'A withdrawn request or a seat somebody left is **omitted** from the list entirely.',
              ].join('\n'),
            },
            chip: {
              type: 'object',
              description:
                'The status pill, ready to render. `tone` exists so a client does not switch on nine state strings to pick a colour.',
              properties: {
                label: { type: 'string', example: 'Payment due' },
                tone: { type: 'string', enum: ['good', 'warn', 'bad', 'neutral'] },
              },
            },
            bucket: { type: 'string', enum: ['upcoming', 'requests', 'past'] },
            nextAction: {
              type: 'object',
              description:
                'The row button. `endpoint` is included because the target is not guessable from the state. `recap` carries a null endpoint on purpose — it opens the hotspot detail, and inventing a `/recap` route to match a label would be an endpoint with no content of its own.',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['show_pass', 'pay', 'view', 'view_refund', 'recap', 'request', 'none'],
                },
                label: { type: 'string', example: 'Show pass' },
                endpoint: { type: 'string', nullable: true },
                primary: {
                  type: 'boolean',
                  description: 'Filled button versus outline, matching the design.',
                },
              },
            },
            subtitle: {
              type: 'object',
              description:
                'The second line, as **parts rather than a finished sentence** — the client formats the date in the viewer\'s timezone. `kind` says which line to build: `when_where` ("Tomorrow, 10:00 AM · Aryan stadium"), `requested_at` ("Requested 12 Aug · awaiting host"), `attended_at` ("Attended 10 Aug · ₹150 paid"), `hold_expired`.',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['when_where', 'requested_at', 'attended_at', 'hold_expired'],
                },
                startsAt: { type: 'string', format: 'date-time', nullable: true },
                locationName: { type: 'string', nullable: true },
                requestedAt: { type: 'string', format: 'date-time', nullable: true },
                decidedAt: { type: 'string', format: 'date-time', nullable: true },
                attendedAt: { type: 'string', format: 'date-time', nullable: true },
                amountPaid: { type: 'number', nullable: true },
                currency: { type: 'string', example: 'INR' },
              },
            },
            holdExpiresAt: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              description: 'Only on `payment_due` — the one row that has to re-render itself without a refetch.',
            },
            holdSecondsRemaining: {
              type: 'integer',
              nullable: true,
              example: 18000,
              description:
                'Seconds left, off the server’s clock. Only on `payment_due`. Seed the row’s countdown with this rather than subtracting `holdExpiresAt` from the device clock.',
            },
            holdMinutes: { type: 'integer', nullable: true, example: 360 },
            holdHours: { type: 'number', nullable: true, example: 6 },
            amountDue: {
              type: 'number',
              example: 200,
              description: 'The host’s price. The button says `totalDue`.',
            },
            processingFee: { type: 'number', example: 4 },
            totalDue: {
              type: 'number',
              example: 204,
              description: 'Price plus processing fee — what the Pay button and the sheet both quote.',
            },
            refund: {
              nullable: true,
              description:
                'Present whenever a refund was started for this person — also when it failed at the provider and the payment is still `captured`. The breakdown plus the Refund Status screen’s own `status` (`processing` / `processed` / `failed`, null = not sent yet). Full timeline: `endpoint`.',
              allOf: [
                { $ref: '#/components/schemas/RefundBreakdown' },
                {
                  type: 'object',
                  properties: {
                    status: { type: 'string', enum: ['processing', 'processed', 'failed'], nullable: true, example: 'processing' },
                    reference: { type: 'string', nullable: true, example: 'CHM-RF-KXMD23' },
                    expectedBy: { type: 'string', format: 'date-time', nullable: true },
                    endpoint: { type: 'string', example: 'GET /hotspots/6aba3e76a789786ba075b8b2/refund' },
                  },
                },
              ],
            },
            waitlist: {
              type: 'object',
              nullable: true,
              description: 'Only on `waitlisted` — "#1 · 0 people ahead". `position` has no gaps.',
              properties: {
                position: { type: 'integer', example: 1 },
                peopleAhead: { type: 'integer', example: 0 },
              },
            },
            review: {
              type: 'object',
              nullable: true,
              description:
                'Only on `attended`. Same rule as the detail’s `myReview`: `canReview` turns true once the hotspot has ended; `submitted` switches "Rate" to "Edit your review".',
              properties: {
                canReview: { type: 'boolean', example: true },
                submitted: { type: 'boolean', example: false },
                rating: { type: 'integer', nullable: true, example: null },
              },
            },
          },
        },
      },
      meta: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          limit: { type: 'integer' },
          total: { type: 'integer' },
          pages: { type: 'integer' },
          bucket: { type: 'string' },
          sort: { type: 'string' },
          counts: {
            type: 'object',
            description: 'The chips: "All 5 · Upcoming 3 · Requests 1 · Past 1".',
            properties: {
              all: { type: 'integer', example: 5 },
              upcoming: { type: 'integer', example: 3 },
              requests: { type: 'integer', example: 1 },
              past: { type: 'integer', example: 1 },
            },
          },
          comingUp: {
            type: 'integer',
            example: 3,
            description:
              'The header line, "5 hotspots · 3 coming up". Same number as the Upcoming chip, named separately because the sentence reads independently of it.',
          },
        },
      },
    },
  },

  /** My own asks, across every hotspot — GET /hotspots/me/requests/outgoing. */
  MyRequestList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            requestId: { type: 'string' },
            status: {
              type: 'string',
              enum: ['pending', 'approved', 'declined', 'withdrawn', 'expired'],
              description:
                'The request itself. `expired` is stamped on when the payment hold lapses and the seat goes back to the pool; the approval is still recorded in `decidedAt`. An expired request may be re-sent, a declined one may not.',
            },
            effectiveStatus: {
              type: 'string',
              enum: [
                'pending',
                'approved',
                'approved_awaiting_payment',
                'confirmed',
                'expired',
                'declined',
                'withdrawn',
              ],
              description:
                'The host\'s decision folded together with what happened to the seat afterwards. **This is the one to render**: it splits `approved` into `approved_awaiting_payment` and `confirmed`, which `status` alone does not. Rows written before `expired` existed can still read `status: approved` with a lapsed seat behind them, and this resolves those too.',
            },
            requestedAt: { type: 'string', format: 'date-time' },
            decidedAt: { type: 'string', format: 'date-time', nullable: true },
            holdSecondsRemaining: {
              type: 'integer',
              nullable: true,
              example: 15120,
              description:
                'Seconds left, off the server’s clock — the same countdown the Request Status screen behind this row shows. Sending only the deadline lets the two disagree.',
            },
            holdExpiresAt: { type: 'string', format: 'date-time', nullable: true },
            amountDue: { type: 'number', example: 200 },
            currency: { type: 'string', example: 'INR' },
            hotspot: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                slug: { type: 'string', nullable: true },
                coverUrl: { type: 'string', nullable: true },
                startsAt: { type: 'string', format: 'date-time' },
                status: { type: 'string' },
                locationName: { type: 'string', nullable: true },
                pricing: { type: 'object' },
              },
            },
          },
        },
      },
      meta: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          limit: { type: 'integer' },
          total: { type: 'integer' },
          pages: { type: 'integer' },
        },
      },
    },
  },
  TagValidation: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: {
        type: 'object',
        properties: {
          valid: { type: 'boolean' },
          reason: {
            type: 'string',
            description: 'Present only when invalid. Written for the host — show it as-is.',
            example: 'Tags cannot contain phone numbers',
          },
          label: {
            type: 'string',
            description: "The catalog's casing when `isKnown`, otherwise what was sent.",
            example: 'Cleats needed',
          },
          slug: { type: 'string', example: 'cleats-needed' },
          isKnown: {
            type: 'boolean',
            description: 'Already an approved chip — select it instead of adding free text.',
          },
          willBeSuggested: {
            type: 'boolean',
            description: 'Whether other hosts can already see this as a suggestion.',
          },
        },
      },
    },
  },
};

const adminSchemas = {
  AdminRequirement: {
    allOf: [
      { $ref: '#/components/schemas/Requirement' },
      {
        type: 'object',
        properties: { activities: { $ref: '#/components/schemas/RequirementActivities' } },
      },
    ],
  },
  AdminRequirementList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/AdminRequirement' } },
    },
  },
  AdminRequirementEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/AdminRequirement' },
    },
  },
  AdminTag: {
    allOf: [
      { $ref: '#/components/schemas/Tag' },
      {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'approved', 'rejected'],
            description:
              'Only `approved` reaches GET /catalog/tags. `pending` is where anything a host typed starts. `rejected` is terminal — the phrase can no longer be written at all, which is what stops a removed tag being recreated by the next person who types it.',
          },
          isActive: { type: 'boolean' },
          moderatedBy: {
            type: 'string',
            nullable: true,
            description: 'The admin who decided. Null when the usage threshold promoted it.',
          },
          moderatedAt: { type: 'string', format: 'date-time', nullable: true },
        },
      },
    ],
  },
  AdminTagList: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { type: 'array', items: { $ref: '#/components/schemas/AdminTag' } },
    },
  },
  AdminTagEnvelope: {
    type: 'object',
    properties: {
      success: { type: 'boolean', example: true },
      data: { $ref: '#/components/schemas/AdminTag' },
    },
  },
  RequirementActivities: {
    type: 'array',
    description:
      'Which activities a requirement applies to. Interest slugs from user-service — not ids, so the mapping survives a reseed of that service. A bare string is shorthand for "required for this activity". An empty array marks the requirement universal. Each activity may appear only once.',
    example: ['cricket', { slug: 'football', isOptional: true }],
    items: {
      oneOf: [
        { type: 'string', example: 'football' },
        {
          type: 'object',
          required: ['slug'],
          properties: {
            slug: { type: 'string', example: 'football' },
            isOptional: { type: 'boolean', default: false },
          },
        },
      ],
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
};

export const swaggerSpec = swaggerJsdoc({
  definition: {
    ...shared,
    info: {
      title: 'Chum Hotspot Service',
      version: '1.0.0',
      description: [
        'Hotspot creation, discovery, joining and saving — the endpoints the app calls.',
        '',
        'Catalog administration and tag moderation are a separate page: **/admin-docs**.',
        '',
        '### Where the data lives',
        '',
        '- **This service** owns hotspots, join records, saves, the requirement',
        '  catalog and the tag catalog, in `waves_hotspot`.',
        '- **user-service** owns categories and activities — they are the same',
        '  InterestCategory and Interest rows the profile wizard uses. This service',
        '  reads them over HTTP and stores a denormalised copy on each hotspot, so',
        '  rendering never needs a cross-service call.',
        '- **auth-service** owns accounts. Access tokens are verified here with the',
        '  shared secret; no call is made to auth-service per request.',
        '',
        '### Rules worth knowing',
        '',
        '- `splitPerPerson` is derived from `totalCost / maxSpots`, never accepted',
        '  from a client.',
        '- Joining is free at the API level even for paid hotspots. The amount is',
        '  informational and settled in person.',
        '- `spotsLeft` is computed as `maxSpots - joinedCount`.',
        '- The host does not occupy a spot on their own hotspot and has no',
        '  participant row on it. `maxSpots` is places for other people, and the',
        '  host is identified by `hostUserId` alone.',
        '- Capacity is claimed atomically, so concurrent joins cannot oversubscribe.',
        '- Cancelling sets a status rather than deleting the row.',
        '- The create form is a cascade: category, then activity, then the',
        '  requirements valid for that activity.',
      ].join('\n'),
      license: { name: 'ISC' },
    },
    tags: [
      { name: 'Hotspots', description: 'Create, discover, edit, publish, duplicate, cancel' },
      { name: 'Participation', description: 'Join, leave, save, share' },
      { name: 'Join requests', description: 'Approval-only hotspots: ask, approve, decline' },
      { name: 'Attendees', description: 'The host list: check-in, waitlist, payments, export' },
      { name: 'Invites', description: 'Invite picker, send, QR' },
      { name: 'Insights', description: 'Views, funnel, sources, takings, reviews' },
      { name: 'Payments', description: 'Holds, provider checkout, and the webhook that confirms a seat' },
      { name: 'Catalog', description: 'Requirement tiles and tag chips for the create form' },
      { name: 'Hidden hotspots', description: 'Settings → Hidden hotspots: hide, unhide, unhide all, the list, and Recap' },
      { name: 'Internal', description: 'Service-to-service only (x-internal-key). Never exposed by the gateway.' },
      { name: 'Health', description: 'Service health probes' },
    ],
    components: {
      securitySchemes: { bearerAuth, internalKey: { type: 'apiKey', in: 'header', name: 'x-internal-key', description: 'INTERNAL_API_KEY, shared by the services. Service-to-service calls only.' } },
      schemas: { ...sharedSchemas, ...publicSchemas },
    },
  },
  // Every route file except the admin one.
  apis: [
    routeFile('hotspot.routes.js'),
    routeFile('search.routes.js'),
    routeFile('hostTools.routes.js'),
    routeFile('report.routes.js'),
    routeFile('catalog.routes.js'),
    routeFile('payment.routes.js'),
    routeFile('payoutAccount.routes.js'),
    routeFile('webhook.routes.js'),
    routeFile('internal.routes.js'),
    routeFile('health.routes.js'),
  ],
});

export const adminSpec = swaggerJsdoc({
  definition: {
    ...shared,
    info: {
      title: 'Chum Hotspot Service — Admin',
      version: '1.0.0',
      description: [
        'Requirement catalog and tag moderation. Every route here needs an account',
        'with role `admin`; the app never calls any of them.',
        '',
        'The API the app uses is a separate page: **/docs**.',
        '',
        '### Requirements',
        '',
        'The "what to bring" tiles on the create form. Each is mapped to the',
        'activities it applies to by **slug** — `football`, `cricket` — because ids',
        'would not survive a reseed of user-service. An empty mapping means',
        'universal: it shows under every activity.',
        '',
        'Every requirement ships wearing a shared grey placeholder icon. Upload the',
        'real artwork whenever it is ready, one row at a time;',
        '`GET /admin/requirements?hasCustomIcon=false` is the outstanding list.',
        '',
        '### Tag moderation',
        '',
        'Anything a host types into "+ Add tag" goes onto their own hotspot',
        'immediately, but is **not** suggested to other hosts until it is approved.',
        'New phrases sit at `pending` until either enough separate hotspots carry',
        `them (\`TAG_APPROVAL_THRESHOLD\`, currently ${env.hotspot.tagApprovalThreshold}) or an admin approves them here.`,
        '',
        'Rejecting is terminal: the phrase can no longer be written by anyone. That',
        'is deliberate — without it, a tag removed here would be recreated by the',
        'next host who typed it. Hotspots already carrying the phrase keep it;',
        'those are the hosts\' own words on their own events.',
      ].join('\n'),
      license: { name: 'ISC' },
    },
    tags: [
      { name: 'Requirements', description: 'The create-form tiles: rows, activity mapping, icons' },
      { name: 'Tags', description: 'The moderation queue: approve, reject, curate' },
      { name: 'Payout accounts', description: 'Host payout accounts support must finish — the needs-support queue and attach' },
    ],
    components: {
      securitySchemes: { adminAuth },
      schemas: { ...sharedSchemas, ...adminSchemas },
    },
  },
  apis: [routeFile('admin.routes.js')],
});

const publicOptions = {
  explorer: true,
  customSiteTitle: 'Chum Hotspot Service Docs',
  // Keeps the Authorize token across reloads — without it every refresh means
  // pasting a JWT again, which is most of the friction in testing this by hand.
  swaggerOptions: { persistAuthorization: true },
};
const adminOptions = {
  explorer: true,
  customSiteTitle: 'Chum Hotspot Admin Docs',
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
