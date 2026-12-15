/**
 * Removes what an e2e run created, and nothing else.
 *
 *   node tests/e2e/cleanup.mjs <ISO start time>
 *
 * Scoped twice, because waves_chat and waves_notification are shared dev
 * databases other people write to while you test:
 *   - only rows created after the given start time, and
 *   - only rows that involve the test accounts below.
 *
 * Seed rows (`seed: true`) are left alone — re-run the seed for those.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import mongoose from 'mongoose';

import { TEST_USERS } from './accounts.mjs';

const CHAT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const since = new Date(process.argv[2] ?? '');
if (Number.isNaN(since.getTime())) {
  console.error('Usage: node tests/e2e/cleanup.mjs <ISO start time>');
  process.exit(1);
}

const envOf = (dir) =>
  Object.fromEntries(
    fs
      .readFileSync(path.join(dir, '.env'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  );

const ids = Object.values(TEST_USERS);
const chat = await mongoose.createConnection(envOf(CHAT).MONGO_URI).asPromise();
const notif = await mongoose.createConnection(envOf(path.join(CHAT, '../notification-service')).MONGO_URI).asPromise();

// Conversations made during the run in which every member is a test account.
const candidates = await chat.db
  .collection('conversations')
  .find({ seed: { $exists: false }, createdAt: { $gte: since } })
  .project({ _id: 1, avatarKey: 1, title: 1, directKey: 1 })
  .toArray();
const mine = [];
for (const c of candidates) {
  const members = await chat.db.collection('members').find({ conversationId: c._id }).project({ userId: 1 }).toArray();
  if (members.length && members.every((m) => ids.includes(m.userId))) mine.push(c);
  else console.log(`  keep ${c._id} (${c.title ?? c.directKey}): has a member outside the test accounts`);
}
const convIds = mine.map((c) => c._id);

const out = {};
for (const col of ['members', 'topics', 'messages', 'groupinvites', 'groupjoinrequests']) {
  out[col] = (await chat.db.collection(col).deleteMany({ conversationId: { $in: convIds } })).deletedCount;
}
out.conversations = (await chat.db.collection('conversations').deleteMany({ _id: { $in: convIds } })).deletedCount;
out.reports = (
  await chat.db.collection('reports').deleteMany({ createdAt: { $gte: since }, reporterId: { $in: ids } })
).deletedCount;
out.notifications = (
  await notif.db.collection('notifications').deleteMany({ createdAt: { $gte: since }, userId: { $in: ids }, type: { $in: [/^chat_/, 'story_liked'] } })
).deletedCount;

let photos = 0;
for (const c of mine) {
  if (!c.avatarKey) continue;
  try {
    fs.unlinkSync(path.join(CHAT, 'uploads/public', c.avatarKey));
    photos++;
  } catch {
    /* already gone */
  }
}
out.groupPhotos = photos;

// Slice 6b: uploads by the test accounts (seeded chats keep none of their
// messages after the next seed), files first.
const uploads = await chat.db.collection('attachments').find({ ownerId: { $in: ids }, createdAt: { $gte: since } }).toArray();
for (const a of uploads) {
  for (const key of [a.key, a.thumbnailKey].filter(Boolean)) {
    try {
      fs.unlinkSync(path.join(CHAT, 'uploads/public', key));
    } catch {
      /* already gone */
    }
  }
}
out.uploads = (await chat.db.collection('attachments').deleteMany({ _id: { $in: uploads.map((a) => a._id) } })).deletedCount;

// Slice 7: schedules and broadcasts made by the test accounts.
for (const col of ['scheduleds', 'broadcasts']) {
  out[col] = (await chat.db.collection(col).deleteMany({ senderId: { $in: ids }, createdAt: { $gte: since } })).deletedCount;
}

// Slice 9: calls whose every participant is a test account, and their reminders.
const calls = await chat.db.collection('calls').find({ createdAt: { $gte: since } }).project({ _id: 1, participants: 1 }).toArray();
const callIds = calls.filter((c) => c.participants.every((p) => ids.includes(p.userId))).map((c) => c._id);
out.calls = (await chat.db.collection('calls').deleteMany({ _id: { $in: callIds } })).deletedCount;
out.callreminders = (await chat.db.collection('callreminders').deleteMany({ callId: { $in: callIds } })).deletedCount;

console.log('removed', JSON.stringify(out));
await chat.close();
await notif.close();
