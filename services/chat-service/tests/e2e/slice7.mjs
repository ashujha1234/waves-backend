import { tokenFor } from './token.mjs';
/**
 * Slice 7: scheduled / repeating messages (worker included) and broadcast.
 *
 *   node tests/e2e/slice7.mjs <chat-service dir>
 *
 * Needs the demo seed for A and the worker ticking (CHAT_SCHEDULER_TICK_MS,
 * 10 s by default) — the script waits for real sends. Broadcasts go to A's
 * connections AJ, RAMU, BHAKTI; AMAN is the not-connected one. cleanup.mjs
 * removes the schedules, broadcasts and the chats opened.
 */
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', BHAKTI = '6a9561d1fc7db52fd8519b1c', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  return { status: r.status, body: raw ? JSON.parse(raw) : {} };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(52), r.status, JSON.stringify(v).slice(0, 230)); };
const line = (label, value) => console.log(label.padEnd(52), JSON.stringify(value).slice(0, 230));
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
const tag = Date.now().toString(36);
const TZ = 'Asia/Kolkata';
/** An ISO time `ms` from now, written with the +05:30 offset the phone would send. */
const at = (ms) => {
  const d = new Date(Date.now() + ms + 5.5 * 3600 * 1000);
  return d.toISOString().replace('Z', '+05:30');
};
const until = async (check, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await wait(1000); } return false; };

// Importing env.js above restarts chat-service (node --watch on Windows): wait it out.
await wait(3000);
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await wait(1000); }
const sA = await sock(A), sAJ = await sock(AJ);
await wait(400);
const rows = (await call('GET', '/conversations', A)).body.data.conversations;
const id = (t) => rows.find((c) => c.title === t).id;
const ajChat = id('Ajeet Singh'), squad = id('College Squad');
const S = (cid) => `/conversations/${cid}/scheduled`;

console.log('--- schedule once, the worker sends it');
const once = await call('POST', S(ajChat), A, { text: `Call mom ${tag}`, sendAt: at(4000), timezone: TZ, clientScheduleId: `s-${tag}` });
show('A schedules a message in 4 s', once, (b) => [b.data.status, b.data.repeat, b.data.timezone, b.data.created]);
show('retry same clientScheduleId (expect 200)', await call('POST', S(ajChat), A, { text: `Call mom ${tag}`, sendAt: at(4000), timezone: TZ, clientScheduleId: `s-${tag}` }), (b) => [b.data.created, b.data.id === once.body.data.id]);
show('A list', await call('GET', S(ajChat), A), (b) => [b.data.counts, b.data.limits, b.data.scheduled.map((s) => s.text)]);
show('AJ list (only own; expect 0)', await call('GET', S(ajChat), AJ), (b) => b.data.counts);
await wait(400);
line('A got scheduled.created; AJ nothing', [ev(sA, 'scheduled.created').length, ev(sAJ, 'scheduled.created').length]);
const sent1 = await until(() => ev(sAJ, 'message.new').some((p) => p.message.text === `Call mom ${tag}`));
line('AJ got the message from the worker', [sent1, ev(sAJ, 'message.new').filter((p) => p.message.text === `Call mom ${tag}`).map((p) => [p.message.senderId === A, p.message.sender?.displayName])]);
line('A got scheduled.sent (status done, messageId)', ev(sA, 'scheduled.sent').filter((p) => p.scheduled.id === once.body.data.id).map((p) => [p.scheduled.status, p.scheduled.sentCount, Boolean(p.messageId)]));
show('A list now empty', await call('GET', S(ajChat), A), (b) => b.data.counts);
show('edit a sent one (expect 409)', await call('PATCH', `${S(ajChat)}/${once.body.data.id}`, A, { text: 'x' }), (b) => b.code);

console.log('--- validation');
show('in the past (expect 400)', await call('POST', S(ajChat), A, { text: 'x', sendAt: at(-60000), timezone: TZ }), (b) => b.code);
show('400 days ahead (expect 400)', await call('POST', S(ajChat), A, { text: 'x', sendAt: at(400 * 864e5), timezone: TZ }), (b) => b.code);
show('bad timezone (expect 400)', await call('POST', S(ajChat), A, { text: 'x', sendAt: at(864e5), timezone: 'Mars/Base' }), (b) => b.details);
show('no offset in sendAt (expect 400)', await call('POST', S(ajChat), A, { text: 'x', sendAt: '2026-12-01 08:00', timezone: TZ }), (b) => b.details);
show('empty text (expect 400)', await call('POST', S(ajChat), A, { text: ' ', sendAt: at(864e5), timezone: TZ }), (b) => b.details);
show('repeat monthly (expect 400)', await call('POST', S(ajChat), A, { text: 'x', sendAt: at(864e5), timezone: TZ, repeat: 'monthly' }), (b) => b.details);

console.log('--- daily repeat: sends, moves to the same time tomorrow');
const daily = await call('POST', S(ajChat), A, { text: `Standup ${tag}`, sendAt: at(3000), timezone: TZ, repeat: 'daily' });
const firstAt = new Date(daily.body.data.sendAt);
await until(() => ev(sA, 'scheduled.sent').some((p) => p.scheduled.id === daily.body.data.id));
const afterSend = (await call('GET', S(ajChat), A)).body.data.scheduled.find((s) => s.id === daily.body.data.id);
line('after the first send: still active, +24 h, sentCount 1', [afterSend?.status, (new Date(afterSend?.sendAt) - firstAt) / 3600e3, afterSend?.sentCount]);
show('stop repeating (next goes, then done)', await call('POST', `${S(ajChat)}/${daily.body.data.id}/stop-repeating`, A), (b) => [b.data.repeat, b.data.status]);
show('AJ edits A\'s schedule (expect 404)', await call('PATCH', `${S(ajChat)}/${daily.body.data.id}`, AJ, { text: 'x' }), (b) => b.code);
show('A edits text + makes it weekly', await call('PATCH', `${S(ajChat)}/${daily.body.data.id}`, A, { text: `Weekly sync ${tag}`, repeat: 'weekly' }), (b) => [b.data.text, b.data.repeat]);
show('A cancels it', await call('DELETE', `${S(ajChat)}/${daily.body.data.id}`, A), (b) => [b.data.status, b.data.cancelReason]);
await wait(300);
line('A got scheduled.updated x2, scheduled.cancelled', [ev(sA, 'scheduled.updated').length, ev(sA, 'scheduled.cancelled').map((p) => p.reason)]);

console.log('--- limits: 10 per chat, 5 repeating');
const made = [];
for (let i = 0; i < 5; i++) made.push((await call('POST', S(ajChat), A, { text: `r${i}`, sendAt: at(864e5 * (i + 2)), timezone: TZ, repeat: 'daily' })).body.data.id);
show('6th repeating (expect 409 repeat)', await call('POST', S(ajChat), A, { text: 'r5', sendAt: at(864e5 * 9), timezone: TZ, repeat: 'weekly' }), (b) => [b.code, b.details]);
for (let i = 0; i < 5; i++) made.push((await call('POST', S(ajChat), A, { text: `o${i}`, sendAt: at(864e5 * (i + 2)), timezone: TZ })).body.data.id);
show('11th in the chat (expect 409 chat)', await call('POST', S(ajChat), A, { text: 'o5', sendAt: at(864e5 * 9), timezone: TZ }), (b) => [b.code, b.details, b.message]);
show('turn a one-time into a 6th repeat (expect 409)', await call('PATCH', `${S(ajChat)}/${made[5]}`, A, { repeat: 'daily' }), (b) => b.code);
show('list shows 10 / 5', await call('GET', S(ajChat), A), (b) => b.data.counts);
for (const sid of made) await call('DELETE', `${S(ajChat)}/${sid}`, A);
show('after cancelling all', await call('GET', S(ajChat), A), (b) => b.data.counts);

console.log('--- the worker cancels what can no longer be sent');
const topic = (await call('POST', `/conversations/${squad}/topics`, A, { name: `7 ${tag}`, notifyMembers: false })).body.data;
const doomed = await call('POST', S(squad), A, { text: `Into a topic ${tag}`, sendAt: at(4000), timezone: TZ, topicId: topic.id });
show('A schedules into a new topic', doomed, (b) => [b.data.topicId === topic.id, b.data.status]);
show('A closes the topic', await call('POST', `/conversations/${squad}/topics/${topic.id}/close`, A), (b) => b.data.closed);
show('scheduling into the closed topic (expect 403)', await call('POST', S(squad), A, { text: 'x', sendAt: at(864e5), timezone: TZ, topicId: topic.id }), (b) => b.code);
await until(() => ev(sA, 'scheduled.cancelled').some((p) => p.scheduled.id === doomed.body.data.id));
line('A got scheduled.cancelled reason TOPIC_CLOSED', ev(sA, 'scheduled.cancelled').filter((p) => p.scheduled.id === doomed.body.data.id).map((p) => [p.reason, p.scheduled.status]));
const req = (await call('POST', '/conversations/direct', A, { userId: AMAN })).body.data.id;
show('schedule in an unaccepted request (expect 403)', await call('POST', S(req), A, { text: 'x', sendAt: at(864e5), timezone: TZ }), (b) => b.code);
show('schedule in a chat you are not in (expect 404)', await call('POST', S(ajChat), RAMU, { text: 'x', sendAt: at(864e5), timezone: TZ }), (b) => b.code);

console.log('--- broadcast');
const bc = await call('POST', '/broadcasts', A, { text: `Party at 8 ${tag}`, recipientIds: [AJ, RAMU, BHAKTI, AMAN, A], clientBroadcastId: `b-${tag}` });
show('A broadcasts to 3 connections + Aman + self', bc, (b) => [b.data.sent, b.data.skipped, b.data.results.map((r) => [r.status, r.code])]);
show('retry same clientBroadcastId (expect 200)', await call('POST', '/broadcasts', A, { text: `Party at 8 ${tag}`, recipientIds: [AJ], clientBroadcastId: `b-${tag}` }), (b) => [b.data.created, b.data.sent]);
await wait(500);
line('AJ got it as a normal 1:1 message', ev(sAJ, 'message.new').filter((p) => p.message.text === `Party at 8 ${tag}`).map((p) => [p.conversationId === ajChat, p.message.forwarded]));
show('BHAKTI inbox has a new chat with it', await call('GET', '/conversations', BHAKTI), (b) => b.data.conversations.filter((c) => c.peer?.userId === A).map((c) => [c.lastMessage?.text, c.unreadCount]));
show('501 characters (expect 400)', await call('POST', '/broadcasts', A, { text: 'x'.repeat(501), recipientIds: [AJ] }), (b) => b.details);
show('101 recipients (expect 400)', await call('POST', '/broadcasts', A, { text: 'x', recipientIds: Array.from({ length: 101 }, (_, i) => String(i)) }), (b) => b.details);
show('no recipients (expect 400)', await call('POST', '/broadcasts', A, { text: 'x', recipientIds: [] }), (b) => b.details);
// The hourly limit: 1 sent above; 9 more to Aman only (skipped, nothing delivered), then the 11th.
for (let i = 0; i < 9; i++) await call('POST', '/broadcasts', A, { text: `limit ${i}`, recipientIds: [AMAN] });
show('11th broadcast in the hour (expect 429)', await call('POST', '/broadcasts', A, { text: 'one more', recipientIds: [AMAN] }), (b) => [b.code, b.details.max, b.details.retryAfterSeconds > 0]);
show('GET /broadcasts', await call('GET', '/broadcasts?limit=3', A), (b) => b.data.broadcasts.map((x) => [x.text.slice(0, 10), x.sent, x.skipped]));

sA.close(); sAJ.close();
process.exit(0);
