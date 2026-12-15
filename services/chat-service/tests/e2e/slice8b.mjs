import { tokenFor } from './token.mjs';
/**
 * Slice 8b: the group chat behind a hotspot, driven through hotspot-service
 * the way the app would — host creates a free hotspot, people request, the
 * host approves, someone leaves, the host edits the place, announces, the
 * event "ends", the host cancels.
 *
 *   node tests/e2e/slice8b.mjs <chat-service dir>
 *
 * Makes one hotspot "E2E chat <tag>" hosted by A; cleanup-hotspots.mjs and
 * cleanup.mjs remove it and its chat. Touches the chat DB once, to move this
 * test group's end time into the past (the 24 h read-only rule).
 */
import mongoose from 'mongoose';
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
  return { status: r.status, body: parsed };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(54), r.status, String(JSON.stringify(v)).slice(0, 220)); };
const line = (label, value) => console.log(label.padEnd(54), JSON.stringify(value).slice(0, 220));
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await wait(500); } return false; };
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
const tag = Date.now().toString(36);
const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);

const sA = await sock(A), sAJ = await sock(AJ), sRAMU = await sock(RAMU);
await wait(400);

console.log('--- the host makes a free hotspot');
const created = await call('POST', '/hotspots', A, {
  name: `E2E chat ${tag}`,
  categoryId: '6a81a4798e68804eaea0c389',
  activityId: '6a81a4798e68804eaea0c38a',
  date: tomorrow,
  startTime: '10:00',
  endTime: '12:00',
  timezone: 'Asia/Kolkata',
  location: { name: 'Shivaji Park Gate 1', city: 'Mumbai', lat: 19.027, lng: 72.838 },
  maxSpots: 6,
  visibility: 'public',
  pricing: { mode: 'free' },
});
const hid = created.body.data?.id ?? created.body.data?._id;
show('A creates the hotspot (hotspot-service)', created, (b) => [Boolean(hid), b.data.status, b.data.joinPolicy?.mode]);
if (!hid) process.exit(1);
const open = await call('GET', `/chat/hotspots/${hid}`, A);
show('host entry: A opens its chat', open, (b) => [b.data.kind, b.data.role, b.data.memberCount, b.data.hotspot.name.startsWith('E2E chat'), b.data.hotspot.place, b.data.readOnly]);
const cid = open.body.data.id;
show('AJ (no seat) opens it (expect 403)', await call('GET', `/chat/hotspots/${hid}`, AJ), (b) => b.code);
show('"Meet here" pinned in General', await call('GET', `/conversations/${cid}/topics/${(await call('GET', `/conversations/${cid}/messages?limit=1`, A)).body.data.topic.id}/pins`, A), (b) => b.data.pins.map((p) => [p.message.system?.type, p.message.system?.data?.place]));

console.log('--- host edits the place before anyone joins (after that hotspot-service locks it)');
show('A moves it to Gate 2', await call('PATCH', `/hotspots/${hid}`, A, { location: { name: 'Shivaji Park Gate 2', city: 'Mumbai', lat: 19.028, lng: 72.839 } }), (b) => b.data?.location?.name ?? [b.code, b.message]);
line('A got hotspot.updated with the new place', await until(() => ev(sA, 'hotspot.updated').some((p) => p.hotspot.place === 'Shivaji Park Gate 2')));
const topicId = (await call('GET', `/conversations/${cid}/messages?limit=1`, A)).body.data.topic.id;
show('pin now says Gate 2 (replaced, not added)', await call('GET', `/conversations/${cid}/topics/${topicId}/pins`, A), (b) => b.data.pins.map((p) => [p.message.system?.type, p.message.system?.data?.place, p.message.system?.data?.changed]));
console.log('--- seats: request → approve (free = going) → in the chat');
const reqAJ = await call('POST', `/hotspots/${hid}/requests`, AJ, { source: 'direct' });
const reqId = (r) => r.body.data?.requestId;
show('AJ asks to join', reqAJ, (b) => [b.success, Boolean(reqId(reqAJ))]);
show('A approves AJ', await call('POST', `/hotspots/requests/${reqId(reqAJ)}/approve`, A), (b) => b.success);
line('AJ is in the chat (sync from hotspot-service)', await until(async () => (await call('GET', `/chat/hotspots/${hid}`, AJ)).status === 200));
line('A got member.added via hotspot_seat', ev(sA, 'member.added').filter((p) => p.conversationId === cid).map((p) => [p.userIds.includes(AJ), p.via]));
show('AJ inbox row: kind hotspot + hotspot facts', await call('GET', '/conversations', AJ), (b) => b.data.conversations.filter((c) => c.id === cid).map((c) => [c.kind, c.role, c.hotspot?.place, c.memberCount]));
const reqR = await call('POST', `/hotspots/${hid}/requests`, RAMU, { source: 'direct' });
await call('POST', `/hotspots/requests/${reqId(reqR)}/approve`, A);
line('RAMU in too', await until(async () => (await call('GET', `/chat/hotspots/${hid}`, RAMU)).status === 200));

console.log('--- talking; Host badge');
await call('POST', `/conversations/${cid}/messages`, AJ, { text: `Bringing a ball ${tag}` });
const hostMsg = await call('POST', `/conversations/${cid}/messages`, A, { text: `See you all ${tag}` });
show('host\'s own send: sender.role', hostMsg, (b) => b.data.sender?.role);
show('thread: roles over bubbles', await call('GET', `/conversations/${cid}/messages?limit=2`, RAMU), (b) => b.data.messages.map((m) => [m.text.split(' ')[0], m.sender?.role]));

console.log('--- leaving the hotspot leaves the chat');
show('RAMU leaves the hotspot', await call('DELETE', `/hotspots/${hid}/join`, RAMU), (b) => b.success);
line('RAMU removed from the chat', await until(async () => (await call('GET', `/chat/hotspots/${hid}`, RAMU)).status === 403));
line('AJ got member.removed (seat_released)', ev(sAJ, 'member.removed').filter((p) => p.conversationId === cid).map((p) => p.reason));

console.log('--- host announcement');
show('A announces (hotspot-service)', await call('POST', `/hotspots/${hid}/attendees/message`, A, { message: `Bring water ${tag}` }), (b) => b.data);
line('AJ got it as a host message in the chat', await until(() => ev(sAJ, 'message.new').some((p) => p.message.text === `Bring water ${tag}`)));
line('…from A, role host', ev(sAJ, 'message.new').filter((p) => p.message.text === `Bring water ${tag}`).map((p) => [p.message.senderId === A, p.message.sender?.role, p.message.sender?.displayName]));

console.log('--- 24 h after the end: read-only');
const chatDb = await mongoose.createConnection(env.mongo.uri).asPromise();
const convs = chatDb.db.collection('conversations');
const realEnd = (await convs.findOne({ _id: new mongoose.Types.ObjectId(cid) })).hotspot.endsAt;
await convs.updateOne({ _id: new mongoose.Types.ObjectId(cid) }, { $set: { 'hotspot.endsAt': new Date(Date.now() - 25 * 3600e3) } });
show('AJ writes after the end (expect 403)', await call('POST', `/conversations/${cid}/messages`, AJ, { text: 'late' }), (b) => b.code);
show('row: readOnly, reason ended', await call('GET', `/conversations/${cid}`, AJ), (b) => [b.data.readOnly, b.data.hotspot.readOnlyReason]);
show('react after the end (expect 403)', await call('POST', `/messages/${hostMsg.body.data.id}/reactions`, AJ, { emoji: '👍' }), (b) => b.code);
await convs.updateOne({ _id: new mongoose.Types.ObjectId(cid) }, { $set: { 'hotspot.endsAt': realEnd } });
show('back to the real end time: AJ writes again', await call('POST', `/conversations/${cid}/messages`, AJ, { text: `still before ${tag}` }), (b) => b.data.kind);

console.log('--- the host cancels');
show('A cancels (hotspot-service)', await call('POST', `/hotspots/${hid}/cancel`, A, { message: 'Rain, sorry everyone', reason: 'bad_weather', notify: false }), (b) => b.success ?? b);
line('AJ got hotspot.updated: read-only, cancelled', await until(() => ev(sAJ, 'hotspot.updated').some((p) => p.hotspot.readOnly && p.hotspot.readOnlyReason === 'cancelled')));
show('system line hotspot_cancelled', await call('GET', `/conversations/${cid}/messages?limit=1`, AJ), (b) => b.data.messages.map((m) => [m.system?.type, m.system?.data?.message]));
show('AJ writes after cancel (expect 403)', await call('POST', `/conversations/${cid}/messages`, AJ, { text: 'x' }), (b) => b.code);
show('history stays: AJ still a member', await call('GET', `/chat/hotspots/${hid}`, AJ), (b) => [b.data.readOnly, b.data.memberCount]);
show('host announcing after cancel (hotspot-service refuses or chat stays read-only)', await call('POST', `/hotspots/${hid}/attendees/message`, A, { message: 'late note' }), (b) => b.code ?? b.data?.recipients);

for (const s of [sA, sAJ, sRAMU]) s.close();
await chatDb.close();
console.log(`\nhotspot ${hid}`);
process.exit(0);
