/**
 * The fixes from the 1 Oct 2026 hotspot QA run (docs/qa-backend-fixes.html).
 *
 * Pins down the money rules that run found broken:
 *
 *   - a cancelled hotspot takes no payment and issues no pass, even for a seat
 *     held from before the cancel, and even when the sheet is paid after it;
 *   - cancelling closes held seats, open orders and pending requests;
 *   - a refused refund no longer traps a guest on a hotspot, and is retried;
 *   - the cancel response and apology say when a refund failed.
 *
 * Same setup as joinRequest.expiry.test.mjs: a scratch database of its own,
 * dropped in `after()`. Refund failures are produced by making Razorpay's
 * `refund` throw for the length of one test (`refusingRefunds`), and successes
 * with a `pay_LOCAL…` Razorpay id, which development refunds without calling
 * Razorpay.
 *
 *   npm test        (from services/hotspot-service)
 */
import 'dotenv/config';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import mongoose from 'mongoose';

import { env } from '../src/config/env.js';
import { cancelHotspot, leaveHotspot } from '../src/controllers/hotspot.controller.js';
import { createPaymentIntent, handleWebhook } from '../src/controllers/payment.controller.js';
import { Hotspot } from '../src/models/hotspot.model.js';
import { JoinRequest } from '../src/models/joinRequest.model.js';
import { Participant } from '../src/models/participant.model.js';
import { Payment } from '../src/models/payment.model.js';
import { razorpay } from '../src/services/gateways/razorpay.js';
import { bucketFor } from '../src/utils/attendeeState.js';
import { retryFailedRefunds } from '../src/utils/refunds.js';

const HOST = 'qa_host_user';
const GUEST = 'qa_guest_user';
const OTHER = 'qa_other_user';

const scratchUri = () => {
  if (process.env.MONGO_TEST_URI) return process.env.MONGO_TEST_URI;
  const uri = process.env.MONGO_URI;
  if (!uri) return null;
  return uri.replace(/\/([^/?]+)(\?|$)/, `/waves_test_qa_${Date.now()}$2`);
};

/** Settles on `res.json` or `next`, like the helper in joinRequest.expiry.test.mjs. */
const call = (handler, req) =>
  new Promise((resolve, reject) => {
    let statusCode = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { resolve({ statusCode, body }); return this; },
    };
    handler(req, res, (error) => (error ? reject(error) : resolve({ statusCode, body: null })));
  });

const as = (userId, { params = {}, body = {} } = {}) => ({
  params,
  body,
  query: {},
  user: { id: userId, role: 'user' },
  accessToken: 'user-service-is-optional-here',
  headers: {},
  get: () => undefined,
});

let orderSeq = 0;

const seedPaidHotspot = async () => {
  const startsAt = new Date(Date.now() + 2 * 24 * 3600_000);
  return Hotspot.create({
    hostUserId: HOST,
    name: `QA hotspot ${(orderSeq += 1)}`,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 2 * 3600_000),
    maxSpots: 10,
    joinedCount: 1,
    status: 'published',
    visibility: 'public',
    location: { name: 'Shivaji Park', city: 'Mumbai', point: { type: 'Point', coordinates: [72.84, 19.03] } },
    pricing: { mode: 'paid', currency: 'INR', totalCost: 2000, splitPerPerson: 200 },
    category: { id: 'cat_sports', slug: 'sports', label: 'Sports' },
    activity: { id: 'act_football', slug: 'football', label: 'Football' },
  });
};

const seedSeat = (hotspot, { status, paid }) =>
  Participant.create({
    hotspot: hotspot._id,
    userId: GUEST,
    role: 'member',
    status,
    payment: {
      status: paid ? 'paid' : 'pending',
      amount: 200,
      currency: 'INR',
      holdExpiresAt: paid ? null : new Date(Date.now() + 3 * 3600_000),
      refundCutoffHours: 1,
      ...(paid ? { paidAt: new Date(), method: 'netbanking' } : {}),
    },
  });

const seedPayment = (hotspot, participant, { status, provider = 'razorpay', providerPaymentId = null }) =>
  Payment.create({
    hotspot: hotspot._id,
    participant: participant._id,
    userId: GUEST,
    provider,
    providerOrderId: `order_QA${Date.now()}${(orderSeq += 1)}`,
    providerPaymentId,
    amountMinor: 20000,
    processingFeeMinor: 400,
    currency: 'INR',
    status,
    ...(status === 'captured' ? { capturedAt: new Date() } : {}),
  });

/** Runs `fn` with Razorpay refusing every refund, then puts the real one back. */
const refusingRefunds = async (fn) => {
  const real = razorpay.refund;
  razorpay.refund = async () => { throw new Error('QA: refund refused by the provider'); };
  try {
    return await fn();
  } finally {
    razorpay.refund = real;
  }
};

/** A signed `payment.captured` delivery, as Razorpay would send it. */
const capturedWebhook = (orderId, paymentId) => {
  const rawBody = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: paymentId, order_id: orderId, method: 'netbanking', status: 'captured' } } },
  });
  const signature = crypto.createHmac('sha256', env.payments.razorpay.webhookSecret).update(rawBody).digest('hex');
  return {
    params: { provider: 'razorpay' },
    headers: { 'x-razorpay-signature': signature },
    rawBody,
    body: JSON.parse(rawBody),
  };
};

const uri = scratchUri();
const skip = !uri ? 'MONGO_URI is not set' : !env.payments.razorpay.webhookSecret ? 'Razorpay is not configured' : false;

describe('QA run fixes — cancel, pay, leave, refund', { skip }, () => {
  before(async () => {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
    // Wait for the unique indexes a fresh database builds in the background.
    await Promise.all([JoinRequest.init(), Participant.init(), Payment.init()]);
  });

  after(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('cancel closes held seats, open orders and pending requests (#20, #11)', async () => {
    const hotspot = await seedPaidHotspot();
    const seat = await seedSeat(hotspot, { status: 'reserved', paid: false });
    const order = await seedPayment(hotspot, seat, { status: 'created' });
    const pending = await JoinRequest.create({ hotspot: hotspot._id, hostUserId: HOST, userId: OTHER, status: 'pending' });

    const { statusCode, body } = await call(
      cancelHotspot,
      as(HOST, { params: { id: String(hotspot._id) }, body: { notify: false } })
    );
    assert.equal(statusCode, 200);
    assert.equal(body.data.refundWarning, null, 'nothing was paid, so nothing failed');

    const [seatNow, orderNow, requestNow, hotspotNow] = await Promise.all([
      Participant.findById(seat._id),
      Payment.findById(order._id),
      JoinRequest.findById(pending._id),
      Hotspot.findById(hotspot._id),
    ]);
    assert.equal(seatNow.status, 'expired', 'the hold is released');
    assert.equal(orderNow.status, 'failed', 'the open order is closed');
    assert.equal(requestNow.status, 'expired', 'the pending request leaves the host inbox');
    assert.equal(hotspotNow.joinPolicy.pendingRequestCount, 0);
  });

  it('refuses a payment intent on a cancelled hotspot (#20)', async () => {
    const hotspot = await seedPaidHotspot();
    await seedSeat(hotspot, { status: 'reserved', paid: false });
    await Hotspot.updateOne({ _id: hotspot._id }, { $set: { status: 'cancelled' } });

    await assert.rejects(
      call(createPaymentIntent, as(GUEST, { params: { id: String(hotspot._id) } })),
      (error) => error.statusCode === 409 && /cancelled/.test(error.message)
    );
  });

  it('refunds a capture that lands after the cancel, and issues no pass (#20)', async () => {
    const hotspot = await seedPaidHotspot();
    const seat = await seedSeat(hotspot, { status: 'reserved', paid: false });
    const order = await seedPayment(hotspot, seat, { status: 'created' });
    await call(cancelHotspot, as(HOST, { params: { id: String(hotspot._id) }, body: { notify: false } }));

    // The sheet was open before the cancel and the guest paid anyway.
    const { statusCode } = await call(handleWebhook, capturedWebhook(order.providerOrderId, 'pay_LOCALQA0001'));
    assert.equal(statusCode, 200);

    const [seatNow, orderNow] = await Promise.all([Participant.findById(seat._id), Payment.findById(order._id)]);
    assert.notEqual(seatNow.status, 'going', 'no confirmed seat, so no entry pass');
    assert.equal(orderNow.status, 'refunded');
    assert.equal(orderNow.refund.status, 'processing');
    assert.equal(orderNow.refund.amountMinor, 20400, 'the whole charge goes back, fee included');
    assert.equal(orderNow.refund.reason, 'hotspot_cancelled');
  });

  it('lets a guest leave when the refund is refused, then the retry pays it (#16, #22)', async () => {
    const hotspot = await seedPaidHotspot();
    const seat = await seedSeat(hotspot, { status: 'going', paid: true });
    const payment = await seedPayment(hotspot, seat, { status: 'captured', provider: 'razorpay', providerPaymentId: 'pay_LOCALQA0002' });

    const { statusCode, body } = await refusingRefunds(() =>
      call(leaveHotspot, as(GUEST, { params: { id: String(hotspot._id) } }))
    );
    assert.equal(statusCode, 200, 'the leave goes through instead of a 502');
    assert.equal(body.data.refund.refunded, false);
    assert.equal(body.data.refund.pending, true);
    assert.equal(body.data.refund.amount, 200);

    const [seatNow, hotspotNow, paymentNow] = await Promise.all([
      Participant.findById(seat._id),
      Hotspot.findById(hotspot._id),
      Payment.findById(payment._id),
    ]);
    assert.equal(seatNow.status, 'left', 'kept, not deleted — it records what is owed');
    assert.equal(seatNow.payment.status, 'paid');
    assert.equal(hotspotNow.joinedCount, 0, 'the seat is given back');
    assert.equal(paymentNow.refund.status, 'failed');

    // The provider would now accept it.
    const summary = await retryFailedRefunds(hotspotNow);
    assert.equal(summary.sent, 1);

    const [seatAfter, paymentAfter] = await Promise.all([Participant.findById(seat._id), Payment.findById(payment._id)]);
    assert.equal(seatAfter.payment.status, 'refunded');
    assert.equal(paymentAfter.status, 'refunded');
    assert.equal(paymentAfter.refund.reason, 'left_before_cutoff', 'the original reason is kept');
  });

  it('says so when a cancel refund fails, and the apology does not promise it (#18)', async () => {
    const hotspot = await seedPaidHotspot();
    const seat = await seedSeat(hotspot, { status: 'going', paid: true });
    await seedPayment(hotspot, seat, { status: 'captured', provider: 'razorpay', providerPaymentId: 'pay_LOCALQA_CANCEL' });

    const { statusCode, body } = await refusingRefunds(() =>
      call(cancelHotspot, as(HOST, { params: { id: String(hotspot._id) }, body: { notify: false } }))
    );
    assert.equal(statusCode, 200);
    assert.equal(body.data.refundsFailed, 1);
    assert.equal(body.data.refundWarning.failed, 1);
    assert.match(body.message, /could not be sent/);
    assert.doesNotMatch(body.data.message, /You'll receive a refund/);
    assert.match(body.data.message, /being processed/);
  });

  it('files requests on a finished hotspot under Past', () => {
    assert.equal(bucketFor('expired', { hasEnded: true }), 'past');
    assert.equal(bucketFor('declined', { hasEnded: true }), 'past');
    assert.equal(bucketFor('expired', { hasEnded: false }), 'requests');
    assert.equal(bucketFor('awaiting_host', { hasEnded: false }), 'requests');
  });
});
