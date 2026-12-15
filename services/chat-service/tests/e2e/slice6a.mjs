import { tokenFor } from './token.mjs';
/**
 * Slice 6a: reply, reactions, star, pin, forward, delete for me, search,
 * "around" + ?after=, forward picker, and the request rule.
 *
 *   node tests/e2e/slice6a.mjs <chat-service dir>
 *
 * Needs the demo seed for A (--with AJ,RAMU,RAHUL) and no A <-> AMAN chat yet
 * (run-all.sh cleans before this script). Writes in the seeded chats are
 * removed by the next seed; the chats it opens are removed by cleanup.mjs.
 */
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7', AMAN = '6a819cd2251c903f73a12155';
const call = async (method, path, id, body) => {
  const r = await fetch(B + path, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const show = (label, r, pick) => { let v; try { v = pick ? pick(r.body) : r.body; } catch { v = { code: r.body.code, message: r.body.message, details: r.body.details }; } console.log(label.padEnd(52), r.status, JSON.stringify(v).slice(0, 230)); };
const line = (label, value) => console.log(label.padEnd(52), JSON.stringify(value).slice(0, 230));
const sock = (id) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth: { token: tok(id) }, transports: ['websocket'], reconnection: false });
  s.got = []; s.onAny((e, p) => s.got.push([e, p])); s.on('connected', () => resolve(s));
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (s, n) => s.got.filter(([e]) => e === n).map(([, p]) => p);
const send = async (cid, id, text, extra = {}) => { const r = await call("POST", `/conversations/${cid}/messages`, id, { text, ...extra }); if (!r.body.data) console.log("send failed", r.status, JSON.stringify(r.body)); return r.body.data; };
const tag = Date.now().toString(36);

// Importing env.js above restarts chat-service (node --watch on Windows): wait it out.
await wait(3000);
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await wait(1000); }
const sA = await sock(A), sA2 = await sock(A), sAJ = await sock(AJ), sRAMU = await sock(RAMU);
await wait(400);
const rows = (await call('GET', '/conversations', A)).body.data.conversations;
const id = (t) => rows.find((c) => c.title === t).id;
const ajChat = id('Ajeet Singh'), squad = id('College Squad'), cricket = id('Cricket Club');

console.log('--- reply + sender on every message');
const m1 = await send(ajChat, A, `Movie at 7? ${tag}`);
const r1 = await call('POST', `/conversations/${ajChat}/messages`, AJ, { text: 'Yes, booking now', replyToMessageId: m1.id });
show('AJ replies to A (expect replyTo, sender)', r1, (b) => [b.data.replyTo, b.data.sender?.displayName]);
await wait(400);
line('A got message.new with replyTo + sender', ev(sA, 'message.new').filter((p) => p.message.id === r1.body.data.id).map((p) => [p.message.replyTo?.preview, p.message.sender?.displayName]));
show('reply to unknown id (expect 404)', await call('POST', `/conversations/${ajChat}/messages`, AJ, { text: 'x', replyToMessageId: '0123456789abcdef01234567' }), (b) => b.code);
const squadPage = (await call('GET', `/conversations/${squad}/messages?limit=50`, A)).body.data;
// A topic of our own: its topic_created system line, and a second topic for search.
const other = (await call('POST', `/conversations/${squad}/topics`, A, { name: `6a ${tag}`, notifyMembers: false })).body.data;
const sysLine = (await call('GET', `/conversations/${squad}/messages?topicId=${other.id}`, A)).body.data.messages.find((m) => m.kind === 'system');
show('reply across chats (expect 404)', await call('POST', `/conversations/${ajChat}/messages`, A, { text: 'x', replyToMessageId: squadPage.messages.find((m) => m.kind === 'text').id }), (b) => b.code);
show('reply to a system line (expect 400)', await call('POST', `/conversations/${squad}/messages`, A, { text: 'x', replyToMessageId: sysLine.id }), (b) => b.code);
show('1:1 thread: sender on every bubble', await call('GET', `/conversations/${ajChat}/messages?limit=3`, A), (b) => b.data.messages.map((m) => [m.sender?.displayName, m.replyTo ? 'reply' : '-', m.forwarded]));
show('group page keeps old senders map', { status: 200, body: squadPage }, (b) => [Object.keys(b.senders ?? {}).length > 0, b.newerCursor]);

console.log('--- reactions');
show('AJ reacts ❤️', await call('POST', `/messages/${m1.id}/reactions`, AJ, { emoji: '❤️' }), (b) => b.data);
show('AJ changes to 👍 (one per person)', await call('POST', `/messages/${m1.id}/reactions`, AJ, { emoji: '👍' }), (b) => b.data.reactions);
show('A reacts 👍🏽 (skin tone)', await call('POST', `/messages/${m1.id}/reactions`, A, { emoji: '👍🏽' }), (b) => b.data);
show('two emojis (expect 400)', await call('POST', `/messages/${m1.id}/reactions`, A, { emoji: '👍👍' }), (b) => [b.code, b.details]);
show('text (expect 400)', await call('POST', `/messages/${m1.id}/reactions`, A, { emoji: 'ok' }), (b) => b.code);
show('react on a system line (expect 400)', await call('POST', `/messages/${sysLine.id}/reactions`, A, { emoji: '😂' }), (b) => b.code);
show('react on a chat you are not in (expect 404)', await call('POST', `/messages/${m1.id}/reactions`, RAMU, { emoji: '😂' }), (b) => b.code);
show('who reacted', await call('GET', `/messages/${m1.id}/reactions`, A), (b) => [b.data.total, b.data.counts, b.data.people.map((p) => [p.displayName, p.emoji, p.isMine])]);
show('AJ removes his', await call('DELETE', `/messages/${m1.id}/reactions`, AJ), (b) => b.data);
await wait(400);
line('A got reaction.updated x4 (last emoji null)', ev(sA, 'reaction.updated').filter((p) => p.messageId === m1.id).map((p) => p.emoji));
show('thread: reactions + myReaction for A', await call('GET', `/conversations/${ajChat}/messages?limit=5`, A), (b) => b.data.messages.filter((m) => m.id === m1.id).map((m) => [m.reactions, m.myReaction]));

console.log('--- star (private)');
show('A stars AJ reply', await call('POST', `/messages/${r1.body.data.id}/star`, A, { starred: true }), (b) => b.data);
show('A stars own message', await call('POST', `/messages/${m1.id}/star`, A, { starred: true }), (b) => b.data.starredCount);
await wait(400);
line('A second device got message.updated starred', ev(sA2, 'message.updated').filter((p) => p.change === 'starred').length);
line('AJ got nothing about stars (expect 0)', ev(sAJ, 'message.updated').filter((p) => p.change === 'starred').length);
show('GET conversation starredCount (expect 2)', await call('GET', `/conversations/${ajChat}`, A), (b) => b.data.starredCount);
show('starred list', await call('GET', `/conversations/${ajChat}/starred`, A), (b) => [b.data.starredCount, b.data.results.map((r) => [r.topic.name, r.message.text, r.message.starred])]);
show('AJ sees it unstarred', await call('GET', `/conversations/${ajChat}/messages?limit=5`, AJ), (b) => b.data.messages.filter((m) => m.id === m1.id).map((m) => m.starred));
show('A unstars own', await call('POST', `/messages/${m1.id}/star`, A, { starred: false }), (b) => b.data);
show('star a system line (expect 400)', await call('POST', `/messages/${sysLine.id}/star`, A, { starred: true }), (b) => b.code);

console.log('--- pins (College Squad General, max 3)');
const p = [];
for (let i = 1; i <= 4; i++) p.push(await send(squad, i % 2 ? A : AJ, `pin candidate ${i} ${tag}`));
show('A pins 1', await call('POST', `/messages/${p[0].id}/pin`, A, { pinned: true }), (b) => b.data.pins.length);
show('AJ (member, not admin) pins 2', await call('POST', `/messages/${p[1].id}/pin`, AJ, { pinned: true }), (b) => b.data.pins.length);
show('RAMU pins 3', await call('POST', `/messages/${p[2].id}/pin`, RAMU, { pinned: true }), (b) => b.data.pins.length);
show('pin 1 again (no-op, expect 200)', await call('POST', `/messages/${p[0].id}/pin`, A, { pinned: true }), (b) => b.data.pins.length);
show('A pins 4th (expect 409 PIN_LIMIT)', await call('POST', `/messages/${p[3].id}/pin`, A, { pinned: true }), (b) => [b.code, b.details.max, b.details.pins.length]);
show('pin a system line (expect 400)', await call('POST', `/messages/${sysLine.id}/pin`, A, { pinned: true }), (b) => b.code);
const general = squadPage.topic.id;
show('GET pins (order 1,2,3)', await call('GET', `/conversations/${squad}/topics/${general}/pins`, AJ), (b) => [b.data.count, b.data.max, b.data.pins.map((x) => x.message.text.split(' ')[2])]);
show('PUT replace: [4, 2, 1]', await call('PUT', `/conversations/${squad}/topics/${general}/pins`, A, { messageIds: [p[3].id, p[1].id, p[0].id] }), (b) => b.data.pins.map((x) => x.message.text.split(' ')[2]));
show('PUT reorder: [1, 4, 2]', await call('PUT', `/conversations/${squad}/topics/${general}/pins`, AJ, { messageIds: [p[0].id, p[3].id, p[1].id] }), (b) => b.data.pins.map((x) => x.message.text.split(' ')[2]));
show('PUT 4 ids (expect 400)', await call('PUT', `/conversations/${squad}/topics/${general}/pins`, A, { messageIds: p.map((m) => m.id) }), (b) => b.code);
show('PUT id from another chat (expect 404)', await call('PUT', `/conversations/${squad}/topics/${general}/pins`, A, { messageIds: [m1.id] }), (b) => b.code);
await wait(400);
line('RAMU got message.updated changes', ev(sRAMU, 'message.updated').filter((x) => x.conversationId === squad).map((x) => x.change));
line('…last one carries the bar (3 ids)', ev(sRAMU, 'message.updated').filter((x) => x.conversationId === squad).at(-1)?.pins.length);
show('thread: pinned flags', await call('GET', `/conversations/${squad}/messages?limit=6`, RAMU), (b) => b.data.messages.filter((m) => m.text.startsWith('pin candidate')).map((m) => [m.text.split(' ')[2], m.pinned]));
show('unpin 4', await call('POST', `/messages/${p[3].id}/pin`, AJ, { pinned: false }), (b) => b.data.pins.length);

console.log('--- forward');
const fwd = { conversationIds: [squad, cricket], userIds: [RAMU, AMAN], clientMessageId: `f-${tag}` };
show('A forwards to 2 groups + RAMU (new 1:1) + AMAN (not connected)', await call('POST', `/messages/${m1.id}/forward`, A, fwd), (b) => [b.data.sent, b.data.skipped, b.data.results.map((r) => [r.userId ? 'user' : 'chat', r.status, r.code ?? r.created])]);
show('retry same clientMessageId (expect created false)', await call('POST', `/messages/${m1.id}/forward`, A, fwd), (b) => b.data.results.filter((r) => r.status === 'sent').map((r) => r.created));
show('Squad General newest: forwarded copy', await call('GET', `/conversations/${squad}/messages?limit=1`, AJ), (b) => b.data.messages.map((m) => [m.text, m.forwarded, m.sender?.displayName, m.reactions.length]));
const ramuChat = (await call('GET', '/conversations', RAMU)).body.data.conversations.find((c) => c.kind === 'direct' && c.peer?.userId === A);
line('RAMU has the new 1:1 with it', [Boolean(ramuChat), ramuChat?.lastMessage?.text]);
show('6 targets (expect 400)', await call('POST', `/messages/${m1.id}/forward`, A, { conversationIds: [squad, cricket, ajChat], userIds: [RAMU, AMAN, AJ] }), (b) => [b.code, b.details]);
show('no target (expect 400)', await call('POST', `/messages/${m1.id}/forward`, A, {}), (b) => b.code);
show('forward a system line (expect 400)', await call('POST', `/messages/${sysLine.id}/forward`, A, { conversationIds: [cricket] }), (b) => b.code);
show('forward-targets', await call('GET', '/chat/forward-targets', A), (b) => [b.data.groups.map((g) => [g.title, g.memberCount]), b.data.recent.map((x) => x.displayName), b.data.people.map((x) => x.displayName), b.data.maxTargets]);
show('forward-targets q=crick', await call('GET', '/chat/forward-targets?q=crick', A), (b) => [b.data.groups.map((g) => g.title), b.data.recent.length, b.data.people.length]);

console.log('--- delete for me');
const before = ev(sAJ, 'message.deleted').length;
show('A deletes AJ reply for herself', await call('DELETE', `/messages/${r1.body.data.id}`, A), (b) => b.data);
await wait(400);
line('A second device got message.deleted forMe', ev(sA2, 'message.deleted').filter((x) => x.messageId === r1.body.data.id).map((x) => x.forMe));
line('AJ got nothing (expect 0)', ev(sAJ, 'message.deleted').length - before);
show('A thread no longer has it', await call('GET', `/conversations/${ajChat}/messages?limit=5`, A), (b) => b.data.messages.some((m) => m.id === r1.body.data.id));
show('AJ thread still has it', await call('GET', `/conversations/${ajChat}/messages?limit=5`, AJ), (b) => b.data.messages.some((m) => m.id === r1.body.data.id));
show('it left A starred list too (expect 0)', await call('GET', `/conversations/${ajChat}`, A), (b) => b.data.starredCount);
show('delete again (expect 404)', await call('DELETE', `/messages/${r1.body.data.id}`, A), (b) => b.code);
show('react to it (expect 404)', await call('POST', `/messages/${r1.body.data.id}/reactions`, A, { emoji: '😂' }), (b) => b.code);
show('reply to it (expect 404)', await call('POST', `/conversations/${ajChat}/messages`, A, { text: 'x', replyToMessageId: r1.body.data.id }), (b) => b.code);

console.log('--- search + around');
await send(squad, AJ, `Needle in ${other.name} ${tag}`, { topicId: other.id });
await send(squad, A, `needle in general ${tag}`);
show(`search "needle" (expect 2, topics)`, await call('GET', `/conversations/${squad}/messages/search?q=NEEDLE in&limit=5`, RAMU), (b) => [b.data.total, b.data.results.map((r) => [r.topic.name, r.message.sender?.displayName])]);
show('search one topic', await call('GET', `/conversations/${squad}/messages/search?q=needle&topicId=${general}`, RAMU), (b) => b.data.total);
show('search regex chars are literal (expect 0)', await call('GET', `/conversations/${squad}/messages/search?q=${encodeURIComponent('.*')}`, RAMU), (b) => b.data.total);
show('search without q (expect 400)', await call('GET', `/conversations/${squad}/messages/search`, RAMU), (b) => b.code);
show('search hides deleted-for-me', await call('GET', `/conversations/${ajChat}/messages/search?q=booking`, A), (b) => b.data.total);
const ar = await call('GET', `/messages/${p[1].id}/around?limit=5`, RAMU);
show('around pin 2, limit 5', ar, (b) => [b.data.anchorId === p[1].id, b.data.messages.map((m) => m.text.slice(0, 16)), Boolean(b.data.nextCursor), Boolean(b.data.newerCursor)]);
show('…scroll down with ?after=', await call('GET', `/conversations/${squad}/messages?limit=3&after=${ar.body.data.newerCursor}`, RAMU), (b) => [b.data.messages.map((m) => m.text.slice(0, 16)), Boolean(b.data.newerCursor), b.data.nextCursor]);
show('…scroll up with ?cursor=', await call('GET', `/conversations/${squad}/messages?limit=2&cursor=${ar.body.data.nextCursor}`, RAMU), (b) => b.data.messages.map((m) => m.text.slice(0, 16)));
show('cursor + after together (expect 400)', await call('GET', `/conversations/${squad}/messages?cursor=${ar.body.data.nextCursor}&after=${ar.body.data.newerCursor}`, RAMU), (b) => b.code);
show('around a message in another chat (expect 404)', await call('GET', `/messages/${m1.id}/around`, RAMU), (b) => b.code);

console.log('--- request rules (A -> AMAN, not accepted)');
const req = (await call('POST', '/conversations/direct', A, { userId: AMAN })).body.data.id;
const rm = await send(req, A, `Hi Aman ${tag}`);
show('AMAN reacts before accepting (expect 403)', await call('POST', `/messages/${rm.id}/reactions`, AMAN, { emoji: '👍' }), (b) => b.code);
show('A pins in own request (expect 403)', await call('POST', `/messages/${rm.id}/pin`, A, { pinned: true }), (b) => b.code);
show('AMAN may still star it (private)', await call('POST', `/messages/${rm.id}/star`, AMAN, { starred: true }), (b) => b.data.starred);
show('forward into the request (expect skipped)', await call('POST', `/messages/${m1.id}/forward`, A, { conversationIds: [req] }), (b) => b.data.results.map((r) => [r.status, r.code]));

sA.close(); sA2.close(); sAJ.close(); sRAMU.close();
process.exit(0);
