import crypto from 'node:crypto';

import { env } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { findState } from '../../utils/indianStates.js';
import { consoleSettings, payoutDelayHours } from '../../utils/consoleSettings.js';

/**
 * Razorpay, for Indian hosts.
 *
 * Called over HTTP rather than through the SDK, for the same reason
 * user-service is: one dependency fewer, and the three calls used here are a
 * POST with basic auth. Route (Razorpay's marketplace product) is what splits the
 * payment and pays the host; `transfers` on the order is how that is expressed.
 *
 * Every amount is in **paise**.
 */
const API = 'https://api.razorpay.com/v1';
/** Route linked accounts (host onboarding) live on v2; orders and refunds stay on v1. */
const API_V2 = 'https://api.razorpay.com/v2';

/**
 * Razorpay's `payment.method` to the vocabulary the pass screen prints.
 *
 * Almost a pass-through, which is the point of writing it out: the two values
 * that differ (`netbanking`, `emi`) are easy to assume are the same and are not,
 * and an unmapped value would reach `PAYMENT_METHODS` and fail the enum on the
 * one write that must not fail — the webhook that confirms a paid seat.
 */
const RAZORPAY_METHODS = {
  upi: 'upi',
  card: 'card',
  netbanking: 'netbanking',
  wallet: 'wallet',
  emi: 'emi',
  bank_transfer: 'bank_transfer',
};

const authHeader = () =>
  `Basic ${Buffer.from(`${env.payments.razorpay.keyId}:${env.payments.razorpay.keySecret}`).toString('base64')}`;

const request = async (path, { method = 'POST', body, base = API, timeoutMs = env.payments.timeoutMs } = {}) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: authHeader(), 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const json = await response.json().catch(() => ({}));

  if (!response.ok) {
    // Razorpay puts the useful sentence in error.description; the HTTP status
    // alone tells a host nothing they can act on.
    throw new ApiError(502, `Razorpay: ${json?.error?.description ?? response.status}`, {
      provider: 'razorpay',
      // Which field Razorpay objected to, when it says — the onboarding form marks
      // that input instead of toasting a sentence.
      field: json?.error?.field ?? null,
      code: json?.error?.code ?? null,
    });
  }

  return json;
};

export const razorpay = {
  name: 'razorpay',

  /**
   * The webhook secret counts as configuration, not as an optional extra.
   *
   * It used to check only the API keys, and that combination is the worst one
   * available: intents succeed, so a customer is charged for real — and the
   * capture webhook then throws inside `createHmac` on an undefined key,
   * answering 500. Razorpay retries a 500 indefinitely, `confirmSeat` never runs,
   * the seat sits at `reserved` until the hold expires, and the money is gone
   * with nothing to show for it. Silence in the one place that confirms a seat is
   * not a degraded mode, it is a hole.
   *
   * Requiring it here means an incomplete deployment fails at the *intent* call
   * with a 503 instead — which is the documented "settle with the host" path, and
   * the only honest answer when the seat cannot be confirmed afterwards.
   */
  isConfigured: () => razorpay.missingConfig().length === 0,

  /**
   * Which settings are absent, by environment-variable name.
   *
   * Named rather than counted because the 503 this feeds is read by whoever is
   * deploying, and "razorpay is not configured" sent them to check the API keys —
   * which were present. The whole failure was one missing webhook secret.
   */
  missingConfig: () =>
    [
      ['RAZORPAY_KEY_ID', env.payments.razorpay.keyId],
      ['RAZORPAY_KEY_SECRET', env.payments.razorpay.keySecret],
      ['RAZORPAY_WEBHOOK_SECRET', env.payments.razorpay.webhookSecret],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name),

  /**
   * `receipt` carries our participant id, so a payment can be traced back from
   * the Razorpay dashboard without a lookup table.
   *
   * `transfers` is the Route split: the host's linked account receives the
   * amount less the platform fee. Omitted when the host has no linked account
   * yet — the money then sits with the platform and is settled manually, which
   * is the honest behaviour while host onboarding is incomplete.
   *
   * **Held until the hotspot is over.** The transfer lands in the host's linked
   * account at capture but with `on_hold` set, and `on_hold_until` releases it
   * `PAYOUT_DELAY_HOURS` after `endsAt` — Razorpay releases it on its own, no
   * job here has to remember. Until then a refund can still pull it back
   * (`reverse_all` in `refund` below). This is what `payoutEtaAt` promised the
   * host all along; before, `on_hold: false` paid them the moment someone paid.
   */
  createIntent: async ({ payment, hotspot, hostAccountId, reuseOrderId }) => {
    /**
     * Pay tapped again on an open order: hand back the same order, with the
     * transfer and hold it was created with. A fresh order here would carry an
     * id no ledger row has, and its capture webhook would be dropped as an
     * unknown order — money taken, seat never confirmed.
     */
    if (reuseOrderId) {
      const order = await request(`/orders/${reuseOrderId}`, { method: 'GET' });
      return {
        providerOrderId: order.id,
        payoutAccountId: payment.payoutAccountId ?? null,
        payoutHoldUntil: payment.payoutHoldUntil ?? null,
        clientPayload: {
          provider: 'razorpay',
          keyId: env.payments.razorpay.keyId,
          orderId: order.id,
          amount: order.amount,
          currency: order.currency,
        },
      };
    }

    await consoleSettings(); // fresh holdHours from the console (AD-6)
    const holdUntil = payoutHoldUntil(hotspot);
    const order = await request('/orders', {
      body: {
        /**
         * The charge is the price **plus** the processing fee — ₹204, not ₹200.
         * The transfer below stays on `amountMinor` so the fee never reaches the
         * host's linked account: it covers a cost the platform is about to pay,
         * not a share of the host's takings.
         */
        amount: payment.chargedMinor,
        currency: payment.currency,
        receipt: String(payment.participant),
        notes: { hotspotId: String(hotspot._id), userId: payment.userId },
        ...(hostAccountId
          ? {
              transfers: [
                {
                  account: hostAccountId,
                  amount: payment.amountMinor - platformFee(payment.amountMinor),
                  currency: payment.currency,
                  on_hold: true,
                  on_hold_until: Math.floor(holdUntil.getTime() / 1000),
                },
              ],
            }
          : {}),
      },
    });

    return {
      providerOrderId: order.id,
      payoutAccountId: hostAccountId ?? null,
      payoutHoldUntil: hostAccountId ? holdUntil : null,
      // What the app hands to the Razorpay checkout SDK. The key id is publishable.
      clientPayload: {
        provider: 'razorpay',
        keyId: env.payments.razorpay.keyId,
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
      },
    };
  },

  /**
   * Verifies the webhook signature before a single field of the body is trusted.
   *
   * `timingSafeEqual` rather than `===`: comparing signatures with a short-circuit
   * comparison leaks how much of the signature was right, one byte at a time.
   */
  verifyWebhook: ({ headers, rawBody }) => {
    const signature = headers['x-razorpay-signature'];
    if (!signature) throw new ApiError(400, 'Missing webhook signature');

    const expected = crypto
      .createHmac('sha256', env.payments.razorpay.webhookSecret)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ApiError(400, 'Webhook signature does not match');
    }

    const body = JSON.parse(rawBody.toString('utf8'));
    const entity = body?.payload?.payment?.entity ?? {};

    /**
     * Host onboarding progress — `product.route.under_review`,
     * `.needs_clarification`, `.activated`, and the `account.*` family.
     *
     * Only the account id is taken from the body. The controller re-reads the
     * account from Razorpay rather than trusting the event's status, so a
     * delivery arriving out of order cannot move a host backwards.
     */
    const event = String(body.event ?? '');
    if (event.startsWith('product.route.') || event.startsWith('account.')) {
      const product = body?.payload?.merchant_product?.entity ?? {};
      const accountId = body.account_id ?? product.account_id ?? body?.payload?.account?.entity?.id ?? null;
      return {
        eventId: `${event}:${accountId}:${body.created_at ?? ''}`,
        type: 'payout_account',
        accountId,
        orderId: null,
        raw: body,
      };
    }

    /**
     * The Route transfer made from a captured order. Its id is what
     * `payoutStatus` reads — without it the payout screen could only ever say
     * `not_applicable`. `source` is the payment it came from.
     */
    if (event.startsWith('transfer.')) {
      const transfer = body?.payload?.transfer?.entity ?? {};
      return {
        eventId: `${event}:${transfer.id}`,
        type: 'transfer',
        transferId: transfer.id ?? null,
        paymentId: transfer.source ?? null,
        transferStatus: transfer.status ?? null,
        orderId: null,
        raw: body,
      };
    }

    /**
     * Refund progress — `refund.processed` and `refund.failed` move the Refund
     * Status screen past "Sent to your bank". Enable both events on the Razorpay
     * dashboard webhook, or the screen stops at "sent" forever.
     */
    if (String(body.event).startsWith('refund.')) {
      const refund = body?.payload?.refund?.entity ?? {};
      return {
        eventId: `${body.event}:${refund.id}`,
        type:
          body.event === 'refund.processed'
            ? 'refund_processed'
            : body.event === 'refund.failed'
              ? 'refund_failed'
              : 'other',
        refundId: refund.id ?? null,
        paymentId: refund.payment_id ?? null,
        orderId: null,
        failureReason: refund.status === 'failed' ? (refund.notes?.reason ?? 'The bank did not accept the refund') : null,
        raw: body,
      };
    }

    return {
      // Razorpay does not send a dedicated event id, so the payment id plus the
      // event name identifies the delivery. Two `payment.captured` events for one
      // payment are the same event redelivered, which is exactly what dedupe is for.
      eventId: `${body.event}:${entity.id ?? body?.payload?.order?.entity?.id}`,
      type: body.event === 'payment.captured' ? 'captured' : body.event === 'payment.failed' ? 'failed' : 'other',
      orderId: entity.order_id ?? body?.payload?.order?.entity?.id ?? null,
      paymentId: entity.id ?? null,
      /**
       * The rail, normalised to this service's vocabulary.
       *
       * Razorpay's `method` is already almost the right word — `upi`, `card`,
       * `netbanking`, `wallet`, `emi` — but mapping it here rather than storing it
       * raw is what keeps the provider's own shape behind one
       * field. Anything unrecognised becomes `other` instead of a token the pass
       * screen would print untranslated.
       */
      method: RAZORPAY_METHODS[entity.method] ?? (entity.method ? 'other' : null),
      failureReason: entity.error_description ?? null,
      failureCode: entity.error_code ?? null,
      failureReasonCode: entity.error_reason ?? null,
      // What the Refund Status screen prints as "Refunded to". Never a full number.
      payer: {
        vpa: entity.vpa ?? null,
        cardLast4: entity.card?.last4 ?? null,
        cardNetwork: entity.card?.network ?? null,
        bank: entity.bank ?? null,
        wallet: entity.wallet ?? null,
      },
      raw: body,
    };
  },

  /**
   * `reverse_all` pulls the host's share back out of their linked account in the
   * same call. Without it the attendee was refunded from the platform's balance
   * while the host kept the transfer — the refund was paid twice, once by the
   * wrong party. Only sent when there was a transfer to reverse.
   */
  refund: async ({ payment, amountMinor, reference }) => {
    /**
     * `pay_LOCAL…` is minted by the development payment endpoint when it was not
     * handed a real id. Razorpay has never heard of it and answers 404, which
     * read to a tester as "refunds are broken". No money moved for a simulated
     * capture, so in development the refund is simulated too; anywhere else the
     * id cannot exist, and the error says what it is instead of "404".
     */
    if (String(payment.providerPaymentId ?? '').startsWith('pay_LOCAL')) {
      if (env.nodeEnv !== 'development') {
        throw new Error('Simulated payment (pay_LOCAL…) — there is nothing at Razorpay to refund');
      }
      return { refundId: `rfnd_LOCAL${String(payment.providerPaymentId).slice(9)}`, amountMinor };
    }

    const refund = await request(`/payments/${payment.providerPaymentId}/refund`, {
      body: {
        amount: amountMinor,
        speed: 'normal',
        ...(payment.payoutAccountId ? { reverse_all: 1 } : {}),
        ...(reference ? { receipt: reference, notes: { reference } } : {}),
      },
    });
    return { refundId: refund.id, amountMinor: refund.amount };
  },

  /**
   * Route settles to the host's linked account on Razorpay's own schedule, so
   * there is nothing for this service to trigger — it only reports.
   */
  payoutStatus: async ({ transferId }) => {
    if (!transferId) return { status: 'not_applicable', settledAt: null };
    const transfer = await request(`/transfers/${transferId}`, { method: 'GET' });
    return {
      status: transfer.settlement_status === 'settled' ? 'settled' : 'pending',
      settledAt: transfer.settled_at ? new Date(transfer.settled_at * 1000) : null,
    };
  },

  /**
   * Report hold: PATCH /transfers/:id (Razorpay "modify settlement hold").
   *   onHold true, no until -> held with no release date.
   *   onHold true, until    -> held until that time (the original release).
   *   onHold false          -> released now.
   * A simulated payment (pay_LOCAL…, or no real transfer) in development has
   * nothing at Razorpay, so the call is simulated, like refunds.
   */
  setTransferHold: async ({ payment, onHold, until }) => {
    const transferId = payment.payoutTransferId;
    const simulated = String(payment.providerPaymentId ?? '').startsWith('pay_LOCAL') || String(transferId ?? '').startsWith('trf_LOCAL');
    if (simulated) {
      if (env.nodeEnv !== 'development') throw new Error('Simulated payment (pay_LOCAL…) - nothing at Razorpay to hold');
      return { simulated: true };
    }
    if (!transferId) throw new Error('Transfer id not known yet');
    const transfer = await request(`/transfers/${transferId}`, {
      method: 'PATCH',
      body: { on_hold: onHold ? 1 : 0, ...(onHold && until ? { on_hold_until: Math.floor(new Date(until).getTime() / 1000) } : {}) },
    });
    return { simulated: false, onHold: Boolean(transfer.on_hold), settlementStatus: transfer.settlement_status ?? null };
  },

  /**
   * The payments made against an order, newest first as Razorpay returns them.
   * Used by the development callback to find the real `pay_...` when the app
   * paid through the sheet but did not pass the id on.
   */
  orderPayments: async (orderId) => {
    const json = await request(`/orders/${orderId}/payments`, { method: 'GET' });
    return json.items ?? [];
  },

  /** The Route transfers a captured payment produced — read once, at capture. */
  paymentTransfers: async (paymentId) => {
    const json = await request(`/payments/${paymentId}/transfers`, { method: 'GET' });
    return json.items ?? [];
  },

  /**
   * Host onboarding — Razorpay Route linked accounts, v2 API.
   *
   * Four calls, run in this order by `utils/payoutAccount.js`; each is thin on
   * purpose so the resume logic lives in one place. Amounts never appear here:
   * this is who the host is, not what they are paid.
   */
  linkedAccount: {
    /** POST /v2/accounts — `business_type` is always `individual` (ruled 2026-09-25). */
    create: (host) =>
      request('/accounts', {
        base: API_V2,
        // See accountCreateTimeoutMs — a create we stop waiting for may still succeed.
        timeoutMs: env.payments.razorpay.accountCreateTimeoutMs,
        body: {
          email: host.email,
          phone: host.phone,
          type: 'route',
          reference_id: host.referenceId,
          legal_business_name: host.legalName,
          business_type: 'individual',
          contact_name: host.legalName,
          profile: {
            category: env.payments.razorpay.accountCategory,
            subcategory: env.payments.razorpay.accountSubcategory,
            addresses: { registered: toRazorpayAddress(host.address) },
          },
        },
      }),

    /** PATCH /v2/accounts/:id — name, phone and address after a clarification. */
    update: (accountId, host) =>
      request(`/accounts/${accountId}`, {
        base: API_V2,
        method: 'PATCH',
        body: {
          ...(host.phone ? { phone: host.phone } : {}),
          ...(host.legalName ? { legal_business_name: host.legalName, contact_name: host.legalName } : {}),
          ...(host.address ? { profile: { addresses: { registered: toRazorpayAddress(host.address) } } } : {}),
        },
      }),

    fetch: (accountId) => request(`/accounts/${accountId}`, { base: API_V2, method: 'GET' }),

    /** POST /v2/accounts/:id/stakeholders — the individual themself; PAN goes here. */
    createStakeholder: (accountId, host) =>
      request(`/accounts/${accountId}/stakeholders`, {
        base: API_V2,
        body: stakeholderBody(host),
      }),

    updateStakeholder: (accountId, stakeholderId, host) =>
      request(`/accounts/${accountId}/stakeholders/${stakeholderId}`, {
        base: API_V2,
        method: 'PATCH',
        body: stakeholderBody(host),
      }),

    /** POST /v2/accounts/:id/products — asks for Route on the account. */
    requestProduct: (accountId) =>
      request(`/accounts/${accountId}/products`, {
        base: API_V2,
        body: { product_name: 'route', tnc_accepted: true },
      }),

    /** PATCH /v2/accounts/:id/products/:pid — where the money settles. Bank or UPI, never both. */
    configureProduct: (accountId, productId, settlement) =>
      request(`/accounts/${accountId}/products/${productId}`, {
        base: API_V2,
        method: 'PATCH',
        body: {
          ...(settlement.method === 'upi'
            ? {
                settlement_accounts: [
                  {
                    method: 'upi',
                    upi: {
                      vpa: settlement.vpa,
                      beneficiary_name: settlement.beneficiaryName,
                      currency: 'INR',
                      is_default: true,
                    },
                  },
                ],
              }
            : {
                settlements: {
                  account_number: settlement.accountNumber,
                  ifsc_code: settlement.ifsc,
                  beneficiary_name: settlement.beneficiaryName,
                },
              }),
          tnc_accepted: true,
        },
      }),

    fetchProduct: (accountId, productId) =>
      request(`/accounts/${accountId}/products/${productId}`, { base: API_V2, method: 'GET' }),
  },
};

/** The picker sends a code ("MH"); Razorpay is given the name in capitals ("MAHARASHTRA"), the form live accounts were made with. */
const razorpayState = (state) => (findState(state)?.name ?? String(state)).toUpperCase();

const toRazorpayAddress = (address) => ({
  street1: address.street1,
  ...(address.street2 ? { street2: address.street2 } : {}),
  city: address.city,
  state: razorpayState(address.state),
  postal_code: address.postalCode,
  country: 'IN',
});

const stakeholderBody = (host) => ({
  name: host.legalName,
  email: host.email,
  ...(host.phone ? { phone: { primary: host.phone } } : {}),
  ...(host.address
    ? {
        addresses: {
          residential: {
            street: [host.address.street1, host.address.street2].filter(Boolean).join(', '),
            city: host.address.city,
            state: razorpayState(host.address.state),
            postal_code: host.address.postalCode,
            country: 'IN',
          },
        },
      }
    : {}),
  ...(host.pan ? { kyc: { pan: host.pan } } : {}),
});

/** When the host's share is released: `endsAt` + `PAYOUT_DELAY_HOURS`. */
const payoutHoldUntil = (hotspot) => {
  const end = hotspot.endsAt ? new Date(hotspot.endsAt).getTime() : Date.now();
  return new Date(Math.max(end, Date.now()) + payoutDelayHours() * 3600_000);
};

/** The platform's cut, in paise. Zero while the product is finding its feet. */
const platformFee = (amountMinor) =>
  Math.round((amountMinor * env.payments.platformFeePercent) / 100);
