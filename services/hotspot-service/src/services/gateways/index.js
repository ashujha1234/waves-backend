import { ApiError } from '../../utils/ApiError.js';

import { razorpay } from './razorpay.js';

/**
 * One interface, one provider: Razorpay.
 *
 * Stripe was removed on 30 Oct 2026 — every host is paid in INR through Razorpay
 * (UPI carries zero MDR in India, which matters at a ₹125 split), and payout
 * accounts are Indian bank accounts already. The registry stays so a second
 * provider can be added back behind the same four operations.
 *
 *   createIntent({ payment, hotspot, participant })  -> { providerOrderId, clientPayload }
 *   verifyWebhook({ headers, rawBody })              -> { eventId, type, orderId, paymentId, raw }
 *   refund({ payment, amountMinor })                 -> { refundId, amountMinor }
 *   payoutStatus({ hotspot })                        -> { status, settledAt }
 */
const PROVIDERS = { razorpay };

/**
 * Every host settles in INR through Razorpay, whatever `hostCountry` says.
 *
 * Kept as a function of the host so callers do not change if a second provider
 * returns: the host is who gets paid, so the host's country is what would pick it.
 */
export const providerForHost = () => 'razorpay';

export const gatewayFor = (name) => {
  const gateway = PROVIDERS[name];
  // 404, not 500: the usual caller is a webhook naming a provider this service
  // does not have (a leftover Stripe endpoint, say), which is not a server fault.
  if (!gateway) throw new ApiError(404, `Unknown payment provider "${name}"`);
  if (!gateway.isConfigured()) {
    /**
     * The message names the missing variables, because the previous one — "set
     * its API keys" — sent people to check keys that were already there. The
     * actual fault was a single absent webhook secret, and a deployment in that
     * state can charge a customer and never confirm their seat.
     */
    throw new ApiError(
      503,
      `${name} is not fully configured on this deployment — missing ${gateway
        .missingConfig()
        .join(', ')}. Payments are refused until all of them are set, because a gateway that cannot verify its webhook cannot confirm a seat it has already charged for.`,
      { provider: name, missing: gateway.missingConfig() }
    );
  }
  return gateway;
};

/** Which providers actually have credentials, for the health report. */
export const configuredProviders = () =>
  Object.entries(PROVIDERS)
    .filter(([, gateway]) => gateway.isConfigured())
    .map(([name]) => name);
