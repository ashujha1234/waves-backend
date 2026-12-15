import { tokenFor } from './token.mjs';
import { io } from 'socket.io-client';
const CHAT = process.argv[2];
process.chdir(CHAT);
const { env } = await import(`file:///${CHAT}/src/config/env.js`);
const jwt = (await import(`file:///${CHAT}/node_modules/jsonwebtoken/index.js`)).default;
await (await import('./ready.mjs')).waitForChat();
const users = await import(`file:///${CHAT}/src/services/userService.client.js`);
const notif = await import(`file:///${CHAT}/src/services/notification.client.js`);

const userId = process.argv[3];
const token = tokenFor(userId, () => jwt.sign({ sub: userId, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '5m' }));

const run = (auth) => new Promise((resolve) => {
  const s = io('http://localhost:3000', { path: '/chat-socket', auth, transports: ['websocket'], reconnection: false });
  s.on('connected', (p) => { resolve({ ok: true, transport: s.io.engine.transport.name, p }); s.close(); });
  s.on('connect_error', (e) => { resolve({ ok: false, msg: e.message, code: e.data?.code }); s.close(); });
});
console.log('good token :', JSON.stringify(await run({ token })));
console.log('bad token  :', JSON.stringify(await run({ token: 'abc' })));
console.log('no token   :', JSON.stringify(await run({})));
console.log('privacy    :', JSON.stringify(await users.getPrivacy(userId)));
console.log('blocked    :', [...(await users.getBlockedIds(userId))].length, 'ids');
const profiles = await users.getProfiles(token, [userId]);
console.log('profile    :', JSON.stringify(profiles.get(userId))?.slice(0, 160));
const FAKE = 'ffffffffffffffffffffff01';
const r = await notif.notify({ userId: FAKE, type: 'chat_new_message', actor: { userId: '000000000000000000000000', displayName: 'Slice0 Test' }, subject: { kind: 'conversation', id: 'slice0-test', preview: 'test' }, deepLink: '/chat/slice0-test', groupKey: 'slice0-test' });
console.log('notify     :', JSON.stringify(r));
const del = await fetch(env.notificationService.url + env.apiPrefix + '/internal/users/' + FAKE + '/notifications', { method: 'DELETE', headers: { 'x-internal-key': env.internalApiKey } });
console.log('purge      :', del.status, (await del.text()).slice(0, 120));
process.exit(0);
