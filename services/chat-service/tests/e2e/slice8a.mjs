import { tokenFor } from './token.mjs';
/**
 * Slice 8a: invite links (Open joins, Private requests), join requests,
 * invites by name, and the Invite Friends link (user-service).
 *
 *   node tests/e2e/slice8a.mjs <chat-service dir>
 *
 * Makes two groups of its own (A admin, AJ in both); cleanup.mjs removes them.
 * A's connections: AJ, RAMU, RAHUL, BHAKTI. AMAN is not connected.
 */
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', RAHUL = '6a9321b7247043e9ca795432', BHAKTI = '6a9561d1fc7db52fd8519b1c', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  return { status: r.status, body: raw ? JSON.parse(raw) : {} };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(52), r.status, JSON.stringify(v).slice(0, 220)); };
const line = (label, value) => console.log(label.padEnd(52), JSON.stringify(value).slice(0, 220));
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
const tag = Date.now().toString(36);

const sA = await sock(A), sAJ = await sock(AJ), sRAMU = await sock(RAMU), sBHAKTI = await sock(BHAKTI), sRAHUL = await sock(RAHUL);
await wait(400);

console.log('--- invite link, Open group');
const open = (await call('POST', '/groups', A, { name: `Open 8a ${tag}`, groupType: 'open', memberIds: [AJ] })).body.data.group;
show('no link yet', await call('GET', `/groups/${open.id}/invite-link`, A), (b) => b.data);
const l1 = await call('POST', `/groups/${open.id}/invite-link`, A);
show('A makes a link', l1, (b) => [b.data.link.url.startsWith('https://chum.app/g/'), b.data.link.code.length, b.data.link.deepLink.startsWith('chum://g/'), b.data.link.joins]);
const code1 = l1.body.data.link.code;
show('same link on GET', await call('GET', `/groups/${open.id}/invite-link`, A), (b) => b.data.link.code === code1);
show('AJ (member, not admin) sees the link (expect 403)', await call('GET', `/groups/${open.id}/invite-link`, AJ), (b) => b.code);
show('RAMU preview', await call('GET', `/groups/join/${code1}`, RAMU), (b) => [b.data.title, b.data.groupType, b.data.memberCount, b.data.state]);
show('RAMU joins (expect 201)', await call('POST', `/groups/join/${code1}`, RAMU), (b) => b.data);
show('RAMU joins again (expect 200)', await call('POST', `/groups/join/${code1}`, RAMU), (b) => b.data.state);
show('RAMU preview now', await call('GET', `/groups/join/${code1}`, RAMU), (b) => b.data.state);
await wait(400);
line('AJ got member.added via link', ev(sAJ, 'member.added').filter((p) => p.conversationId === open.id).map((p) => [p.userIds.includes(RAMU), p.via]));
show('system line member_joined', await call('GET', `/conversations/${open.id}/messages?limit=1`, AJ), (b) => b.data.messages.map((m) => [m.system?.type, m.system?.data?.via]));
show('RAMU inbox has the group', await call('GET', '/conversations', RAMU), (b) => b.data.conversations.some((c) => c.id === open.id));
show('bad code (expect 404)', await call('GET', '/groups/join/nothere12345', RAHUL), (b) => b.code);
show('A revokes', await call('DELETE', `/groups/${open.id}/invite-link`, A), (b) => b.data);
show('old link after revoke (expect 404)', await call('POST', `/groups/join/${code1}`, RAHUL), (b) => b.code);
const code2 = (await call('POST', `/groups/${open.id}/invite-link`, A)).body.data.link.code;
show('new link works for RAHUL', await call('POST', `/groups/join/${code2}`, RAHUL), (b) => b.data.state);
show('a new link replaces the old', await call('POST', `/groups/${open.id}/invite-link`, A), (b) => b.data.link.code !== code2);
show('previous code now 404', await call('GET', `/groups/join/${code2}`, BHAKTI), (b) => b.code);

console.log('--- Private group: join requests');
const priv = (await call('POST', '/groups', A, { name: `Private 8a ${tag}`, groupType: 'private', memberIds: [AJ] })).body.data.group;
const pcode = (await call('POST', `/groups/${priv.id}/invite-link`, A)).body.data.link;
show('link says by_request', { status: 200, body: pcode }, (b) => b.joins);
show('RAMU opens it (expect 202 requested)', await call('POST', `/groups/join/${pcode.code}`, RAMU), (b) => b.data.state);
show('RAMU again (still 202)', await call('POST', `/groups/join/${pcode.code}`, RAMU), (b) => b.data.state);
show('RAMU preview: requested', await call('GET', `/groups/join/${pcode.code}`, RAMU), (b) => b.data.state);
await wait(400);
line('A (admin) got join_request.new', ev(sA, 'join_request.new').filter((p) => p.conversationId === priv.id).map((p) => [p.request.userId === RAMU, p.request.displayName]));
show('A lists requests', await call('GET', `/groups/${priv.id}/join-requests`, A), (b) => [b.data.count, b.data.requests.map((r) => r.displayName)]);
show('group info shows them (admin)', await call('GET', `/groups/${priv.id}`, A), (b) => [b.data.joinRequestCount, b.data.joinRequests.length, b.data.hasInviteLink, b.data.actions.includes('joinRequests')]);
show('AJ (not admin) lists (expect 403)', await call('GET', `/groups/${priv.id}/join-requests`, AJ), (b) => b.code);
show('RAMU withdraws', await call('DELETE', `/groups/join/${pcode.code}/request`, RAMU), (b) => b.data);
await wait(300);
line('A got join_request.resolved withdrawn', ev(sA, 'join_request.resolved').filter((p) => p.conversationId === priv.id).map((p) => p.status));
const again = await call('POST', `/groups/join/${pcode.code}`, RAMU);
show('RAMU asks again', again, (b) => b.data.state);
await call('POST', `/groups/${priv.id}/admins/${AJ}`, A);
const both = await Promise.all([A, AJ].map((admin) => call('POST', `/groups/${priv.id}/join-requests/${again.body.data.requestId}/approve`, admin)));
show('two admins approve at once (one 200, one 409)', { status: 200, body: both }, (b) => b.map((r) => [r.status, r.body.code ?? r.body.data.status]));
await wait(400);
line('RAMU got join_request.resolved approved', ev(sRAMU, 'join_request.resolved').filter((p) => p.conversationId === priv.id).map((p) => p.status));
show('RAMU is a member now', await call('GET', `/conversations/${priv.id}`, RAMU), (b) => [b.data.kind, b.data.memberCount]);
const rr = await call('POST', `/groups/join/${pcode.code}`, RAHUL);
show('A declines RAHUL', await call('POST', `/groups/${priv.id}/join-requests/${rr.body.data.requestId}/decline`, A), (b) => b.data.status);
show('RAHUL preview: can ask again', await call('GET', `/groups/join/${pcode.code}`, RAHUL), (b) => b.data.state);
show('RAHUL is not in (expect 404)', await call('GET', `/conversations/${priv.id}`, RAHUL), (b) => b.code);

console.log('--- invites by name');
const inv = await call('POST', `/groups/${priv.id}/invites`, A, { userIds: [BHAKTI, RAMU, AMAN, A] });
show('A invites Bhakti + member + stranger + self', inv, (b) => [b.data.invited, b.data.results.map((r) => [r.status, r.reason ?? ''])]);
await wait(400);
line('BHAKTI got invite.new (group card)', ev(sBHAKTI, 'invite.new').map((p) => [p.invite.group.title.startsWith('Private 8a'), p.invite.inviter.displayName]));
show('BHAKTI /chat/invites', await call('GET', '/chat/invites', BHAKTI), (b) => [b.data.count, b.data.invites.map((i) => i.group.title.slice(0, 10))]);
show('resend (still one pending)', await call('POST', `/groups/${priv.id}/invites`, A, { userIds: [BHAKTI] }), (b) => b.data.invited);
show('admin list of invites', await call('GET', `/groups/${priv.id}/invites`, A), (b) => b.data.invites.map((i) => i.invitee.displayName));
show('AJ (admin now) invites RAHUL — not his connection', await call('POST', `/groups/${priv.id}/invites`, AJ, { userIds: [RAHUL] }), (b) => b.data.results.map((r) => [r.status, r.reason]));
show('A invites RAHUL', await call('POST', `/groups/${priv.id}/invites`, A, { userIds: [RAHUL] }), (b) => b.data.invited);
const bid = (await call('GET', '/chat/invites', BHAKTI)).body.data.invites[0].id;
show('BHAKTI accepts', await call('POST', `/chat/invites/${bid}/accept`, BHAKTI), (b) => b.data.status);
show('accept again (expect 409)', await call('POST', `/chat/invites/${bid}/accept`, BHAKTI), (b) => b.code);
show('BHAKTI is in (inbox)', await call('GET', '/conversations', BHAKTI), (b) => b.data.conversations.some((c) => c.id === priv.id));
const rid = (await call('GET', '/chat/invites', RAHUL)).body.data.invites.find((i) => i.conversationId === priv.id).id;
show('A cancels RAHUL\'s invite', await call('DELETE', `/groups/${priv.id}/invites/${rid}`, A), (b) => b.data);
await wait(300);
line('RAHUL got invite.cancelled', ev(sRAHUL, 'invite.cancelled').length);
show('RAHUL accepts the cancelled one (expect 409)', await call('POST', `/chat/invites/${rid}/accept`, RAHUL), (b) => [b.code, b.details]);
await call('POST', `/groups/${priv.id}/invites`, A, { userIds: [RAHUL] });
const rid2 = (await call('GET', '/chat/invites', RAHUL)).body.data.invites.find((i) => i.conversationId === priv.id).id;
show('RAHUL declines', await call('POST', `/chat/invites/${rid2}/decline`, RAHUL), (b) => b.data.status);
show('someone else\'s invite (expect 404)', await call('POST', `/chat/invites/${rid2}/accept`, AMAN), (b) => b.code);
show('member (not admin) invites (expect 403)', await call('POST', `/groups/${priv.id}/invites`, BHAKTI, { userIds: [RAHUL] }), (b) => b.code);

console.log('--- Invite Friends (user-service)');
show('GET /users/me/invite', await call('GET', '/users/me/invite', A), (b) => [b.data.code, b.data.url.includes('/invite/'), b.data.deepLink.startsWith('chum://invite/'), b.data.qrPayload === b.data.url]);

for (const s of [sA, sAJ, sRAMU, sBHAKTI, sRAHUL]) s.close();
process.exit(0);
