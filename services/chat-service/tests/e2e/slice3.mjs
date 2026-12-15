import { tokenFor } from './token.mjs';
import { io } from 'socket.io-client';
import fs from 'node:fs';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const mongoose = (await import(`file:///${CHAT}/node_modules/mongoose/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '10m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', AMAN = '6a819cd2251c903f73a12155', RAMU = '6a930c68680d90c53ba272c7';
const call = async (method, path, id, body) => {
  const r = await fetch(B + path, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(44), r.status, JSON.stringify(v).slice(0, 220)); };
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);

const notifEnv = Object.fromEntries(fs.readFileSync('../notification-service/.env', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const ndb = await mongoose.createConnection(notifEnv.MONGO_URI).asPromise();
const notifWith = (userId, preview) => ndb.db.collection('notifications').countDocuments({ userId, 'subject.preview': preview });
const startedAt = new Date();

const inbox = (await call('GET', '/conversations', A)).body.data.conversations;
const dm = inbox.find((c) => c.peer?.userId === AJ).id;
const squad = inbox.find((c) => c.title === 'College Squad').id;
const ramu = (await call('GET', '/conversations?filter=requests', A)).body.data.conversations.find((c) => c.peer?.userId === RAMU).id;

const sA = await sock(A), sAJ = await sock(AJ);
await wait(400);

console.log('--- 1:1 (A <-> Ajeet)');
const t1 = await call('GET', `/conversations/${dm}/topics`, A);
show('list', t1, (b) => [b.data.canCreate, b.data.maxTopics, b.data.topics.map((t) => [t.name, t.unreadCount, t.actions.join('/')])]);
const ajUnreadBefore = (await call('GET', `/conversations/${dm}`, AJ)).body.data.unreadCount;
const gym = await call('POST', `/conversations/${dm}/topics`, A, { name: 'Gym', description: 'Weekday workouts' });
show('A creates Gym', gym, (b) => [b.data.name, b.data.order, b.data.actions.join('/'), b.data.notifyMembers]);
const gymId = gym.body.data.id;
await wait(700);
console.log('Ajeet got topic.created'.padEnd(44), JSON.stringify(ev(sAJ, 'topic.created').map((p) => p.topic.name)));
console.log('Ajeet got system message.new'.padEnd(44), JSON.stringify(ev(sAJ, 'message.new').map((p) => p.message.system?.type)));
show('Ajeet unread unchanged by system line', await call('GET', `/conversations/${dm}`, AJ), (b) => [ajUnreadBefore, b.data.unreadCount]);
console.log('push "New topic: Gym" to Ajeet'.padEnd(44), await notifWith(AJ, 'New topic: Gym'));
show('duplicate "gym"', await call('POST', `/conversations/${dm}/topics`, A, { name: 'gym' }), (b) => b.code);
show('"general"', await call('POST', `/conversations/${dm}/topics`, A, { name: 'general' }), (b) => b.code);
show('31 chars', await call('POST', `/conversations/${dm}/topics`, A, { name: 'x'.repeat(31) }), (b) => [b.code, b.details]);
show('empty', await call('POST', `/conversations/${dm}/topics`, A, { name: '  ' }), (b) => [b.code, b.details]);
show('rename Gym -> Gym Buddies', await call('PATCH', `/conversations/${dm}/topics/${gymId}`, A, { name: 'Gym Buddies' }), (b) => b.data.name);
show('rename same name (no-op)', await call('PATCH', `/conversations/${dm}/topics/${gymId}`, A, { name: 'Gym Buddies' }), (b) => b.data.name);
await wait(500);
console.log('Ajeet got topic.updated'.padEnd(44), JSON.stringify(ev(sAJ, 'topic.updated').map((p) => [p.topic.name, p.reason])));
const general = t1.body.data.topics.find((t) => t.isGeneral).id;
show('rename General', await call('PATCH', `/conversations/${dm}/topics/${general}`, A, { name: 'Main' }), (b) => b.code);
show('close General', await call('POST', `/conversations/${dm}/topics/${general}/close`, A), (b) => b.code);
show('Ajeet closes Gym Buddies (1:1 either)', await call('POST', `/conversations/${dm}/topics/${gymId}/close`, AJ), (b) => [b.data.closed, b.data.actions.join('/')]);
show('A sends to closed topic', await call('POST', `/conversations/${dm}/messages`, A, { text: 'hi', topicId: gymId }), (b) => b.code);
show('A reopens', await call('POST', `/conversations/${dm}/topics/${gymId}/reopen`, A), (b) => [b.data.closed]);
show('A sends to reopened topic', await call('POST', `/conversations/${dm}/messages`, A, { text: 'Leg day tomorrow', topicId: gymId }), (b) => b.data.status);
show('Gym thread system lines', await call('GET', `/conversations/${dm}/messages?topicId=${gymId}`, A), (b) => b.data.messages.map((m) => m.kind === 'system' ? m.system.type : m.text).reverse());
show('Ajeet topic unread (Gym Buddies)', await call('GET', `/conversations/${dm}/topics`, AJ), (b) => b.data.topics.map((t) => [t.name, t.unreadCount]));

console.log('--- mute');
const football = t1.body.data.topics.find((t) => t.name === 'Football Sunday').id;
show('Ajeet mutes Football Sunday', await call('POST', `/conversations/${dm}/topics/${football}/mute`, AJ, { muted: true }), (b) => [b.data.muted, b.data.actions.join('/')]);
const quiet = 'muted-check-' + Date.now();
await call('POST', `/conversations/${dm}/messages`, A, { text: quiet, topicId: football });
await wait(800);
console.log('push while muted (expect 0)'.padEnd(44), await notifWith(AJ, quiet));
show('Ajeet unmutes', await call('POST', `/conversations/${dm}/topics/${football}/mute`, AJ, { muted: false }), (b) => [b.data.muted]);
const loud = 'unmuted-check-' + Date.now();
await call('POST', `/conversations/${dm}/messages`, A, { text: loud, topicId: football });
await wait(800);
console.log('push after unmute (expect 1)'.padEnd(44), await notifWith(AJ, loud));
show('A sees mute? (per person, expect false)', await call('GET', `/conversations/${dm}/topics`, A), (b) => b.data.topics.find((t) => t.name === 'Football Sunday').muted);

console.log('--- read one topic');
show('A topics before', await call('GET', `/conversations/${dm}/topics`, A), (b) => b.data.topics.map((t) => [t.name, t.unreadCount]));
show('A reads Football Sunday only', await call('POST', `/conversations/${dm}/read`, A, { topicId: football }), (b) => [b.data.unreadCount, b.data.topicUnread]);

console.log('--- group (College Squad: A admin, Ajeet member)');
show('Ajeet list', await call('GET', `/conversations/${squad}/topics`, AJ), (b) => [b.data.canCreate, b.data.topics.map((t) => [t.name, t.actions.join('/')])]);
show('Ajeet creates', await call('POST', `/conversations/${squad}/topics`, AJ, { name: 'Ajeet topic' }), (b) => b.code);
const trip = (await call('GET', `/conversations/${squad}/topics`, A)).body.data.topics.find((t) => t.name === 'Trip Photos').id;
show('Ajeet renames Trip Photos', await call('PATCH', `/conversations/${squad}/topics/${trip}`, AJ, { name: 'x' }), (b) => b.code);
show('A creates Match Day (notify off)', await call('POST', `/conversations/${squad}/topics`, A, { name: 'Match Day', notifyMembers: false }), (b) => [b.data.name, b.data.notifyMembers]);
await wait(600);
console.log('push for Match Day (expect 0)'.padEnd(44), await notifWith(AJ, 'New topic: Match Day'));
show('A renames Trip Photos', await call('PATCH', `/conversations/${squad}/topics/${trip}`, A, { name: 'Goa Trip' }), (b) => b.data.name);

console.log('--- request + non-member + limit');
show('A creates in Ramu request (pending_in)', await call('POST', `/conversations/${ramu}/topics`, A, { name: 'x' }), (b) => b.code);
show('non-member list', await call('GET', `/conversations/${dm}/topics`, AMAN), (b) => b.code);
let made = (await call('GET', `/conversations/${dm}/topics`, A)).body.data.topics.length;
while (made < 20) { await call('POST', `/conversations/${dm}/topics`, A, { name: `T${made}`, notifyMembers: false }); made++; }
show('21st topic', await call('POST', `/conversations/${dm}/topics`, A, { name: 'One too many', notifyMembers: false }), (b) => [b.code, b.details]);

sA.close(); sAJ.close();
const created = await ndb.db.collection('notifications').find({ createdAt: { $gte: startedAt }, type: { $in: ['chat_new_message', 'chat_group_activity'] } }).project({ _id: 1, userId: 1, 'subject.preview': 1 }).toArray();
console.log('\nnotifications created by this run:', JSON.stringify(created.map((n) => [String(n._id), n.userId, n.subject?.preview])));
await ndb.close();
process.exit(0);
