import { tokenFor } from './token.mjs';
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
// Importing env.js above restarts chat-service (node --watch on Windows): wait it out.
await new Promise((r) => setTimeout(r, 3000));
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await new Promise((r) => setTimeout(r, 1000)); }
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '10m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', BHAKTI = '6a9561d1fc7db52fd8519b1c', AJEET = '6a8be6bdf1ccd3e78eadcb61', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, path, id, body) => {
  const r = await fetch(B + path, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(34), r.status, JSON.stringify(v).slice(0, 260)); };

const phase = process.argv[3];
if (phase === 'direct') {
  show('internal interests (A)', { status: 0, body: await (await fetch(`${env.userService.url}${env.apiPrefix}/internal/users/${A}/interest-categories`, { headers: { 'x-internal-key': env.internalApiKey } })).json() });
  show('internal privacy (A)', { status: 0, body: await (await fetch(`${env.userService.url}${env.apiPrefix}/internal/users/${A}/privacy`, { headers: { 'x-internal-key': env.internalApiKey } })).json() });
  show('inbox empty', await call('GET', '/conversations', A), (b) => b.data.counts);
  show('direct to connection (new)', await call('POST', '/conversations/direct', A, { userId: BHAKTI }), (b) => ({ s: b.data.requestState, c: b.data.category, created: b.data.created, title: b.data.title, online: b.data.peer?.isOnline }));
  show('direct to connection (again)', await call('POST', '/conversations/direct', A, { userId: BHAKTI }), (b) => ({ s: b.data.requestState, created: b.data.created }));
  show('direct to non-connection', await call('POST', '/conversations/direct', A, { userId: AMAN }), (b) => ({ s: b.data.requestState, c: b.data.category, created: b.data.created }));
  show('other side of request', await call('POST', '/conversations/direct', AMAN, { userId: A }), (b) => ({ s: b.data.requestState, created: b.data.created }));
  show('self', await call('POST', '/conversations/direct', A, { userId: A }), (b) => b.code);
  show('unknown user', await call('POST', '/conversations/direct', A, { userId: 'ffffffffffffffffffffffff' }), (b) => b.code);
  show('missing userId', await call('POST', '/conversations/direct', A, {}), (b) => [b.code, b.details]);
  show('inbox still empty (no msgs)', await call('GET', '/conversations', A), (b) => [b.data.conversations.length, b.data.counts]);
}
if (phase === 'inbox') {
  const all = await call('GET', '/conversations', A);
  show('all', all, (b) => b.data.conversations.map((c) => [c.title, c.kind, c.pinned, c.unreadCount, c.lastMessage?.senderName, c.category?.slug]));
  show('counts', all, (b) => b.data.counts);
  show('unread', await call('GET', '/conversations?filter=unread', A), (b) => b.data.conversations.map((c) => c.title));
  show('requests', await call('GET', '/conversations?filter=requests', A), (b) => b.data.conversations.map((c) => [c.title, c.requestState]));
  show('archived', await call('GET', '/conversations?filter=archived', A), (b) => b.data.conversations.map((c) => c.title));
  const slug = all.body.data.conversations.find((c) => c.category)?.category.slug;
  show(`category=${slug}`, await call('GET', `/conversations?category=${slug}`, A), (b) => [b.data.conversations.map((c) => c.title), b.data.counts]);
  show('q=cricket', await call('GET', '/conversations?q=cricket', A), (b) => b.data.conversations.map((c) => c.title));
  // page through with limit=1
  let cursor = null, seen = [];
  do {
    const r = await call('GET', `/conversations?limit=1${cursor ? '&cursor=' + cursor : ''}`, A);
    seen.push(r.body.data.conversations.map((c) => c.title)[0]); cursor = r.body.data.nextCursor;
  } while (cursor && seen.length < 10);
  console.log('paged limit=1'.padEnd(34), JSON.stringify(seen));
  show('limit=500 clamps', await call('GET', '/conversations?limit=500', A), (b) => [b.data.limit, b.data.maxLimit, b.data.requestedLimit]);
  show('bad filter', await call('GET', '/conversations?filter=x', A), (b) => b.code);
  show('bad cursor', await call('GET', '/conversations?cursor=zzz', A), (b) => b.code);
  show('page param refused', await call('GET', '/conversations?page=2', A), (b) => b.code);
  const id = all.body.data.conversations[0].id;
  show('one row', await call('GET', `/conversations/${id}`, A), (b) => [b.data.title, b.data.role]);
  show('not member', await call('GET', `/conversations/${id}`, AMAN), (b) => b.code);
  show('bad id', await call('GET', '/conversations/abc', A), (b) => b.code);
}
if (phase === 'presence') {
  const watcher = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(AJEET) }, transports: ['websocket'], reconnection: false });
  const got = [];
  watcher.on('presence.update', (p) => got.push(p));
  await new Promise((r) => watcher.on('connected', r));
  const stranger = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(AMAN) }, transports: ['websocket'], reconnection: false });
  const strangerGot = [];
  stranger.on('presence.update', (p) => strangerGot.push(p));
  await new Promise((r) => stranger.on('connected', r));
  const a = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(A) }, transports: ['websocket'], reconnection: false });
  await new Promise((r) => a.on('connected', r));
  await new Promise((r) => setTimeout(r, 1500));
  a.close();
  await new Promise((r) => setTimeout(r, 1500));
  console.log('connection (Ajeet) got', JSON.stringify(got.map((p) => [p.userId === A, p.isOnline])));
  console.log('stranger (Aman) got   ', JSON.stringify(strangerGot));
  watcher.close(); stranger.close();
}
process.exit(0);
