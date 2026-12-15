/**
 * What happens to a join request when the payment hold behind it runs out.
 *
 * The rule this pins down: a lapsed hold is **not** an approval any more. The
 * seat goes back to the pool, the request moves to `expired`, and the person is
 * free to ask again — which is the whole point, because one person may only ever
 * hold one request per hotspot, so a row stuck at `approved` was a dead end with
 * no way back in.
 *
 * Runs against a **scratch database of its own**, named per run and dropped in
 * `after()`. It never reads or writes the database the service normally uses:
 * `MONGO_URI` is reused only for the cluster credentials, with the database name
 * replaced. Point `MONGO_TEST_URI` at somewhere else to override that entirely.
 *
 * user-service and notification-service are not needed. Both clients log a
 * warning and carry on when they cannot be reached, which is the behaviour the
 * request flow already depends on, so the test exercises the real controller
 * rather than a stub of it.
 *
 *   npm test        (from services/hotspot-service)
 */
import 'dotenv/config';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import mongoose from 'mongoose';

import { createJoinRequest } from '../src/controllers/joinRequest.controller.js';
import { Hotspot } from '../src/models/hotspot.model.js';
import { JoinRequest } from '../src/models/joinRequest.model.js';
import { Participant } from '../src/models/participant.model.js';
import { releaseExpiredHolds } from '../src/utils/holds.js';

const HOST = 'host_test_user';
const GUEST = 'guest_test_user';

const scratchUri = () => {
  if (process.env.MONGO_TEST_URI) return process.env.MONGO_TEST_URI;
  const uri = process.env.MONGO_URI;
  if (!uri) return null;
  // Same cluster, different database. The name carries the clock so two runs —
  // or two people running this at once — cannot land in each other's data.
  return uri.replace(/\/([^/?]+)(\?|$)/, `/waves_test_${Date.now()}$2`);
};

/**
 * `asyncHandler` deliberately does not return its promise: Express ignores the
 * return value, so the controller is fire-and-forget. Awaiting the handler
 * directly therefore resolves *before* it has touched the database. This settles
 * on whichever of `res.json` or `next` the handler actually reaches.
 */
const call = (handler, req) =>
  new Promise((resolve, reject) => {
    let statusCode = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { resolve({ statusCode, body }); return this; },
    };
    handler(req, res, (error) => (error ? reject(error) : resolve({ statusCode, body: null })));
  });

const asGuest = (message) => ({
  params: {},
  body: { message },
  query: {},
  user: { id: GUEST, role: 'user' },
  accessToken: 'user-service-is-optional-here',
  headers: {},
  get: () => undefined,
});

/** A published, paid hotspot with one seat held and the hold already lapsed. */
const seedExpiredHold = async () => {
  const startsAt = new Date(Date.now() + 2 * 24 * 3600_000);

  const hotspot = await Hotspot.create({
    hostUserId: HOST,
    name: 'Football match',
    startsAt,
    endsAt: new Date(startsAt.getTime() + 2 * 3600_000),
    maxSpots: 4,
    joinedCount: 1,
    status: 'published',
    visibility: 'public',
    location: {
      name: 'Aryan stadium',
      city: 'Mumbai',
      point: { type: 'Point', coordinates: [72.88, 19.08] },
    },
    pricing: { mode: 'paid', currency: 'INR', totalCost: 800 },
    category: { id: 'cat_sports', slug: 'sports', label: 'Sports' },
    activity: { id: 'act_football', slug: 'football', label: 'Football' },
  });

  await Participant.create({
    hotspot: hotspot._id,
    userId: GUEST,
    role: 'member',
    status: 'reserved',
    payment: {
      status: 'pending',
      amount: 200,
      currency: 'INR',
      holdExpiresAt: new Date(Date.now() - 60_000),
    },
  });

  const request = await JoinRequest.create({
    hotspot: hotspot._id,
    hostUserId: HOST,
    userId: GUEST,
    status: 'approved',
    decidedAt: new Date(Date.now() - 7 * 3600_000),
    decidedBy: HOST,
    message: 'Played 5-a-side for years',
  });

  return { hotspot, request };
};

const uri = scratchUri();

describe('a join request whose payment hold expires', { skip: uri ? false : 'MONGO_URI is not set' }, () => {
  before(async () => {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
    // A fresh database builds its indexes in the background; the re-request tests
    // depend on the unique (hotspot, userId) index, so wait for it.
    await Promise.all([JoinRequest.init(), Participant.init()]);
  });

  after(async () => {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('gives the seat back and stamps the request expired', async () => {
    const { hotspot, request } = await seedExpiredHold();

    const freed = await releaseExpiredHolds(hotspot._id, { notifyHolders: false });
    assert.equal(freed, 1, 'one seat should have been released');

    const [participant, after_, hotspotNow] = await Promise.all([
      Participant.findOne({ hotspot: hotspot._id, userId: GUEST }),
      JoinRequest.findById(request._id),
      Hotspot.findById(hotspot._id),
    ]);

    assert.equal(participant.status, 'expired');
    assert.equal(hotspotNow.joinedCount, 0, 'the seat is back in the pool');
    assert.notEqual(after_.status, 'approved', 'a lapsed hold is not an approval');
    assert.equal(after_.status, 'expired');
    // The host did approve, and that record is not what expired. The Request
    // Status timeline still prints "Host approved" above the failed payment row.
    assert.ok(after_.decidedAt, 'decidedAt survives the expiry');
  });

  it('leaves the host Approved tab and its count', async () => {
    const { hotspot } = await seedExpiredHold();
    await releaseExpiredHolds(hotspot._id, { notifyHolders: false });

    // The same filter listRequestsForHotspot counts `counts.approved` with.
    const approved = await JoinRequest.countDocuments({ hotspot: hotspot._id, status: 'approved' });
    assert.equal(approved, 0);
  });

  it('lets the same person ask again, reopening the one row they may have', async () => {
    const { hotspot, request } = await seedExpiredHold();
    await releaseExpiredHolds(hotspot._id, { notifyHolders: false });

    const req = asGuest('Asking again after my hold ran out');
    req.params.id = String(hotspot._id);

    const { statusCode, body } = await call(createJoinRequest, req);
    assert.equal(statusCode, 202, 'a request is accepted, not a join');
    assert.equal(body.success, true);

    const [reopened, rows, hotspotNow] = await Promise.all([
      JoinRequest.findById(request._id),
      JoinRequest.countDocuments({ hotspot: hotspot._id, userId: GUEST }),
      Hotspot.findById(hotspot._id),
    ]);

    assert.equal(reopened.status, 'pending', 'back in the host queue');
    assert.equal(rows, 1, 'the same row is reused — one request per person per hotspot');
    assert.equal(reopened.message, 'Asking again after my hold ran out', 'the new note replaces the old');
    assert.equal(reopened.decidedAt, null, 'the old decision is cleared');
    assert.equal(hotspotNow.joinPolicy.pendingRequestCount, 1, 'the host badge is back to 1');
  });

  it('still refuses a re-request after the host declined', async () => {
    const { hotspot, request } = await seedExpiredHold();
    // The seat has to be gone first, or the refusal would be "you are already on
    // this hotspot" — a different rule, and not the one under test.
    await releaseExpiredHolds(hotspot._id, { notifyHolders: false });
    await JoinRequest.updateOne({ _id: request._id }, { $set: { status: 'declined' } });

    const req = asGuest('Please reconsider');
    req.params.id = String(hotspot._id);

    await assert.rejects(
      () => call(createJoinRequest, req),
      (error) => {
        assert.equal(error.statusCode, 409);
        assert.match(error.message, /declined/i);
        return true;
      },
      'declined is the one terminal status'
    );
  });
});
