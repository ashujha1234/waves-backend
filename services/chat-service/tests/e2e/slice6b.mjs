import { tokenFor } from './token.mjs';
/**
 * Slice 6b: uploads, media messages, location, polls, story reply / like,
 * shared media, search over captions / file names / poll questions.
 *
 *   node tests/e2e/slice6b.mjs <chat-service dir>
 *
 * Needs the demo seed for A (--with AJ,RAMU,RAHUL), ffmpeg on PATH (to make
 * the test files) and feed-service running (stories). It posts one story as
 * AJ and deletes it at the end; cleanup.mjs removes the uploads.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
const tok = (id) => tokenFor(id, () => jwt.sign({ sub: id, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '15m' }));
const B = 'http://localhost:3000/api/v1';
const A = '6a8d451e37f8e007838d33b7', AJ = '6a8be6bdf1ccd3e78eadcb61', RAMU = '6a930c68680d90c53ba272c7';
const call = async (method, p, id, body) => {
  const r = await fetch(B + p, { method, headers: { authorization: 'Bearer ' + tok(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const raw = await r.text();
  return { status: r.status, body: raw ? JSON.parse(raw) : {} };
};
const upload = async (url, id, files, fields = {}) => {
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) form.append(field, value);
  for (const f of files) form.append(f.field ?? 'files', new Blob([fs.readFileSync(f.path)], { type: f.type }), f.name ?? path.basename(f.path));
  const r = await fetch(B + url, { method: 'POST', headers: { authorization: 'Bearer ' + tok(id) }, body: form });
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
const tag = Date.now().toString(36);

// --- test files -------------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat6b-'));
const ff = (...args) => execFileSync(env.media.ffmpegPath, ['-v', 'error', '-y', ...args]);
const F = {
  png1: path.join(dir, 'one.png'), png2: path.join(dir, 'two.png'), mp4: path.join(dir, 'clip.mp4'), mp4b: path.join(dir, 'clip2.mp4'),
  m4a: path.join(dir, 'voice.m4a'), pdf: path.join(dir, `Trip report ${tag}.pdf`), exe: path.join(dir, 'tool.exe'),
};
ff('-f', 'lavfi', '-i', 'color=c=red:s=64x48', '-frames:v', '1', F.png1);
ff('-f', 'lavfi', '-i', 'color=c=blue:s=48x64', '-frames:v', '1', F.png2);
ff('-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10', '-t', '2', '-pix_fmt', 'yuv420p', F.mp4);
fs.copyFileSync(F.mp4, F.mp4b);
ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', F.m4a);
fs.writeFileSync(F.pdf, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
fs.writeFileSync(F.exe, 'MZ not really');

// Importing env.js above restarts chat-service (node --watch on Windows): wait it out.
await wait(3000);
for (let i = 0; i < 20; i++) { try { if ((await (await fetch('http://localhost:4006/api/v1/health')).json()).uptime > 2) break; } catch {} await wait(1000); }
const sA = await sock(A), sAJ = await sock(AJ), sRAMU = await sock(RAMU);
await wait(400);
const rows = (await call('GET', '/conversations', A)).body.data.conversations;
const id = (t) => rows.find((c) => c.title === t).id;
const ajChat = id('Ajeet Singh'), squad = id('College Squad');

console.log('--- uploads');
const photos = await upload('/chat/uploads', A, [{ path: F.png1, type: 'image/png' }, { path: F.png2, type: 'image/png' }], { fromCamera: 'true' });
show('2 photos, fromCamera (expect 201, 64x48)', photos, (b) => b.data.attachments.map((a) => [a.kind, a.width, a.height, a.fromCamera, a.url.includes('/chat-uploads/images/')]));
const video = await upload('/chat/uploads', A, [{ path: F.mp4, type: 'video/mp4' }]);
show('video (expect thumbnail, ~2000 ms)', video, (b) => b.data.attachments.map((a) => [a.kind, Boolean(a.thumbnailUrl), a.durationMs, a.width]));
const voice = await upload('/chat/uploads', A, [{ path: F.m4a, type: 'audio/mp4' }], { waveform: '[0.1,0.5,0.9,0.3]', durationMs: '9999' });
show('voice + waveform (server duration wins)', voice, (b) => b.data.attachments.map((a) => [a.kind, a.durationMs, a.waveform]));
const doc = await upload('/chat/uploads', A, [{ path: F.pdf, type: 'application/pdf' }]);
show('document', doc, (b) => b.data.attachments.map((a) => [a.kind, a.name, a.sizeBytes]));
show('octet-stream .png (typed by extension)', await upload('/chat/uploads', A, [{ path: F.png1, type: 'application/octet-stream' }]), (b) => b.data.attachments.map((a) => [a.kind, a.mimeType]));
show('exe (expect 400)', await upload('/chat/uploads', A, [{ path: F.exe, type: 'application/octet-stream' }]), (b) => b.code);
show('photo + video (expect 400)', await upload('/chat/uploads', A, [{ path: F.png1, type: 'image/png' }, { path: F.mp4, type: 'video/mp4' }]), (b) => b.code);
show('2 videos (expect 400)', await upload('/chat/uploads', A, [{ path: F.mp4, type: 'video/mp4' }, { path: F.mp4b, type: 'video/mp4' }]), (b) => b.code);
show('6 photos (expect 400)', await upload('/chat/uploads', A, Array(6).fill({ path: F.png1, type: 'image/png' })), (b) => b.code);
show('no files (expect 400)', await upload('/chat/uploads', A, []), (b) => b.code);
show('bad waveform (expect 400)', await upload('/chat/uploads', A, [{ path: F.m4a, type: 'audio/mp4' }], { waveform: '[5]' }), (b) => [b.code, b.details]);
const thumb = await fetch(video.body.data.attachments[0].thumbnailUrl.replace(/^https?:\/\/[^/]+/, 'http://localhost:3000'));
line('thumbnail served through the gateway', [thumb.status, thumb.headers.get('content-type')]);

console.log('--- media messages');
const ids = (r) => r.body.data.attachments.map((a) => a.id);
const pm = await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(photos), text: `Beach day ${tag}`, clientMessageId: `p-${tag}` });
show('A sends 2 photos + caption', pm, (b) => [b.data.kind, b.data.text, b.data.attachments.length, b.data.attachments[0].fromCamera]);
show('retry same clientMessageId (expect 200)', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(photos), text: `Beach day ${tag}`, clientMessageId: `p-${tag}` }), (b) => [b.data.created, b.data.id === pm.body.data.id]);
show('reuse the same uploads (expect 409)', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(photos) }), (b) => b.code);
show('AJ sends A\'s upload (expect 404)', await call('POST', `/conversations/${ajChat}/messages`, AJ, { attachmentIds: ids(video) }), (b) => b.code);
show('attachments + poll (expect 400)', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(video), poll: { question: 'q', options: ['a', 'b'] } }), (b) => [b.code, b.details]);
await wait(300);
line('AJ got message.new with attachments', ev(sAJ, 'message.new').filter((p) => p.message.id === pm.body.data.id).map((p) => [p.message.kind, p.message.attachments.length]));
show('AJ inbox lastMessage (kind image, caption)', await call('GET', `/conversations/${ajChat}`, AJ), (b) => [b.data.lastMessage.kind, b.data.lastMessage.text]);
show('A sends video', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(video) }), (b) => [b.data.kind, b.data.text, Boolean(b.data.attachments[0].thumbnailUrl)]);
show('voice with a caption (expect 400)', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(voice), text: 'listen' }), (b) => [b.code, b.details]);
show('A sends voice', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(voice) }), (b) => [b.data.kind, b.data.attachments[0].durationMs]);
show('inbox shows voice duration', await call('GET', `/conversations/${ajChat}`, AJ), (b) => [b.data.lastMessage.kind, b.data.lastMessage.durationMs]);
show('A sends document', await call('POST', `/conversations/${ajChat}/messages`, A, { attachmentIds: ids(doc) }), (b) => [b.data.kind, b.data.attachments[0].name]);
show('inbox preview = file name', await call('GET', `/conversations/${ajChat}`, AJ), (b) => b.data.lastMessage.text);
show('AJ replies to the photos (quote has thumbnail)', await call('POST', `/conversations/${ajChat}/messages`, AJ, { text: 'Nice!', replyToMessageId: pm.body.data.id }), (b) => [b.data.replyTo.kind, b.data.replyTo.preview, Boolean(b.data.replyTo.thumbnailUrl)]);

console.log('--- location');
show('A shares a location', await call('POST', `/conversations/${ajChat}/messages`, A, { location: { lat: 19.076, lng: 72.8777, address: 'Marine Drive', city: 'Mumbai', country: 'India', source: 'search' } }), (b) => [b.data.kind, b.data.location]);
show('location + text (expect 400)', await call('POST', `/conversations/${ajChat}/messages`, A, { text: 'here', location: { lat: 1, lng: 2 } }), (b) => b.details);
show('lat 200 (expect 400)', await call('POST', `/conversations/${ajChat}/messages`, A, { location: { lat: 200, lng: 2 } }), (b) => b.details);

console.log('--- polls (College Squad)');
const poll = await call('POST', `/conversations/${squad}/messages`, A, { poll: { question: `Where to eat ${tag}?`, options: ['Pizza', 'Dosa', 'Biryani'] } });
show('A creates a poll (one answer)', poll, (b) => [b.data.kind, b.data.poll]);
show('duplicate options (expect 400)', await call('POST', `/conversations/${squad}/messages`, A, { poll: { question: 'x', options: ['Tea', 'tea'] } }), (b) => b.details);
show('7 options (expect 400)', await call('POST', `/conversations/${squad}/messages`, A, { poll: { question: 'x', options: ['1', '2', '3', '4', '5', '6', '7'] } }), (b) => b.details);
show('1 option (expect 400)', await call('POST', `/conversations/${squad}/messages`, A, { poll: { question: 'x', options: ['1'] } }), (b) => b.details);
const pid = poll.body.data.id;
show('AJ votes Pizza', await call('POST', `/messages/${pid}/vote`, AJ, { optionIds: ['1'] }), (b) => [b.data.poll.voterCount, b.data.poll.myVotes]);
show('RAMU votes Dosa', await call('POST', `/messages/${pid}/vote`, RAMU, { optionIds: ['2'] }), (b) => b.data.poll.options.map((o) => o.votes));
show('AJ changes to Dosa', await call('POST', `/messages/${pid}/vote`, AJ, { optionIds: ['2'] }), (b) => [b.data.poll.options.map((o) => o.votes), b.data.poll.voterCount]);
show('AJ picks two on a one-answer poll (expect 400)', await call('POST', `/messages/${pid}/vote`, AJ, { optionIds: ['1', '2'] }), (b) => b.details);
show('unknown option (expect 400)', await call('POST', `/messages/${pid}/vote`, AJ, { optionIds: ['9'] }), (b) => b.details);
show('AJ takes his vote back', await call('POST', `/messages/${pid}/vote`, AJ, { optionIds: [] }), (b) => [b.data.poll.options.map((o) => o.votes), b.data.poll.voterCount, b.data.poll.myVotes]);
await wait(300);
line('A got poll.updated x4 (no myVotes in it)', [ev(sA, 'poll.updated').filter((p) => p.messageId === pid).length, 'myVotes' in (ev(sA, 'poll.updated')[0]?.poll ?? {})]);
const multi = await call('POST', `/conversations/${squad}/messages`, AJ, { poll: { question: `Which days ${tag}?`, options: ['Sat', 'Sun', 'Mon'], allowMultiple: true } });
show('RAMU picks two on a multi poll', await call('POST', `/messages/${multi.body.data.id}/vote`, RAMU, { optionIds: ['1', '3'] }), (b) => [b.data.poll.options.map((o) => o.votes), b.data.poll.voterCount]);
show('RAMU thread: myVotes on the poll', await call('GET', `/conversations/${squad}/messages?limit=3`, RAMU), (b) => b.data.messages.filter((m) => m.kind === 'poll').map((m) => [m.poll.question.split(' ')[0], m.poll.myVotes]));
show('vote on a text message (expect 400)', await call('POST', `/messages/${pm.body.data.id}/vote`, A, { optionIds: ['1'] }), (b) => b.code);
const fw = await call('POST', `/messages/${multi.body.data.id}/forward`, A, { conversationIds: [ajChat] });
show('forward the poll (copy without votes)', await call('GET', `/conversations/${ajChat}/messages?limit=1`, AJ), (b) => b.data.messages.map((m) => [m.kind, m.forwarded, m.poll.voterCount, fw.body.data.sent]));

console.log('--- stories');
const story = await upload('/stories', AJ, [{ field: 'file', path: F.png1, type: 'image/png' }]);
const storyId = story.body.data?.id ?? story.body.data?.story?.id;
line('AJ posts a story (feed-service)', [story.status, Boolean(storyId)]);
const sr = await call('POST', `/conversations/${ajChat}/messages`, A, { story: { storyId }, text: `Where is this? ${tag}` });
show('A replies to the story', sr, (b) => [b.data.kind, b.data.text, b.data.story.action, Boolean(b.data.story.thumbnailUrl), b.data.story.expired]);
show('story reply without text (expect 400)', await call('POST', `/conversations/${ajChat}/messages`, A, { story: { storyId } }), (b) => b.details);
show('story reply in a group (expect 400)', await call('POST', `/conversations/${squad}/messages`, A, { story: { storyId }, text: 'x' }), (b) => b.code);
show('unknown story (expect 404)', await call('POST', `/conversations/${ajChat}/messages`, A, { story: { storyId: '0123456789abcdef01234567' }, text: 'x' }), (b) => b.code);
show('forward a story reply (expect skipped)', await call('POST', `/messages/${sr.body.data.id}/forward`, A, { conversationIds: [squad] }), (b) => b.data.results.map((r) => [r.status, r.code]));
show('A likes the story', await call('POST', `/stories/${storyId}/like`, A, { like: true }), (b) => b.data);
await wait(1500);
const likes = async () => (await call('GET', `/conversations/${ajChat}/messages?limit=10`, AJ)).body.data.messages.filter((m) => m.kind === 'story_ref' && m.story.action === 'like');
line('AJ sees "liked your story" from A', (await likes()).map((m) => [m.senderId === A, m.text, m.story.storyId === storyId]));
await call('POST', `/stories/${storyId}/like`, A, { like: false });
await call('POST', `/stories/${storyId}/like`, A, { like: true });
await wait(1500);
line('like again after unlike: still one message', (await likes()).length);
show('AJ deletes the story (expect 204)', await call('DELETE', `/stories/${storyId}`, AJ), () => 'deleted');

console.log('--- links, shared media, search');
const lm = await call('POST', `/conversations/${ajChat}/messages`, A, { text: `Tickets: https://example.com/tickets?id=7, and www.example.org. Internal http://127.0.0.1:3000/x ${tag}` });
show('text with 3 links', lm, (b) => b.data.links.map((l) => [l.domain, l.title]));
await wait(env.links.timeoutMs + 1500);
show('media tab (2 photos + 1 video)', await call('GET', `/conversations/${ajChat}/media?type=media`, A), (b) => [b.data.counts, b.data.items.map((i) => [i.attachment.kind, i.caption])]);
show('docs tab', await call('GET', `/conversations/${ajChat}/media?type=docs`, AJ), (b) => b.data.items.map((i) => [i.attachment.name, i.sender?.displayName]));
show('links tab (127.0.0.1 never fetched: null)', await call('GET', `/conversations/${ajChat}/media?type=links`, AJ), (b) => b.data.items.map((i) => [i.domain, i.title]));
show('bad type (expect 400)', await call('GET', `/conversations/${ajChat}/media?type=music`, A), (b) => b.code);
show('search a caption', await call('GET', `/conversations/${ajChat}/messages/search?q=beach day ${tag}`, AJ), (b) => [b.data.total, b.data.results.map((r) => r.message.kind)]);
show('search a file name', await call('GET', `/conversations/${ajChat}/messages/search?q=trip report ${tag}`, AJ), (b) => [b.data.total, b.data.results.map((r) => r.message.kind)]);
show('search a poll question', await call('GET', `/conversations/${squad}/messages/search?q=where to eat ${tag}`, RAMU), (b) => [b.data.total, b.data.results.map((r) => r.message.kind)]);
show('search a place', await call('GET', `/conversations/${ajChat}/messages/search?q=marine drive`, AJ), (b) => b.data.results.map((r) => r.message.kind));

sA.close(); sAJ.close(); sRAMU.close();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
