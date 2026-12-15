/**
 * Fires a signed Razorpay webhook at the local hotspot-service.
 *
 * Razorpay cannot reach a laptop, so on a dev machine the money half of the flow
 * has no way to complete: the payment sheet closes, nothing calls back, and the
 * seat stays `reserved` until its hold lapses. This sends the callback that the
 * provider would have sent.
 *
 * It is **not** a bypass. The body is signed with the same
 * `RAZORPAY_WEBHOOK_SECRET` the service verifies against, so the real signature
 * check, the real dedupe and the real `confirmSeat` all run. A wrong secret is
 * rejected here exactly as it would be in production.
 *
 * Posted straight at the service port, never the gateway: `/webhooks` is
 * deliberately absent from the proxy registry because a proxy that re-encodes the
 * body invalidates a signature computed over the original bytes.
 *
 *   node tools/razorpayWebhook.mjs <orderId> [--fail] [--new] [--method upi]
 *
 * `orderId` is the `orderId` from POST /hotspots/{id}/payment/intent.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(root, '..', 'services', 'hotspot-service', '.env');

/**
 * Read straight from the service's own .env rather than taking the secret as an
 * argument. A secret typed on the command line is a secret in the shell history,
 * and one that has drifted from the service's is a signature mismatch that looks
 * like a code bug.
 */
const readEnv = (key) => {
  if (process.env[key]) return process.env[key];
  if (!fs.existsSync(envPath)) return null;
  const line = fs
    .readFileSync(envPath, 'utf8')
    .split(/\r?\n/)
    .find((row) => row.trim().startsWith(`${key}=`));
  if (!line) return null;

  /**
   * Parsed the way dotenv parses it, not merely "everything after the =".
   *
   * A trailing `# comment` and wrapping quotes are both stripped by dotenv, so a
   * reader that keeps them signs with a different string than the service
   * verifies with — which surfaces as "Webhook signature does not match" and
   * reads exactly like a broken secret rather than a broken parser.
   */
  const value = line
    .slice(line.indexOf('=') + 1)
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2');

  return value || null;
};

const args = process.argv.slice(2);
const orderId = args.find((a) => !a.startsWith('--'));
const failed = args.includes('--fail');
const fresh = args.includes('--new');
const methodFlag = args[args.indexOf('--method') + 1];
const method = args.includes('--method') ? methodFlag : 'upi';

if (!orderId) {
  console.error('Usage: node tools/razorpayWebhook.mjs <orderId> [--fail] [--new] [--method upi|card|netbanking|wallet]');
  process.exit(1);
}

const secret = readEnv('RAZORPAY_WEBHOOK_SECRET');
if (!secret) {
  console.error(
    'RAZORPAY_WEBHOOK_SECRET is not set in services/hotspot-service/.env.\n' +
      'Any value works locally — it only has to match what the service verifies with.\n' +
      'Set it, restart hotspot-service, then run this again.'
  );
  process.exit(1);
}

const port = readEnv('PORT') ?? '4003';
// Everything in this service, webhooks included, is mounted under the API prefix
// — the path is /api/v1/webhooks/..., not /webhooks/....
const apiPrefix = readEnv('API_PREFIX') ?? '/api/v1';

/**
 * Only the fields `verifyWebhook` and `confirmSeat` actually read. A faithful
 * copy of Razorpay's full entity would be mostly noise, and noise in a fixture is
 * indistinguishable from something load-bearing.
 */
const body = JSON.stringify({
  event: failed ? 'payment.failed' : 'payment.captured',
  payload: {
    payment: {
      entity: {
        /**
         * Derived from the order, not the clock, so re-running the same command
         * is a **redelivery** rather than a second payment.
         *
         * Razorpay identifies a delivery by payment id plus event name, so a
         * fresh id every run made the dedupe path untestable — the duplicate that
         * production has to survive never occurred locally. Pass `--new` for a
         * genuinely distinct payment.
         */
        id: fresh
          ? `pay_LOCAL${Date.now().toString(36).toUpperCase()}`
          : `pay_LOCAL${crypto.createHash('sha1').update(orderId).digest('hex').slice(0, 12).toUpperCase()}`,
        order_id: orderId,
        method,
        status: failed ? 'failed' : 'captured',
        ...(failed ? { error_description: 'Simulated failure from tools/razorpayWebhook.mjs' } : {}),
      },
    },
  },
});

const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
const url = `http://127.0.0.1:${port}${apiPrefix}/webhooks/payments/razorpay`;

const response = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': signature },
  body,
});

const text = await response.text();
console.log(`${failed ? 'payment.failed' : 'payment.captured'} -> ${url}`);
console.log(`HTTP ${response.status}  ${text}`);

/**
 * "Ignored" and "Unknown order" are 200s, because a provider that gets a 4xx
 * retries for hours. Locally that reads as success when nothing happened, so it
 * is called out rather than left to the exit code.
 */
if (text.includes('Unknown order')) {
  console.log('\nThe service has no payment row for that orderId — check you pasted the one from /payment/intent.');
}
