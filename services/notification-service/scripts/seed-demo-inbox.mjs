// Demo inbox for the app developer: one account whose bell holds every notification type.
//
//   cd services/notification-service
//   node scripts/seed-demo-inbox.mjs            # build (or rebuild) the demo inbox
//
// Log in on the app with   notif.demo@example.com / NotifDemo#2026   ("Demo Tester").
//
// Re-runnable: each run deletes the demo inbox and the demo posts / story / hotspots it made last time,
// then makes them again — so after testing Mark all read / delete, just run it again.
// Only the three demo accounts below are touched (notif.demo / notif.helper / notif.helper2).
//
// Needs a DEV backend: the gateway running, OTP_DEBUG_EXPOSE on in auth-service (first run registers the
// accounts with the OTP the server echoes back), and this service's .env (INTERNAL_API_KEY, MONGO_URI).
// SEED_BASE overrides the gateway (default http://localhost:3000/api/v1).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import mongoose from 'mongoose';

const HERE = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(HERE, '..', '.env') });

const BASE = process.env.SEED_BASE || 'http://localhost:3000/api/v1';
const NOTIF = `http://localhost:${process.env.PORT || 4005}${process.env.API_PREFIX || '/api/v1'}`;
const KEY = process.env.INTERNAL_API_KEY;
const PASSWORD = 'NotifDemo#2026';
const ACCOUNTS = {
  demo: { email: 'notif.demo@example.com', fullName: 'Demo Tester', username: 'notif_demo', visibility: 'private' },
  kabir: { email: 'notif.helper@example.com', fullName: 'Kabir Shah', username: 'notif_kabir', visibility: 'public' },
  meera: { email: 'notif.helper2@example.com', fullName: 'Meera Iyer', username: 'notif_meera', visibility: 'public' },
};
const DEMO = '[demo]'; // marks every post / story / hotspot this script makes, so the next run can find them
const IMG = path.resolve(HERE, '../../../CHUM design/CHUM design/auth/Terms & Consent.png');
const image = () => new Blob([fs.existsSync(IMG) ? fs.readFileSync(IMG) : Buffer.from('89504e47', 'hex')], { type: 'image/png' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const call = async (method, p, { body, form, token, base = BASE, internal } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (internal) headers['x-internal-key'] = KEY;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(base + p, { method, headers, body: payload, signal: AbortSignal.timeout(45000) });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 200) }; }
  return { status: res.status, body: json };
};
const must = async (label, method, p, opts) => {
  const r = await call(method, p, opts);
  if (r.status >= 400) throw new Error(`${label}: ${method} ${p} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body;
};
const step = (s) => console.log(`  ${s}`);
const listOf = (d) => [d, d?.items, d?.posts, d?.stories, d?.hotspots, d?.data].find(Array.isArray) ?? [];

/** Logs in, or registers and onboards the account the first time. */
const ensureAccount = async (a) => {
  const login = await call('POST', '/auth/login', { body: { email: a.email, password: PASSWORD } });
  let token = login.body.data?.accessToken ?? login.body.data?.tokens?.accessToken;
  if (!token) {
    await must('register', 'POST', '/auth/register', { body: { email: a.email, password: PASSWORD } });
    const otp = await must('otp', 'POST', '/auth/otp/request', { body: { email: a.email, purpose: 'register' } });
    if (!otp.data?.devCode) throw new Error('No devCode in the OTP reply — turn on OTP_DEBUG_EXPOSE in auth-service (dev only).');
    const v = await must('verify', 'POST', '/auth/otp/verify', { body: { email: a.email, code: otp.data.devCode, purpose: 'register' } });
    token = v.data.accessToken;
    const f = new FormData(); f.append('file', image(), 'avatar.png');
    await call('POST', '/users/me/avatar', { form: f, token });
    await must('basic', 'PUT', '/users/me/basic', { token, body: { fullName: a.fullName, username: a.username, dateOfBirth: '1998-04-12', gender: 'female', location: { address: 'Bandra, Mumbai', city: 'Mumbai', country: 'IN', lat: 19.06, lng: 72.83, source: 'auto' }, bio: 'Demo account for the notifications inbox' } });
    const ind = await must('industries', 'GET', '/catalog/industries?search=', { token });
    await must('professional', 'PUT', '/users/me/professional', { token, body: { jobTitle: 'Designer', company: 'Chum', industries: [ind.data[0].id], experienceBand: '3-5', skills: ['Design'] } });
    await call('POST', '/users/me/onboarding/skip', { token, body: { step: 4 } });
    const cats = await must('categories', 'GET', '/catalog/interest-categories', { token });
    await must('interests', 'PUT', '/users/me/interests', { token, body: { interests: cats.data.categories.slice(0, 3).map((c) => c.id) } });
    step(`registered ${a.email}`);
  }
  await call('PATCH', '/users/me/privacy', { token, body: { visibility: a.visibility } });
  const me = await must('me', 'GET', '/users/me', { token });
  return { ...a, token, id: me.data.userId ?? me.data.id, name: me.data.displayName ?? a.fullName };
};

/** Removes what the last run made: demo posts, stories, hosted hotspots, connections, the inbox. */
const cleanPrevious = async (users) => {
  for (const u of Object.values(users)) {
    for (const p of listOf((await call('GET', '/posts/me', { token: u.token })).body.data)) {
      if (String(p.body ?? '').startsWith(DEMO)) await call('DELETE', `/posts/${p.id}`, { token: u.token });
    }
    for (const s of listOf((await call('GET', '/stories/me', { token: u.token })).body.data)) {
      if (String(s.caption ?? '').startsWith(DEMO)) await call('DELETE', `/stories/${s.id}`, { token: u.token });
    }
    for (const h of listOf((await call('GET', '/hotspots/me/hosting?limit=50', { token: u.token })).body.data)) {
      if (String(h.name ?? '').startsWith('Demo ')) {
        await call('POST', `/hotspots/${h.id}/cancel`, { token: u.token, body: { notify: false } });
        await call('DELETE', `/hotspots/${h.id}/permanent`, { token: u.token });
      }
    }
  }
  // Fresh connection state every run: Kabir connected, Meera's request pending.
  await call('DELETE', `/users/${users.kabir.id}/connect`, { token: users.demo.token });
  await call('DELETE', `/users/${users.meera.id}/connect`, { token: users.demo.token });
  for (const u of Object.values(users)) {
    await call('DELETE', `/internal/users/${u.id}/notifications`, { base: NOTIF, internal: true });
  }
};

const main = async () => {
  if (!KEY) throw new Error('INTERNAL_API_KEY missing in notification-service/.env');
  console.log(`Seeding demo inbox via ${BASE}`);
  const users = {};
  for (const [k, a] of Object.entries(ACCOUNTS)) users[k] = await ensureAccount(a);
  const { demo: D, kabir: K, meera: M } = users;
  step(`demo ${D.id}, kabir ${K.id}, meera ${M.id}`);

  await cleanPrevious(users);
  step('previous demo data removed');
  await must('group activity on', 'PATCH', '/notifications/preferences', { token: D.token, body: { groupActivity: true } });

  // --- real actions (rows a real tap can open) ------------------------------------------------
  await must('kabir requests', 'POST', `/users/${D.id}/connect`, { token: K.token });
  await must('demo accepts kabir', 'POST', `/users/${K.id}/connect`, { token: D.token });
  await must('meera requests (stays pending)', 'POST', `/users/${D.id}/connect`, { token: M.token });

  const pf = new FormData();
  pf.append('body', `${DEMO} Sunday cricket at Shivaji Park — who is in?`); pf.append('visibility', 'connections'); pf.append('media', image(), 'post.png');
  const post = (await must('demo post', 'POST', '/posts', { form: pf, token: D.token })).data;
  await must('kabir likes', 'POST', `/posts/${post.id}/like`, { token: K.token, body: { like: true } });
  await must('kabir comments', 'POST', `/posts/${post.id}/comments`, { token: K.token, body: { body: 'Count me in! What time?' } });
  const mine = (await must('demo comments', 'POST', `/posts/${post.id}/comments`, { token: D.token, body: { body: 'Starting 7 AM sharp' } })).data;
  await must('kabir replies', 'POST', `/posts/${post.id}/comments`, { token: K.token, body: { body: 'Perfect, see you there', parentId: mine.id } });
  const tf = new FormData();
  tf.append('body', `${DEMO} Great match today with @${D.username}`); tf.append('visibility', 'public'); tf.append('taggedUserIds', D.id); tf.append('media', image(), 'post.png');
  await must('kabir tags demo', 'POST', '/posts', { form: tf, token: K.token });
  const sf = new FormData(); sf.append('caption', `${DEMO} Morning run`); sf.append('file', image(), 'story.png');
  const story = (await must('demo story', 'POST', '/stories', { form: sf, token: D.token })).data;
  await must('kabir likes story', 'POST', `/stories/${story.id}/like`, { token: K.token, body: { like: true } });

  const dm = (await must('dm', 'POST', '/conversations/direct', { token: K.token, body: { userId: D.id } })).data;
  const dmId = dm.id ?? dm.conversation?.id;
  const stamp = Date.now();
  await must('dm 1', 'POST', `/conversations/${dmId}/messages`, { token: K.token, body: { text: 'Hey! Are you coming Sunday?', clientMessageId: `demo-${stamp}-1` } });
  await must('dm 2', 'POST', `/conversations/${dmId}/messages`, { token: K.token, body: { text: 'I can pick you up', clientMessageId: `demo-${stamp}-2` } });
  const grp = (await must('group', 'POST', '/groups', { token: K.token, body: { name: 'Demo Cricket Squad', memberIds: [D.id] } })).data;
  const gId = grp.id ?? grp.conversation?.id ?? grp.conversationId ?? grp.group?.id;
  if (gId) await must('group msg', 'POST', `/conversations/${gId}/messages`, { token: K.token, body: { text: 'Bring water bottles', clientMessageId: `demo-${stamp}-3` } });

  const cats = await must('categories', 'GET', '/catalog/interest-categories', { token: D.token });
  const cat = cats.data.categories[0];
  const ints = await must('interests', 'GET', `/catalog/interests?categoryId=${cat.id}`, { token: D.token });
  const act = (ints.data.categories ?? []).flatMap((c) => c.interests ?? [])[0];
  const day = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
  const hotspot = async (u, name, n = 3) => {
    const f = new FormData();
    const b = { name, heading: 'Friendly game', description: 'Demo hotspot for the notifications inbox', categoryId: cat.id, activityId: act.id, tags: ['Casual play'], date: day(n), startTime: '10:00AM', endTime: '12:00PM', timezone: 'Asia/Kolkata', location: { name: 'Shivaji Park', city: 'Mumbai', lat: 19.027, lng: 72.838, locationType: 'public_place' }, maxSpots: 6, visibility: 'public', pricing: { mode: 'free' } };
    for (const [k, v] of Object.entries(b)) f.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    f.append('file', image(), 'cover.png');
    return (await must(`hotspot ${name}`, 'POST', '/hotspots', { token: u.token, form: f })).data;
  };
  const approve = async (host, h, guest) => {
    const list = (await must('requests', 'GET', `/hotspots/${h.id}/requests`, { token: host.token })).data;
    const r = listOf(list).concat(list?.requests ?? []).find((q) => JSON.stringify(q).includes(guest.id));
    await must('approve', 'POST', `/hotspots/requests/${r?.requestId ?? r?.id}/approve`, { token: host.token });
  };
  const football = await hotspot(D, 'Demo Football Saturday');
  await must('kabir joins request', 'POST', `/hotspots/${football.id}/requests`, { token: K.token, body: { message: 'Can I join?', source: 'feed' } });
  await must('meera joins request', 'POST', `/hotspots/${football.id}/requests`, { token: M.token, body: {} });
  const jam = await hotspot(K, 'Demo Rooftop Jam');
  await must('demo requests jam', 'POST', `/hotspots/${jam.id}/requests`, { token: D.token, body: {} });
  await approve(K, jam, D);
  const games = await hotspot(K, 'Demo Board Games', 4);
  await must('kabir invites demo', 'POST', `/hotspots/${games.id}/invites`, { token: K.token, body: { userIds: [D.id] } });
  const picnic = await hotspot(K, 'Demo Beach Picnic', 5);
  await must('demo requests picnic', 'POST', `/hotspots/${picnic.id}/requests`, { token: D.token, body: {} });
  await approve(K, picnic, D);
  await must('kabir cancels picnic', 'POST', `/hotspots/${picnic.id}/cancel`, { token: K.token, body: { reason: 'other', message: 'Rain forecast, so we are calling it off. Sorry!' } });
  step('real actions done');

  // --- every other type, straight into the inbox (point at the real objects above) -------------
  const ingest = (type, rest = {}) => call('POST', '/internal/notifications', { base: NOTIF, internal: true, body: { userId: D.id, type, ...rest } });
  const actor = (u) => ({ userId: u.id, displayName: u.name, username: u.username, avatarUrl: null });
  const hs = (h) => ({ kind: 'hotspot', id: h.id, preview: h.name });
  const conv = (id, preview) => ({ kind: 'conversation', id, preview });
  const payout = { kind: 'payout_account', id: '6ae8000000000000000000b2' }; // no payout account: tap shows "no longer available"
  const rows = [
    // The demo accepted Kabir, so Kabir got the real "accepted" row; give the demo one too.
    ['connection_accepted', { actor: actor(K), subject: { kind: 'connection', id: K.id }, deepLink: `/users/${K.id}` }],
    ['post_liked', { actor: actor(M), subject: { kind: 'post', id: post.id, preview: post.body }, deepLink: `/posts/${post.id}`, groupKey: `post_liked:${post.id}` }], // groups with Kabir's like → "Kabir Shah and 1 other"
    ['comment_liked', { actor: actor(K), subject: { kind: 'comment', id: mine.id, preview: 'Starting 7 AM sharp' }, deepLink: `/posts/${post.id}` }],
    ['story_viewed', { actor: actor(K), subject: { kind: 'story', id: story.id }, deepLink: `/stories/${story.id}` }],
    ['hotspot_joined', { actor: actor(K), subject: hs(football), deepLink: `/hotspots/${football.id}` }],
    ['hotspot_full', { subject: hs(football), deepLink: `/hotspots/${football.id}` }],
    ['hotspot_spots_reopened', { subject: hs(football), deepLink: `/hotspots/${football.id}/requests` }],
    ['hotspot_left', { actor: actor(M), subject: hs(football), deepLink: `/hotspots/${football.id}` }],
    ['hotspot_reviewed', { actor: actor(K), subject: hs(football), deepLink: `/hotspots/${football.id}/insights` }],
    ['hotspot_payment_received', { actor: actor(K), subject: hs(football), deepLink: `/hotspots/${football.id}/attendees`, meta: { amount: 200, currency: 'INR' } }],
    ['hotspot_request_declined', { subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_request_unapproved', { subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_waitlisted', { subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_waitlist_promoted', { subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_spot_reopened_invitee', { subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_host_new_hotspot', { actor: actor(K), subject: hs(games), deepLink: `/hotspots/${games.id}` }],
    ['hotspot_invite_accepted', { actor: actor(K), subject: hs(football), deepLink: `/hotspots/${football.id}` }],
    ['hotspot_starting_soon', { subject: hs(jam), deepLink: `/hotspots/${jam.id}/pass`, meta: { when: 'Today 6:00 PM', startsIn: 'in 2 hours', venue: 'Shivaji Park, Gate 3' } }],
    ['hotspot_host_message', { subject: { ...hs(jam), preview: 'Bring your own bat, we have only two spares.' }, deepLink: `/hotspots/${jam.id}` }],
    ['hotspot_payment_confirmed', { subject: hs(jam), deepLink: `/hotspots/${jam.id}/pass`, meta: { amount: 150, currency: 'INR' } }],
    ['hotspot_payment_reminder', { subject: hs(jam), deepLink: `/hotspots/${jam.id}/requests/me` }],
    ['hotspot_hold_expiring', { subject: hs(jam), deepLink: `/hotspots/${jam.id}` }],
    ['hotspot_hold_expired', { subject: hs(jam), deepLink: `/hotspots/${jam.id}` }],
    ['hotspot_refunded', { subject: hs(picnic), deepLink: `/hotspots/${picnic.id}/refund` }],
    ['hotspot_refund_processed', { subject: hs(picnic), deepLink: `/hotspots/${picnic.id}/refund` }],
    ['hotspot_refund_failed', { subject: hs(picnic), deepLink: `/hotspots/${picnic.id}/refund` }],
    ['payout_account_activated', { subject: payout, deepLink: `/host/payout-accounts/${payout.id}` }],
    ['payout_account_needs_clarification', { subject: payout, deepLink: `/host/payout-accounts/${payout.id}` }],
    ['payout_account_setup_resumed', { subject: payout, deepLink: `/host/payout-accounts/${payout.id}` }],
    ['chat_message_request', { actor: actor(M), subject: conv(dmId, 'Hi! Saw you at the cricket hotspot'), deepLink: `/chat/${dmId}` }],
    ['chat_missed_call', { actor: actor(K), subject: conv(dmId, 'Missed voice call'), deepLink: '/calls' }],
    ['chat_call_reminder', { actor: actor(K), subject: conv(dmId, `Call back ${K.name}`), deepLink: `/chat/${dmId}` }],
    ['chat_new_message', { actor: { userId: null, displayName: 'Chum Support' }, subject: conv(dmId, 'Chum Support is waiting for your reply'), deepLink: '/support/chat' }],
    ['kyc_verified', { subject: { kind: 'connection', id: D.id, preview: 'Your identity has been verified.' }, deepLink: null }],
    ['kyc_rejected', { subject: { kind: 'connection', id: D.id, preview: 'The photo on the ID was blurry. Please upload a clearer one.' }, deepLink: '/profile/verification' }],
    ['security.password_changed', { subject: { preview: 'Your password was changed' } }],
    ['security.email_changed', { subject: { preview: `Your email was changed to ${D.email}` } }],
    ['security.two_step_enabled', { subject: { preview: 'Two-step verification was turned on' } }],
    ['security.two_step_disabled', { subject: { preview: 'Two-step verification was turned off' } }],
    ['security.backup_codes_regenerated', { subject: { preview: 'New backup codes were made. The old ones no longer work' } }],
    ['security.phone_changed', { subject: { preview: 'Your phone number was changed to one ending 4321' } }],
    ['card_scanned', { actor: actor(K), subject: { kind: 'card', id: '6ae800000000000000000118', preview: 'Cricket card' }, deepLink: `/users/${K.id}` }],
  ];
  for (const [type, rest] of rows) {
    const r = await ingest(type, rest);
    if (r.status >= 400) throw new Error(`ingest ${type} → ${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
  }
  step(`${rows.length} more rows written`);
  await sleep(1500);

  // --- spread over TODAY / YESTERDAY / THIS WEEK / EARLIER and mark some read -------------------
  await mongoose.connect(process.env.MONGO_URI);
  const col = mongoose.connection.db.collection('notifications');
  const all = await col.find({ userId: String(D.id) }).sort({ createdAt: -1 }).toArray();
  const H = 3600_000;
  const now = Date.now();
  for (const [i, n] of all.entries()) {
    const age = i < 14 ? i * 0.4 * H : i < 24 ? 26 * H + (i - 14) * H : i < 36 ? 3 * 24 * H + (i - 24) * 3 * H : 10 * 24 * H + (i - 36) * 24 * H;
    const createdAt = new Date(now - age);
    const read = i >= 10 && i % 3 !== 0;
    await col.updateOne({ _id: n._id }, { $set: { createdAt, updatedAt: createdAt, readAt: read ? new Date(createdAt.getTime() + 600_000) : null } });
  }
  await mongoose.disconnect();

  const types = new Set(all.map((n) => n.type));
  const count = (await call('GET', '/notifications/unread-count', { token: D.token })).body.data;
  console.log(`\nDone: ${all.length} rows, ${types.size} types, ${count?.unread} unread.`);
  console.log(`Log in: ${D.email} / ${PASSWORD}`);
};

main().catch(async (e) => {
  console.error(`\nSeed failed: ${e.message}`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
