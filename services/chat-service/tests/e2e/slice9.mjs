import { tokenFor } from './token.mjs';
/**
 * Slice 9: calls — ring, accept, decline, cancel, no answer, busy, add people,
 * voice → video, group calls (rejoin, late join), history / search / clear,
 * rating, "Remind me", block, a silent phone, device registration.
 *
 *   node tests/e2e/slice9.mjs <chat-service dir>
 *
 * Needs the demo seed for A (--with AJ,RAMU,RAHUL): A ↔ AJ accepted, A ↔ RAMU
 * a request (calls refused), A ↔ RAHUL accepted (archived), College Squad with
 * all four. Runs without Agora keys (agora.appId null). Waits for one real
 * 30 s ring timeout and one 1-minute reminder (~75 s). cleanup.mjs removes the
 * calls, reminders and bell rows.
 */
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
const mongoose = (await import(`file:///${CHAT}/node_modules/mongoose/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', RAHUL = '6a9321b7247043e9ca795432', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  return { status: r.status, body: raw ? JSON.parse(raw) : {} };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(56), r.status, String(JSON.stringify(v)).slice(0, 230)); };
const line = (label, value) => console.log(label.padEnd(56), JSON.stringify(value).slice(0, 230));
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n, callId) => s.got.filter(([e, p]) => e === n && (!callId || p.call?.id === callId || p.callId === callId)).map(([, p]) => p);
const until = async (check, ms = 40000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await wait(500); } return false; };
const tag = Date.now().toString(36);

// Importing env.js above restarts chat-service (node --watch on Windows): wait it out.
await wait(3000);
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await wait(1000); }
const db = await mongoose.createConnection(env.mongo.uri).asPromise();
const [sA, sAJ, sRAMU, sRAHUL] = await Promise.all([sock(A), sock(AJ), sock(RAMU), sock(RAHUL)]);
await wait(400);

const rowsOf = async (filter) => (await call('GET', `/conversations?filter=${filter}&limit=50`, A)).body.data.conversations;
const all = [...(await rowsOf('all')), ...(await rowsOf('requests')), ...(await rowsOf('archived'))];
const direct = (peer) => all.find((c) => c.kind === 'direct' && c.peer?.userId === peer)?.id;
const ajChat = direct(AJ), ramuChat = direct(RAMU), rahulChat = direct(RAHUL), squad = all.find((c) => c.title === 'College Squad')?.id;
line('chats found (AJ, RAMU request, RAHUL, College Squad)', [Boolean(ajChat), Boolean(ramuChat), Boolean(rahulChat), Boolean(squad)]);
const Cid = (r) => r.body.data.id;

console.log('--- 1:1 voice: ring, accept, video, end, rate');
const c1 = await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice', clientCallId: `c-${tag}` });
const id1 = Cid(c1);
show('A calls AJ (expect 201 ringing, agora uid 1)', c1, (b) => [b.data.status, b.data.direction, b.data.myState, b.data.peer?.userId === AJ, b.data.agora.uid, b.data.agora.channel === `call_${b.data.id}`, b.data.agora.appId]);
show('retry same clientCallId (expect 200, same call)', await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice', clientCallId: `c-${tag}` }), (b) => [b.data.created, b.data.id === id1]);
await wait(500);
line('AJ got call.ringing (incoming, ringing, caller A)', ev(sAJ, 'call.ringing', id1).map((p) => [p.call.direction, p.call.myState, p.call.initiator.userId === A, Boolean(p.call.myRingUntil), p.ringerId === A]));
show('AJ GET /calls/active (the ringing call)', await call('GET', '/calls/active', AJ), (b) => [b.data.call?.id === id1, b.data.call?.myState]);
show('RAMU GET /calls/{id} (not in it; expect 404)', await call('GET', `/calls/${id1}`, RAMU), (b) => b.code);
show('A calls RAHUL while in a call (expect 409)', await call('POST', '/calls', A, { conversationId: rahulChat, media: 'voice' }), (b) => [b.code, b.details?.callId === id1]);
const acc = await call('POST', `/calls/${id1}/accept`, AJ, { deviceId: 'aj-phone-1' });
show('AJ accepts (expect ongoing, agora uid 2)', acc, (b) => [b.data.status, b.data.myState, b.data.agora.uid, b.data.joinedCount, Boolean(b.data.answeredAt)]);
show('AJ accepts again (idempotent)', await call('POST', `/calls/${id1}/accept`, AJ, {}), (b) => [b.data.myState, b.data.agora.uid]);
await wait(500);
line('A got call.accepted + participant_joined', [ev(sA, 'call.accepted', id1).length, ev(sA, 'call.participant_joined', id1).map((p) => p.userId === AJ)]);
line('AJ got answered_elsewhere with its deviceId', ev(sAJ, 'call.answered_elsewhere', id1).map((p) => p.deviceId));
show('A switches to video', await call('PATCH', `/calls/${id1}`, A, { media: 'video' }), (b) => b.data.media);
await wait(300);
line('AJ got call.updated (reason media, video)', ev(sAJ, 'call.updated', id1).map((p) => [p.reason, p.call.media]));
show('PATCH media audio (expect 400)', await call('PATCH', `/calls/${id1}`, A, { media: 'audio' }), (b) => b.code);
show('AJ heartbeat (REST)', await call('POST', `/calls/${id1}/heartbeat`, AJ), (b) => b.data);
const hb = await new Promise((r) => sAJ.emit('call.heartbeat', { callId: id1 }, r));
line('AJ heartbeat (socket ack)', hb);
show('AJ renews token', await call('POST', `/calls/${id1}/token`, AJ), (b) => [b.data.uid, b.data.channel]);
show('AJ rates while still in (expect 409)', await call('POST', `/calls/${id1}/rating`, AJ, { stars: 4 }), (b) => b.code);
await wait(1100);
show('A ends (1:1 ends for both)', await call('POST', `/calls/${id1}/end`, A), (b) => [b.data.status, b.data.endReason, b.data.durationSec >= 1, b.data.result]);
await wait(400);
line('AJ got call.ended (completed)', ev(sAJ, 'call.ended', id1).map((p) => [p.reason, p.call.status, p.call.direction]));
show('AJ rates 4', await call('POST', `/calls/${id1}/rating`, AJ, { stars: 4 }), (b) => b.data.rating);
show('rate 7 (expect 400)', await call('POST', `/calls/${id1}/rating`, AJ, { stars: 7 }), (b) => b.code);
show('end again (idempotent, still ended)', await call('POST', `/calls/${id1}/end`, AJ), (b) => [b.data.status, b.data.myState]);
show('accept an ended call (expect 409)', await call('POST', `/calls/${id1}/accept`, AJ, {}), (b) => b.code);

console.log('--- decline, cancel, busy, refused');
const c2 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'video' }));
show('AJ declines (expect ended, declined)', await call('POST', `/calls/${c2}/decline`, AJ), (b) => [b.data.status, b.data.endReason, b.data.myState, b.data.direction]);
await wait(400);
line('A got call.declined + call.ended (declined)', [ev(sA, 'call.declined', c2).length, ev(sA, 'call.ended', c2).map((p) => [p.reason, p.call.result])]);
const c3 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice' }));
show('A hangs up before an answer (expect cancelled)', await call('POST', `/calls/${c3}/end`, A), (b) => [b.data.status, b.data.endReason]);
await wait(400);
line('AJ got call.cancelled; AJ state missed', ev(sAJ, 'call.cancelled', c3).map((p) => [p.reason, p.call.myState, p.call.direction]));
const c4 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice' }));
await call('POST', `/calls/${c4}/accept`, AJ, {});
const busy = await call('POST', '/calls', RAHUL, { conversationId: rahulChat, media: 'voice' });
show('RAHUL calls A while A is on a call (expect ended busy)', busy, (b) => [b.data.status, b.data.endReason, b.data.participants.find((p) => p.userId === A)?.state]);
await wait(400);
line('RAHUL got call.busy; A got no ring', [ev(sRAHUL, 'call.busy', busy.body.data.id).map((p) => p.userIds), ev(sA, 'call.ringing', busy.body.data.id).length]);
show('A calls RAMU in a request chat (expect 403)', await call('POST', '/calls', A, { conversationId: ramuChat, media: 'voice' }), (b) => b.code);
show('no conversation (expect 400)', await call('POST', '/calls', A, { media: 'voice' }), (b) => b.code);

console.log('--- add people: the 1:1 call becomes a group call');
const inv = await call('POST', `/calls/${c4}/invite`, A, { userIds: [RAMU, AMAN, AJ] });
show('A adds RAMU, AMAN (not connected), AJ (in it)', inv, (b) => [b.data.call.isGroup, b.data.call.group?.fromDirect, b.data.results.map((r) => [r.userId === RAMU ? 'RAMU' : r.userId === AMAN ? 'AMAN' : 'AJ', r.status, r.code])]);
await wait(400);
line('RAMU got call.ringing (ringer A); AJ got call.updated', [ev(sRAMU, 'call.ringing', c4).map((p) => [p.call.isGroup, p.ringerId === A]), ev(sAJ, 'call.updated', c4).map((p) => p.reason)]);
show('RAMU accepts (3 in)', await call('POST', `/calls/${c4}/accept`, RAMU, {}), (b) => [b.data.joinedCount, b.data.agora.uid]);
show('AJ leaves (group call goes on)', await call('POST', `/calls/${c4}/end`, AJ), (b) => [b.data.status, b.data.myState]);
await wait(400);
line('A got participant_left (AJ, hung_up)', ev(sA, 'call.participant_left', c4).map((p) => [p.userId === AJ, p.reason]));
show('AJ rejoins (group call)', await call('POST', `/calls/${c4}/join`, AJ, {}), (b) => [b.data.myState, b.data.joinedCount, b.data.agora.uid]);
await call('POST', `/calls/${c4}/end`, AJ);
await call('POST', `/calls/${c4}/end`, RAMU);
show('A alone and nobody ringing: ended', await call('GET', `/calls/${c4}`, A), (b) => [b.data.status, b.data.endReason]);

console.log('--- group call: everyone rings, late join');
const g = await call('POST', '/calls', A, { conversationId: squad, media: 'voice' });
const g1 = g.body.data.id;
show('A calls College Squad', g, (b) => [b.data.status, b.data.isGroup, b.data.group?.title, b.data.ringingCount]);
await wait(500);
line('AJ, RAMU, RAHUL all got call.ringing', [ev(sAJ, 'call.ringing', g1).length, ev(sRAMU, 'call.ringing', g1).length, ev(sRAHUL, 'call.ringing', g1).length]);
show('RAMU declines (others still ringing)', await call('POST', `/calls/${g1}/decline`, RAMU), (b) => [b.data.status, b.data.myState]);
show('RAMU joins before anyone answered (expect 409)', await call('POST', `/calls/${g1}/join`, RAMU, {}), (b) => b.code);
await call('POST', `/calls/${g1}/accept`, AJ, {});
show('RAMU GET /calls/active?conversationId (sees it)', await call('GET', `/calls/active?conversationId=${squad}`, RAMU), (b) => [b.data.call?.id === g1, b.data.call?.joinedCount]);
show('RAMU joins after all', await call('POST', `/calls/${g1}/join`, RAMU, {}), (b) => [b.data.myState, b.data.joinedCount]);
show('A leaves (AJ + RAMU go on)', await call('POST', `/calls/${g1}/end`, A), (b) => [b.data.status, b.data.myState]);
await call('POST', `/calls/${g1}/end`, AJ);
show('RAHUL still ringing, RAMU alone: goes on', await call('GET', `/calls/${g1}`, RAMU), (b) => [b.data.status, b.data.participants.find((p) => p.userId === RAHUL)?.state]);
await call('POST', `/calls/${g1}/end`, RAMU);
show('nobody in: ended, RAHUL missed', await call('GET', `/calls/${g1}`, RAHUL), (b) => [b.data.status, b.data.endReason, b.data.myState, b.data.direction]);

console.log('--- block ends a 1:1 call (chat side only, no real block)');
const c5 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice' }));
await call('POST', `/calls/${c5}/accept`, AJ, {});
const internal = (body) => fetch('http://localhost:4006/api/v1/internal/blocks', { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey }, body: JSON.stringify(body) });
await internal({ blockerId: A, blockedId: AJ, blocked: true });
await internal({ blockerId: A, blockedId: AJ, blocked: false });
await wait(400);
show('after the block event: ended, blocked', await call('GET', `/calls/${c5}`, A), (b) => [b.data.status, b.data.endReason]);

console.log('--- a silent phone is taken out');
const c6 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice' }));
await call('POST', `/calls/${c6}/accept`, AJ, {});
await db.collection('calls').updateOne({ _id: new mongoose.Types.ObjectId(c6) }, { $set: { 'participants.$[p].lastSeenAt': new Date(Date.now() - 5 * 60 * 1000) } }, { arrayFilters: [{ 'p.userId': AJ }] });
const gone = await until(async () => (await call('GET', `/calls/${c6}`, A)).body.data.status === 'ended', 20000);
show('AJ silent for 5 min: call ended by the sweep', await call('GET', `/calls/${c6}`, A), (b) => [gone, b.data.status, b.data.endReason]);

console.log('--- Remind me, and a 30 s ring nobody answers');
const c7 = Cid(await call('POST', '/calls', A, { conversationId: rahulChat, media: 'video' }));
const rem = await call('POST', `/calls/${c7}/remind`, RAHUL, { minutes: 1 });
show('RAHUL: Remind me in 1 min (declines the ring)', rem, (b) => [b.data.status, b.data.caller.userId === A, b.data.media]);
show('the call: ended, declined', await call('GET', `/calls/${c7}`, RAHUL), (b) => [b.data.status, b.data.endReason, b.data.myState]);
show('A asks Remind me on own call (expect 409)', await call('POST', `/calls/${c7}/remind`, A, {}), (b) => b.code);
show('RAHUL reminders', await call('GET', '/calls/reminders', RAHUL), (b) => b.data.reminders.map((r) => [r.callId === c7, r.status]));
const c8 = Cid(await call('POST', '/calls', A, { conversationId: ajChat, media: 'voice' }));
const t0 = Date.now();
const missed = await until(() => ev(sAJ, 'call.missed', c8).length > 0, 40000);
line('AJ got call.missed after ~30 s', [missed, Math.round((Date.now() - t0) / 1000)]);
await wait(500);
line('A got call.ended (no_answer)', ev(sA, 'call.ended', c8).map((p) => [p.reason, p.call.result]));
const reminded = await until(() => ev(sRAHUL, 'call.reminder').some((p) => p.reminder.callId === c7), 45000);
line('RAHUL got call.reminder after ~1 min', [reminded, ev(sRAHUL, 'call.reminder').map((p) => p.reminder.status)]);
const notes = (await call('GET', '/notifications?category=chat&limit=50', AJ)).body.data;
line('AJ bell: chat_missed_call rows', (notes.notifications ?? notes.items ?? []).filter((n) => n.type === 'chat_missed_call').map((n) => n.subject?.preview ?? n.preview).slice(0, 3));
const notesR = (await call('GET', '/notifications?category=chat&limit=50', RAHUL)).body.data;
line('RAHUL bell: chat_call_reminder row', (notesR.notifications ?? notesR.items ?? []).filter((n) => n.type === 'chat_call_reminder').length);

console.log('--- history, search, missed, remove, clear');
const hist = await call('GET', '/calls?limit=50', A);
const mine = hist.body.data.calls.filter((c) => [id1, c2, c3, c4, g1, c5, c6, c7, c8].includes(c.id));
show('A history (this run)', hist, () => mine.map((c) => [c.direction, c.result, c.media, c.isGroup]).slice(0, 9));
show('AJ history: direction of each', await call('GET', '/calls?limit=50', AJ), (b) => b.data.calls.filter((c) => [id1, c2, c3, c8].includes(c.id)).map((c) => [c.direction, c.result, c.myRating]));
show('AJ search "amit" (A by name)', await call('GET', `/calls?q=${encodeURIComponent('amit')}`, AJ), (b) => [b.data.calls.length > 0, b.data.calls.every((c) => c.participants.some((p) => /amit/i.test(p.displayName ?? '')))]);
show('A search "college" (group title)', await call('GET', '/calls?q=college', A), (b) => b.data.calls.map((c) => c.group?.title).slice(0, 2));
show('AJ filter=missed (none answered)', await call('GET', '/calls?filter=missed&limit=50', AJ), (b) => b.data.calls.filter((c) => [c3, c8].includes(c.id)).map((c) => c.direction));
show('limit=2 pages with a cursor', await call('GET', '/calls?limit=2', A), (b) => [b.data.calls.length, Boolean(b.data.nextCursor)]);
show('A removes one call', await call('DELETE', `/calls/${c2}`, A), (b) => b.data.removed);
show('A history no longer has it; AJ still has it', await call('GET', '/calls?limit=50', A), (b) => b.data.calls.some((c) => c.id === c2));
show('AJ still sees it', await call('GET', '/calls?limit=50', AJ), (b) => b.data.calls.some((c) => c.id === c2));
show('RAMU clears the call log', await call('DELETE', '/calls', RAMU), (b) => b.data.cleared >= 2);
show('RAMU history now', await call('GET', '/calls', RAMU), (b) => b.data.calls.length);

console.log('--- phones (notification-service)');
const devTok = `test-token-${tag}-0123456789`;
show('AJ registers an FCM token', await call('PUT', '/notifications/devices', AJ, { token: devTok, platform: 'android' }), (b) => [b.data.platform, b.data.provider]);
show('AJ devices (configured false: no keys here)', await call('GET', '/notifications/devices', AJ), (b) => [b.data.devices.some((d) => d.token === devTok), b.data.configured]);
const push = await fetch('http://localhost:4005/api/v1/internal/push', { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-key': env.internalApiKey }, body: JSON.stringify({ userIds: [AJ], data: { type: 'call.ringing', callId: 'x' }, kind: 'call', ttlSeconds: 30 }) });
line('internal push (expect 202, 1 device)', [push.status, (await push.json()).data]);
show('AJ unregisters it', await call('DELETE', `/notifications/devices/${devTok}`, AJ), (b) => b.data.removed);

for (const s of [sA, sAJ, sRAMU, sRAHUL]) s.close();
await db.close();
process.exit(0);
