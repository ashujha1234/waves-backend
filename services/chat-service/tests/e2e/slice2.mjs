import { tokenFor } from './token.mjs';
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '10m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', AMAN = '6a819cd2251c903f73a12155', RAMU = '6a930c68680d90c53ba272c7';
const call = async (method, path, id, body) => {
  const r = await fetch(B + path, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(40), r.status, JSON.stringify(v).slice(0, 230)); };
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((event, payload) => s.got.push([event, payload]));
  s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const events = (s, name) => s.got.filter(([e]) => e === name).map(([, p]) => p);
const created = [];

// find the seeded A<->Ajeet chat
const inbox = await call('GET', '/conversations', A);
const ajChat = inbox.body.data.conversations.find((c) => c.peer?.userId === AJ);
const cid = ajChat.id;
console.log('A <-> Ajeet chat'.padEnd(40), cid, 'unread', ajChat.unreadCount);

console.log('\n--- thread read');
show('topics', await call('GET', `/conversations/${cid}/topics`, A), (b) => b.data.topics.map((t) => [t.name, t.unreadCount]));
const p1 = await call('GET', `/conversations/${cid}/messages?limit=2`, A);
show('page 1 (limit 2, newest first)', p1, (b) => [b.data.messages.map((m) => [m.text.slice(0, 20), m.isMine, m.status]), b.data.receipts.readUpTo ? 'readUpTo set' : 'no readUpTo', !!b.data.nextCursor]);
show('page 2', await call('GET', `/conversations/${cid}/messages?limit=2&cursor=${p1.body.data.nextCursor}`, A), (b) => b.data.messages.map((m) => [m.text.slice(0, 20), m.isMine, m.status]));

console.log('\n--- send with Ajeet online');
const sAJ = await sock(AJ);
const sA = await sock(A);
await wait(500);
const clientMessageId = 'test-' + Date.now();
const sent = await call('POST', `/conversations/${cid}/messages`, A, { text: 'Bringing the cones too', clientMessageId });
show('A sends', sent, (b) => [b.data.status, b.data.created, b.data.topicId ? 'topic ok' : 'no topic']);
show('A retries same clientMessageId', await call('POST', `/conversations/${cid}/messages`, A, { text: 'Bringing the cones too', clientMessageId }), (b) => [b.data.id === sent.body.data.id, b.data.created]);
await wait(800);
console.log('Ajeet got message.new'.padEnd(40), JSON.stringify(events(sAJ, 'message.new').map((p) => p.message.text)));
console.log('Ajeet got conversation.updated'.padEnd(40), JSON.stringify(events(sAJ, 'conversation.updated').map((p) => p.reason)));
console.log('A got receipt.delivered'.padEnd(40), JSON.stringify(events(sA, 'receipt.delivered').map((p) => p.userId === AJ)));
const ajInbox = await call('GET', '/conversations', AJ);
show('Ajeet inbox row', ajInbox, (b) => { const r = b.data.conversations.find((c) => c.id === cid); return [r.unreadCount, r.lastMessage.text, r.lastMessage.isMine]; });

console.log('\n--- typing');
sA.emit('typing.start', { conversationId: cid });
await wait(500);
console.log('Ajeet got typing.start'.padEnd(40), JSON.stringify(events(sAJ, 'typing.start').map((p) => p.userId === A)));
const sAMAN = await sock(AMAN);
sAMAN.emit('typing.start', { conversationId: cid });
await wait(500);
console.log('Aman (not member) gets error'.padEnd(40), JSON.stringify(events(sAMAN, 'error').map((p) => p.code)));
sA.emit('typing.stop', { conversationId: cid });

console.log('\n--- read');
show('Ajeet reads', await call('POST', `/conversations/${cid}/read`, AJ, {}), (b) => [b.data.unreadCount]);
await wait(600);
console.log('A got receipt.read'.padEnd(40), JSON.stringify(events(sA, 'receipt.read').map((p) => p.userId === AJ)));
show('A thread status now', await call('GET', `/conversations/${cid}/messages?limit=1`, A), (b) => b.data.messages.map((m) => [m.text, m.status]));
show('A reads (topic only)', await call('POST', `/conversations/${cid}/read`, A, { topicId: ajChat ? (await call('GET', `/conversations/${cid}/topics`, A)).body.data.topics[0].id : undefined }), (b) => [b.data.unreadCount, b.data.topicUnread]);

console.log('\n--- validation');
show('empty text', await call('POST', `/conversations/${cid}/messages`, A, { text: '   ' }), (b) => [b.code, b.details]);
show('4001 chars', await call('POST', `/conversations/${cid}/messages`, A, { text: 'x'.repeat(4001) }), (b) => [b.code, b.details]);
show('bad topicId', await call('POST', `/conversations/${cid}/messages`, A, { text: 'hi', topicId: 'ffffffffffffffffffffffff' }), (b) => b.code);
show('not a member sends', await call('POST', `/conversations/${cid}/messages`, AMAN, { text: 'hi' }), (b) => b.code);
show('not a member reads', await call('GET', `/conversations/${cid}/messages`, AMAN), (b) => b.code);

console.log('\n--- request: A -> Aman (not connected), Aman offline');
sAMAN.close();
await wait(500);
const open = await call('POST', '/conversations/direct', A, { userId: AMAN });
const rid = open.body.data.id; created.push(rid);
show('A opens', open, (b) => [b.data.requestState, b.data.created]);
show('A first message', await call('POST', `/conversations/${rid}/messages`, A, { text: 'Hey, loved your talk!' }), (b) => [b.data.status]);
show('A second message', await call('POST', `/conversations/${rid}/messages`, A, { text: 'Also…' }), (b) => [b.code, b.details]);
show('Aman Requests tab', await call('GET', '/conversations?filter=requests', AMAN), (b) => b.data.conversations.filter((c) => c.id === rid).map((c) => [c.title, c.unreadCount, c.lastMessage.text]));
show('A All tab has it', await call('GET', '/conversations', A), (b) => b.data.conversations.filter((c) => c.id === rid).map((c) => [c.requestState]));
const sAMAN2 = await sock(AMAN);
await wait(1200);
console.log('A got receipt.delivered on Aman connect'.padEnd(40), JSON.stringify(events(sA, 'receipt.delivered').filter((p) => p.conversationId === rid).length > 0));
show('Aman replies', await call('POST', `/conversations/${rid}/messages`, AMAN, { text: 'thanks' }), (b) => b.code);
show('Aman reads request', await call('POST', `/conversations/${rid}/read`, AMAN, {}), (b) => [b.data.unreadCount]);
await wait(600);
console.log('A got receipt.read (should be none)'.padEnd(40), JSON.stringify(events(sA, 'receipt.read').filter((p) => p.conversationId === rid)));
show('A sees status', await call('GET', `/conversations/${rid}/messages`, A), (b) => b.data.messages.map((m) => m.status));

console.log('\n--- request from a connection (Ramu -> A, seeded pending_in)');
const ramuRow = (await call('GET', '/conversations?filter=requests', A)).body.data.conversations.find((c) => c.peer?.userId === RAMU);
show('A replies to Ramu (connected)', await call('POST', `/conversations/${ramuRow.id}/messages`, A, { text: 'Sure, let us team up' }), (b) => [b.data.status, b.data.created]);
show('Ramu chat now', await call('GET', `/conversations/${ramuRow.id}`, A), (b) => b.data.requestState);

console.log('\n--- push');
const KEY = env.internalApiKey;
for (const s of [sA, sAJ, sAMAN2]) s.close();
console.log('created test chat ids', JSON.stringify(created));
process.exit(0);
