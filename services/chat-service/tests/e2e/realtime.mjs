import { tokenFor } from './token.mjs';
/**
 * "As if it were live": the things that only go wrong when many people use
 * chat at once — simultaneous sends and taps, two phones per person, a phone
 * going offline and coming back, retries that race, a page read while new
 * messages land, and chat-service restarting under everyone.
 *
 *   node tests/e2e/realtime.mjs <chat-service dir>
 *
 * Needs the demo seed for A. Every line prints what came back next to what
 * it should be; "BUG?" marks a mismatch. The restart check touches
 * src/app.js so node --watch restarts chat-service.
 */
import fs from 'node:fs';
import path from 'node:path';

import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '30m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', RAHUL = '6a9321b7247043e9ca795432', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
  return { status: r.status, body: parsed };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await wait(500); } return false; };
const sock = (id, opts = {}) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: opts.reconnect ?? false, reconnectionDelay: 500 });
  s.got = []; s.onAny((e, p) => s.got.push([e, p, Date.now()])); s.once('connected', () => resolve(s));
});
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
let bugs = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bugs++;
  console.log(`${ok ? 'ok  ' : 'BUG?'} ${label.padEnd(58)} got ${JSON.stringify(got).slice(0, 120)}${ok ? '' : `  want ${JSON.stringify(want).slice(0, 80)}`}`);
};
const info = (label, value) => console.log(`     ${label.padEnd(58)} ${JSON.stringify(value).slice(0, 160)}`);
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
const tag = Date.now().toString(36);

await wait(3000);
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await wait(1000); }

const rows = (await call('GET', '/conversations', A)).body.data.conversations;
const id = (t) => rows.find((c) => c.title === t).id;
const ajChat = id('Ajeet Singh'), squad = id('College Squad');
const unreadOf = async (user, cid) => (await call('GET', `/conversations/${cid}`, user)).body.data.unreadCount;

// --- 1. two people typing at once, two phones each --------------------------------
console.log('--- 1. A (2 phones) and AJ send 25 messages each at the same moment');
const a1 = await sock(A), a2 = await sock(A), aj = await sock(AJ);
await wait(300);
await call('POST', `/conversations/${ajChat}/read`, A, {});
await call('POST', `/conversations/${ajChat}/read`, AJ, {});
const sentAt = new Map();
const burst = async (who, n) => Promise.all(Array.from({ length: n }, (_, i) => {
  const text = `${who === A ? 'A' : 'AJ'}-${i} ${tag}`;
  sentAt.set(text, Date.now());
  return call('POST', `/conversations/${ajChat}/messages`, who, { text, clientMessageId: `rt-${tag}-${who}-${i}` });
}));
const [ra, rj] = await Promise.all([burst(A, 25), burst(AJ, 25)]);
check('all 50 sends answered 201', [...ra, ...rj].filter((r) => r.status === 201).length, 50);
await wait(1500);
const mine = (s, prefix) => ev(s, 'message.new').filter((p) => p.message.text.endsWith(tag) && p.message.text.startsWith(prefix));
check('AJ phone got all 25 of A\'s', mine(aj, 'A-').length, 25);
check('A phone 1 got all 25 of AJ\'s', mine(a1, 'AJ-').length, 25);
check('A phone 2 got all 25 of AJ\'s', mine(a2, 'AJ-').length, 25);
check('A phone 2 also got A\'s own 25 (other device)', mine(a2, 'A-').length, 25);
const lat = mine(aj, 'A-').map((p) => aj.got.find(([e, q]) => e === 'message.new' && q === p)[2] - sentAt.get(p.message.text));
info('send → other phone latency ms (p50 / p95 / max)', [pct(lat, 50), pct(lat, 95), Math.max(...lat)]);
check('AJ unread = 25 exactly', await unreadOf(AJ, ajChat), 25);
check('A unread = 25 exactly', await unreadOf(A, ajChat), 25);
const page = (await call('GET', `/conversations/${ajChat}/messages?limit=50`, A)).body.data.messages.filter((m) => m.text.endsWith(tag));
check('thread has 50, no duplicates', [page.length, new Set(page.map((m) => m.id)).size], [50, 50]);
const sorted = [...page].sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt) || (y.id > x.id ? 1 : -1));
check('thread order is newest first', page.map((m) => m.id).join() === sorted.map((m) => m.id).join(), true);
const inbox = (await call('GET', '/conversations', AJ)).body.data.conversations.find((c) => c.id === ajChat);
check('inbox preview = the newest message', inbox.lastMessage.text, page[0].text);

// --- 2. retries that race -------------------------------------------------------
console.log('--- 2. the same message retried 6 times at once (bad network)');
const dup = await Promise.all(Array.from({ length: 6 }, () => call('POST', `/conversations/${ajChat}/messages`, A, { text: `retry ${tag}`, clientMessageId: `dup-${tag}` })));
check('one 201, five 200, one id', [dup.filter((r) => r.status === 201).length, dup.filter((r) => r.status === 200).length, new Set(dup.map((r) => r.body.data?.id)).size], [1, 5, 1]);
await wait(800);
check('AJ saw it once', ev(aj, 'message.new').filter((p) => p.message.text === `retry ${tag}`).length, 1);

// --- 3. reading while messages keep arriving -------------------------------------
console.log('--- 3. AJ marks read while A keeps sending');
await call('POST', `/conversations/${ajChat}/read`, AJ, {});
const during = [];
for (let round = 0; round < 5; round++) {
  during.push(...(await Promise.all([
    call('POST', `/conversations/${ajChat}/messages`, A, { text: `during-${round}-a ${tag}` }),
    call('POST', `/conversations/${ajChat}/read`, AJ, {}),
    call('POST', `/conversations/${ajChat}/messages`, A, { text: `during-${round}-b ${tag}` }),
  ])));
}
await wait(300);
const lastRead = (await call('GET', `/conversations/${ajChat}/messages?limit=1`, AJ)).body.data;
const truthUnread = (await call('GET', `/conversations/${ajChat}/messages?limit=20`, AJ)).body.data.messages
  .filter((m) => !m.isMine && m.kind !== 'system' && new Date(m.createdAt) > new Date(lastRead.receipts ? 0 : 0)).length;
const shown = await unreadOf(AJ, ajChat);
info('AJ unread badge after the race (recounted next)', shown);
await call('POST', `/conversations/${ajChat}/read`, AJ, {});
check('after a final read the badge is 0', await unreadOf(AJ, ajChat), 0);
await call('POST', `/conversations/${ajChat}/messages`, A, { text: `after-race ${tag}` });
check('one more message → badge exactly 1', await unreadOf(AJ, ajChat), 1);
void truthUnread;

// --- 4. a page read while new messages land (cursor stability) ---------------------
console.log('--- 4. scrolling back while 10 new messages arrive');
const p1 = (await call('GET', `/conversations/${ajChat}/messages?limit=10`, AJ)).body.data;
await Promise.all(Array.from({ length: 10 }, (_, i) => call('POST', `/conversations/${ajChat}/messages`, A, { text: `new-while-scrolling-${i} ${tag}` })));
const p2 = (await call('GET', `/conversations/${ajChat}/messages?limit=10&cursor=${p1.nextCursor}`, AJ)).body.data;
const all = (await call('GET', `/conversations/${ajChat}/messages?limit=50`, AJ)).body.data.messages;
const idx = all.findIndex((m) => m.id === p1.messages[9].id);
check('page 2 continues exactly after page 1 (no repeat, no gap)', p2.messages.map((m) => m.id), all.slice(idx + 1, idx + 11).map((m) => m.id));

// --- 5. a phone goes offline and comes back -----------------------------------------
console.log('--- 5. AJ\'s phone goes offline, misses messages, comes back');
aj.close();
await wait(500);
const offline = [];
for (let i = 0; i < 3; i++) offline.push((await call('POST', `/conversations/${ajChat}/messages`, A, { text: `while-offline-${i} ${tag}` })).body.data);
check('A sees single tick (sent) while AJ is offline', offline.map((m) => m.status), ['sent', 'sent', 'sent']);
const aj2 = await sock(AJ);
await until(() => ev(a1, 'receipt.delivered').some((p) => new Date(p.conversationUpTo ?? 0) >= new Date(offline[2].createdAt)), 5000);
check('AJ reconnects → A gets receipt.delivered covering them', ev(a1, 'receipt.delivered').some((p) => new Date(p.conversationUpTo ?? 0) >= new Date(offline[2].createdAt)), true);
const missed = (await call('GET', `/conversations/${ajChat}/messages?limit=5`, AJ)).body.data.messages.filter((m) => m.text.startsWith('while-offline'));
check('AJ catches up with a page fetch (events are not replayed)', missed.length, 3);
check('A now sees double tick', (await call('GET', `/conversations/${ajChat}/messages?limit=3`, A)).body.data.messages.filter((m) => m.isMine).map((m) => m.status).every((s) => s === 'delivered' || s === 'seen'), true);

// --- 6. a group, everyone at once -----------------------------------------------------
console.log('--- 6. College Squad: 4 people send 10 each at once');
const members = [A, AJ, RAMU, RAHUL];
const gsocks = { [A]: a1, [AJ]: aj2, [RAMU]: await sock(RAMU), [RAHUL]: await sock(RAHUL) };
await wait(300);
for (const m of members) await call('POST', `/conversations/${squad}/read`, m, {});
await Promise.all(members.flatMap((m) => Array.from({ length: 10 }, (_, i) => call('POST', `/conversations/${squad}/messages`, m, { text: `g-${m.slice(-4)}-${i} ${tag}` }))));
await wait(1500);
for (const m of members) {
  const got = ev(gsocks[m], 'message.new').filter((p) => p.conversationId === squad && p.message.text.startsWith('g-') && p.message.text.endsWith(tag) && p.message.senderId !== m).length;
  check(`member …${m.slice(-4)} got the other 30 live`, got, 30);
  check(`member …${m.slice(-4)} unread = 30`, await unreadOf(m, squad), 30);
}

// --- 7. taps that race ------------------------------------------------------------------
console.log('--- 7. everyone taps at once: reactions, pins, votes');
const target = (await call('POST', `/conversations/${squad}/messages`, A, { text: `react to me ${tag}` })).body.data;
await Promise.all([...members.map((m) => call('POST', `/messages/${target.id}/reactions`, m, { emoji: '🔥' })), call('POST', `/messages/${target.id}/reactions`, AJ, { emoji: '😂' }), call('POST', `/messages/${target.id}/reactions`, AJ, { emoji: '❤️' })]);
const rx = (await call('GET', `/messages/${target.id}/reactions`, A)).body.data;
check('4 people, double/triple taps → exactly 4 reactions', [rx.total, new Set(rx.people.map((p) => p.userId)).size], [4, 4]);
const general = (await call('GET', `/conversations/${squad}/messages?limit=1`, A)).body.data.topic.id;
await call('PUT', `/conversations/${squad}/topics/${general}/pins`, A, { messageIds: [] });
const cand = await Promise.all(members.map((m, i) => call('POST', `/conversations/${squad}/messages`, m, { text: `pin race ${i} ${tag}` })));
const pins = await Promise.all(members.map((m, i) => call('POST', `/messages/${cand[i].body.data.id}/pin`, m, { pinned: true })));
check('4 pins at once → 3 pinned, 1 PIN_LIMIT', [pins.filter((r) => r.status === 200).length, pins.filter((r) => r.body.code === 'PIN_LIMIT').length], [3, 1]);
check('bar really has 3', (await call('GET', `/conversations/${squad}/topics/${general}/pins`, A)).body.data.count, 3);
const poll = (await call('POST', `/conversations/${squad}/messages`, A, { poll: { question: `Race ${tag}?`, options: ['x', 'y'] } })).body.data;
await Promise.all([...members.map((m) => call('POST', `/messages/${poll.id}/vote`, m, { optionIds: ['1'] })), call('POST', `/messages/${poll.id}/vote`, AJ, { optionIds: ['2'] })]);
const pv = (await call('GET', `/messages/${poll.id}/around?limit=1`, A)).body.data.messages[0].poll;
check('5 votes from 4 people at once → voterCount 4', [pv.voterCount, pv.options[0].votes + pv.options[1].votes], [4, 4]);

// --- 8. a request: the "one message until accepted" rule under a double send ---------------
console.log('--- 8. a stranger double-sends a request (one message until accepted)');
const req = (await call('POST', '/conversations/direct', A, { userId: AMAN })).body.data.id;
const first = await Promise.all([1, 2, 3].map((i) => call('POST', `/conversations/${req}/messages`, A, { text: `hello ${i} ${tag}` })));
check('3 first-messages at once → 1 sent, 2 REQUEST_PENDING', [first.filter((r) => r.status === 201).length, first.filter((r) => r.body.code === 'REQUEST_PENDING').length], [1, 2]);
check('AMAN request shows 1 message', (await call('GET', `/conversations/${req}/messages`, AMAN)).body.data.messages.filter((m) => m.text.startsWith('hello')).length, 1);

// --- 9. limits that race ---------------------------------------------------------------
console.log('--- 9. 12 schedules created at once (limit 10 per chat)');
const soon = new Date(Date.now() + 2 * 864e5 + 5.5 * 3600e3).toISOString().replace('Z', '+05:30');
const sch = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', `/conversations/${ajChat}/scheduled`, A, { text: `race ${i}`, sendAt: soon, timezone: 'Asia/Kolkata' })));
const active = (await call('GET', `/conversations/${ajChat}/scheduled`, A)).body.data.counts.active;
check('at most 10 active after the race', active <= 10, true);
info('created / refused / active', [sch.filter((r) => r.status === 201).length, sch.filter((r) => r.status === 409).length, active]);
for (const s of (await call('GET', `/conversations/${ajChat}/scheduled`, A)).body.data.scheduled) await call('DELETE', `/conversations/${ajChat}/scheduled/${s.id}`, A);

// --- 10. chat-service restarts under everyone ---------------------------------------------
console.log('--- 10. chat-service restarts (deploy / crash) with phones connected and a schedule due');
const sendAt = new Date(Date.now() + 12000 + 5.5 * 3600e3).toISOString().replace('Z', '+05:30');
const due = (await call('POST', `/conversations/${ajChat}/scheduled`, A, { text: `survives restart ${tag}`, sendAt, timezone: 'Asia/Kolkata' })).body.data;
const ar = await sock(A, { reconnect: true }), jr = await sock(AJ, { reconnect: true });
let reconnects = 0;
jr.io.on('reconnect', () => reconnects++);
const app = path.join(CHAT, 'src/app.js');
const t = new Date();
fs.utimesSync(app, t, t);
await wait(1500);
const down = await call('GET', `/conversations/${ajChat}`, A);
info('a call during the restart (app should retry)', down.status);
const back = await until(async () => (await call('GET', `/conversations/${ajChat}`, A)).status === 200, 30000);
check('service back', back, true);
check('AJ phone reconnected by itself', await until(() => reconnects > 0, 15000), true);
check('the schedule survived and was sent after the restart', await until(() => ev(jr, 'message.new').some((p) => p.message.text === `survives restart ${tag}`), 40000), true);
check('A got scheduled.sent on the reconnected socket', ev(ar, 'scheduled.sent').some((p) => p.scheduled.id === due.id), true);
// As the app would: retry with backoff (same clientMessageId) while the gateway still answers 502.
let live = null;
let tries = 0;
for (; tries < 8 && !live; tries++) {
  const r = await call('POST', `/conversations/${ajChat}/messages`, A, { text: `after restart ${tag}`, clientMessageId: `after-restart-${tag}` });
  if (r.status === 201 || r.status === 200) live = r.body.data;
  else await wait(1000 * 2 ** Math.min(tries, 2));
}
info('send after restart needed tries', tries);
// On Windows node --watch can restart twice; the phone may be mid-reconnect when
// the send lands. Events are not replayed — the app re-fetches on reconnect —
// so: live event, or found by the re-fetch once the socket is back.
await until(() => jr.connected, 15000);
const gotLive = Boolean(live) && (await until(() => ev(jr, 'message.new').some((p) => p.message.id === live.id), 5000));
const refetched = Boolean(live) && (await call('GET', `/conversations/${ajChat}/messages?limit=5`, AJ)).body.data?.messages?.some((m) => m.id === live.id);
info('after restart: live event / found on re-fetch', [gotLive, refetched]);
check('message reaches AJ after reconnect (live or on re-fetch)', gotLive || refetched, true);
const live2 = (await call('POST', `/conversations/${ajChat}/messages`, A, { text: `after reconnect ${tag}` })).body.data;
check('with the socket back, live events flow', Boolean(live2) && (await until(() => ev(jr, 'message.new').some((p) => p.message.id === live2.id), 8000)), true);

for (const s of [a1, a2, aj2, gsocks[RAMU], gsocks[RAHUL], ar, jr]) s.close();
console.log(`\n${bugs ? `${bugs} BUG? line(s)` : 'all real-time checks ok'}`);
process.exit(0);
