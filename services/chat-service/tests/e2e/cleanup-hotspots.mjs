/**
 * Removes the hotspots slice8b.mjs made, and nothing else, from the shared
 * hotspot database:
 *   - name starts with "E2E chat ", host is a test account, made since <start>
 * and every row hanging off them (seats, requests, the cancel-limit ledger row
 * a test cancel writes, views, invites, payments), plus hotspot notifications
 * for the test accounts since <start>. Lists what it found before deleting.
 *
 *   node tests/e2e/cleanup-hotspots.mjs <ISO start time>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import mongoose from 'mongoose';

import { TEST_USERS } from './accounts.mjs';

const CHAT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const since = new Date(process.argv[2] ?? '');
if (Number.isNaN(since.getTime())) {
  console.error('Usage: node tests/e2e/cleanup-hotspots.mjs <ISO start time>');
  process.exit(1);
}
const envOf = (dir) =>
  Object.fromEntries(
    fs.readFileSync(path.join(dir, '.env'), 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  );
const ids = Object.values(TEST_USERS);
const hs = await mongoose.createConnection(envOf(path.join(CHAT, '../hotspot-service')).MONGO_URI).asPromise();
const notif = await mongoose.createConnection(envOf(path.join(CHAT, '../notification-service')).MONGO_URI).asPromise();

const found = await hs.db
  .collection('hotspots')
  .find({ name: /^E2E chat /, hostUserId: { $in: ids }, createdAt: { $gte: since } })
  .project({ _id: 1, name: 1, hostUserId: 1, status: 1 })
  .toArray();
for (const h of found) console.log(`  hotspot ${h._id} "${h.name}" host ${h.hostUserId} ${h.status}`);
const hotspotIds = found.map((h) => h._id);

const out = {};
for (const col of ['participants', 'joinrequests', 'hostcancellations', 'hotspotviews', 'hotspotinvites', 'payments', 'savedhotspots', 'reviews']) {
  out[col] = (await hs.db.collection(col).deleteMany({ hotspot: { $in: hotspotIds } })).deletedCount;
}
out.hotspots = (await hs.db.collection('hotspots').deleteMany({ _id: { $in: hotspotIds } })).deletedCount;
out.notifications = (
  await notif.db.collection('notifications').deleteMany({ createdAt: { $gte: since }, userId: { $in: ids }, type: /^hotspot_/ })
).deletedCount;
console.log('removed', JSON.stringify(out));
await hs.close();
await notif.close();
