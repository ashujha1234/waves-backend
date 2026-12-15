import { tokenFor } from './token.mjs';
import { io } from 'socket.io-client';
import fs from 'node:fs';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', AMAN = '6a819cd2251c903f73a12155', BHAKTI = '6a9561d1fc7db52fd8519b1c';
const call = async (method, path, id, body) => {
  const r = await fetch(B + path, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(46), r.status, JSON.stringify(v).slice(0, 230)); };
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
const created = [];

const sAJ = await sock(AJ);
const sA = await sock(A);
await wait(400);

console.log('--- create');
const g = await call('POST', '/groups', A, { name: 'Slice4 Test', description: 'testing', groupType: 'private', category: 'sports', memberIds: [AJ, RAMU, AMAN, A] });
show('A creates (AJ, Ramu ok; Aman not conn; self)', g, (b) => [b.data.group.memberCount, b.data.group.category?.slug, b.data.group.actions.length, b.data.skipped]);
const gid = g.body.data.group.id; created.push(gid);
await wait(600);
console.log('Ajeet got conversation.updated created'.padEnd(46), JSON.stringify(ev(sAJ, 'conversation.updated').filter((p) => p.conversationId === gid).map((p) => p.reason)));
show('Ajeet inbox has the group', await call('GET', '/conversations', AJ), (b) => b.data.conversations.filter((c) => c.id === gid).map((c) => [c.title, c.kind, c.lastMessage?.text, c.role]));
show('empty memberIds', await call('POST', '/groups', A, { name: 'x', memberIds: [] }), (b) => [b.code, b.details]);
show('only a non-connection', await call('POST', '/groups', A, { name: 'x', memberIds: [AMAN] }), (b) => [b.code, b.details?.skipped]);
show('bad category', await call('POST', '/groups', A, { name: 'x', memberIds: [AJ], category: 'nope' }), (b) => b.code);
show('name 51 chars', await call('POST', '/groups', A, { name: 'x'.repeat(51), memberIds: [AJ] }), (b) => [b.code, b.details]);

console.log('--- info, edit, photo');
show('Ajeet GET group (member)', await call('GET', `/groups/${gid}`, AJ), (b) => [b.data.me.role, b.data.actions, b.data.membersPreview.map((m) => [m.role, m.isMe, m.actions.join('/')]), b.data.onlineCount]);
show('Ajeet edits (member)', await call('PATCH', `/groups/${gid}`, AJ, { name: 'Hacked' }), (b) => b.code);
show('A renames', await call('PATCH', `/groups/${gid}`, A, { name: 'Slice4 Renamed', description: '' }), (b) => [b.data.title, b.data.description]);
show('Ajeet inbox title', await call('GET', `/conversations/${gid}`, AJ), (b) => b.data.title);
const png = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D4944415478DA63F8FFFF3F0005FE02FEA7D605A40000000049454E44AE426082', 'hex');
const upload = async (id) => {
  const form = new FormData();
  form.append('photo', new Blob([png], { type: 'image/png' }), 'g.png');
  const r = await fetch(`${B}/groups/${gid}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + tok(id) }, body: form });
  return { status: r.status, body: await r.json() };
};
const ph = await upload(A);
show('A sets photo', ph, (b) => b.data.avatarUrl?.split('/').slice(-2).join('/'));
const local = ph.body.data.avatarUrl.replace(/^https?:\/\/[^/]+/, 'http://localhost:3000');
console.log('photo served via gateway'.padEnd(46), (await fetch(local)).status);
show('Ajeet sets photo (member)', await upload(AJ), (b) => b.code);

console.log('--- members');
show('add Bhakti, Ajeet(again), Aman', await call('POST', `/groups/${gid}/members`, A, { userIds: [BHAKTI, AJ, AMAN] }), (b) => [b.data.added, b.data.skipped]);
await wait(500);
console.log('Ajeet got member.added'.padEnd(46), JSON.stringify(ev(sAJ, 'member.added').map((p) => p.userIds)));
const p1 = await call('GET', `/groups/${gid}/members?limit=2`, A);
show('members page 1 (limit 2)', p1, (b) => [b.data.members.map((m) => [m.role, m.displayName]), b.data.total, !!b.data.nextCursor]);
show('members page 2', await call('GET', `/groups/${gid}/members?limit=2&cursor=${p1.body.data.nextCursor}`, A), (b) => b.data.members.map((m) => m.displayName));
show('members q=bhakti', await call('GET', `/groups/${gid}/members?q=bhakti`, A), (b) => b.data.members.map((m) => m.displayName));
show('make Ajeet admin', await call('POST', `/groups/${gid}/admins/${AJ}`, A), (b) => b.data);
show('Ajeet actions now', await call('GET', `/groups/${gid}`, AJ), (b) => b.data.actions.length);

console.log('--- group ticks + seen by');
const sent = await call('POST', `/conversations/${gid}/messages`, A, { text: 'group tick test' });
show('A sends (only Ajeet online)', sent, (b) => b.data.status);
const mid = sent.body.data.id;
await call('GET', `/conversations/${gid}/messages`, RAMU);
await call('GET', `/conversations/${gid}/messages`, BHAKTI);
await wait(600);
show('A status after all fetched', await call('GET', `/conversations/${gid}/messages?limit=1`, A), (b) => b.data.messages[0].status);
const lastDel = ev(sA, 'receipt.delivered').filter((p) => p.conversationId === gid).pop();
console.log('A last receipt.delivered conversationUpTo'.padEnd(46), JSON.stringify(lastDel && new Date(lastDel.conversationUpTo) >= new Date(sent.body.data.createdAt)));
show('seen-by before reads', await call('GET', `/conversations/${gid}/messages/${mid}/seen-by`, A), (b) => [b.data.seen.length, b.data.delivered.length, b.data.hiddenCount, b.data.memberCount]);
for (const u of [AJ, RAMU, BHAKTI]) await call('POST', `/conversations/${gid}/read`, u, {});
await wait(600);
show('A status after all read', await call('GET', `/conversations/${gid}/messages?limit=1`, A), (b) => b.data.messages[0].status);
show('seen-by after reads', await call('GET', `/conversations/${gid}/messages/${mid}/seen-by`, A), (b) => [b.data.seen.map((s) => s.displayName), b.data.hiddenCount]);
show('Ajeet asks seen-by of A message', await call('GET', `/conversations/${gid}/messages/${mid}/seen-by`, AJ), (b) => b.code);
show('Ajeet page has senders map', await call('GET', `/conversations/${gid}/messages?limit=3`, AJ), (b) => Object.values(b.data.senders ?? {}).map((s) => s.displayName));

console.log('--- mute, report');
show('Ajeet mutes group', await call('POST', `/conversations/${gid}/mute`, AJ, { muted: true }), (b) => b.data);
show('Ajeet GET me.muted', await call('GET', `/groups/${gid}`, AJ), (b) => b.data.me.muted);
show('Bhakti reports (spam)', await call('POST', `/groups/${gid}/report`, BHAKTI, { reason: 'spam' }), (b) => b.data);
show('bad reason', await call('POST', `/groups/${gid}/report`, BHAKTI, { reason: 'boring' }), (b) => b.code);
show('non-member reports', await call('POST', `/groups/${gid}/report`, AMAN, { reason: 'spam' }), (b) => b.code);

console.log('--- remove, leave');
show('Ajeet (admin) removes Ramu', await call('DELETE', `/groups/${gid}/members/${RAMU}`, AJ), (b) => b.data);
await wait(400);
console.log('A got member.removed'.padEnd(46), JSON.stringify(ev(sA, 'member.removed').map((p) => [p.userId === RAMU, p.reason])));
show('Ramu GET group', await call('GET', `/groups/${gid}`, RAMU), (b) => b.code);
show('Ramu inbox has it?', await call('GET', '/conversations', RAMU), (b) => b.data.conversations.some((c) => c.id === gid));
show('Ajeet removes self', await call('DELETE', `/groups/${gid}/members/${AJ}`, AJ), (b) => b.code);
show('A leaves (Ajeet still admin)', await call('POST', `/groups/${gid}/leave`, A, {}), (b) => b.data);
show('Ajeet leaves, last admin, no newAdmin', await call('POST', `/groups/${gid}/leave`, AJ, {}), (b) => [b.code, b.details?.candidates?.length]);
show('Ajeet leaves with newAdminId=Bhakti', await call('POST', `/groups/${gid}/leave`, AJ, { newAdminId: BHAKTI }), (b) => b.data);
show('Bhakti role', await call('GET', `/groups/${gid}`, BHAKTI), (b) => [b.data.me.role, b.data.memberCount]);
show('Bhakti leaves, last one', await call('POST', `/groups/${gid}/leave`, BHAKTI, {}), (b) => b.data);
show('group gone', await call('GET', `/groups/${gid}`, BHAKTI), (b) => b.code);

console.log('--- delete');
const g2 = await call('POST', '/groups', A, { name: 'Slice4 Delete', memberIds: [AJ] });
const g2id = g2.body.data.group.id; created.push(g2id);
show('Ajeet (member) deletes', await call('DELETE', `/groups/${g2id}`, AJ), (b) => b.code);
show('A deletes', await call('DELETE', `/groups/${g2id}`, A), (b) => b.data);
await wait(400);
console.log('Ajeet got conversation.updated deleted'.padEnd(46), JSON.stringify(ev(sAJ, 'conversation.updated').filter((p) => p.conversationId === g2id).map((p) => p.reason)));
show('Ajeet GET deleted group', await call('GET', `/groups/${g2id}`, AJ), (b) => b.code);

console.log('--- seed group where A is member (Hackathon Delhi)');
const hack = (await call('GET', '/conversations', A)).body.data.conversations.find((c) => c.title === 'Hackathon Delhi');
show('A view', await call('GET', `/groups/${hack.id}`, A), (b) => [b.data.me.role, b.data.actions, b.data.membersPreview.map((m) => [m.displayName, m.role, m.actions.join('/')])]);
show('A topics canCreate', await call('GET', `/conversations/${hack.id}/topics`, A), (b) => b.data.canCreate);
show('not a group (1:1 id)', await call('GET', `/groups/${(await call('GET', '/conversations', A)).body.data.conversations.find((c) => c.kind === 'direct').id}`, A), (b) => b.code);

sA.close(); sAJ.close();
console.log('\ncreated groups', JSON.stringify(created), 'photo', ph.body.data.avatarUrl.split('/').pop());
process.exit(0);
