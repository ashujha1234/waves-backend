#!/usr/bin/env node
/**
 * Fills blank media across the whole development database, so testers do not
 * land on grey circles, empty cards and text-only feeds.
 *
 *   npm run backfill:media                       fill what is blank
 *   npm run backfill:media -- --dry-run          only count
 *   npm run backfill:media -- --replace-keys=<regex>
 *        also treat as blank any avatar, cover or post media whose stored key
 *        matches — e.g. to swap out pictures an earlier run put there.
 *   npm run backfill:media -- --fix-broken
 *        also treat as blank media whose file is gone (404) or is a 1x1
 *        placeholder — both look empty in the app.
 *
 * - Accounts with no profile photo get one of the portraits in
 *   tools/demo-media/pexels/avatars/people-*.jpg.
 * - Hotspots with no cover get a photo matched to their name and activity
 *   (cricket → cricket, open mic → open mic …). Cancelled ones too.
 * - Text-only posts are replaced: a new post with the same text, visibility and
 *   author, with a matching photo (every fourth a clip), and only once that
 *   succeeds is the old one deleted. Posts with likes or comments are never
 *   replaced, since that would lose them.
 *
 * Mongo is only *read*, to find what is blank (there is no API that lists every
 * user). Every change goes through the real API, with a token from
 * POST /auth/dev/token for the owner, so the same validation and storage paths
 * apply as for a real upload. Needs the stack running with NODE_ENV=development,
 * and `npm run media:fetch` done once.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as media from './demoMedia.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SV = path.join(ROOT, 'services');
const GW = process.env.DEMO_BASE_URL || 'http://127.0.0.1:3000/api/v1';
const DRY = process.argv.includes('--dry-run');
const FIX_BROKEN = process.argv.includes('--fix-broken');
const REPLACE = (() => {
  const arg = process.argv.find((a) => a.startsWith('--replace-keys='));
  return arg ? new RegExp(arg.slice('--replace-keys='.length)) : null;
})();

if (!media.hasPexels()) {
  console.error('\n  ✗ tools/demo-media/pexels/ is missing. Run `npm run media:fetch` first.\n');
  process.exit(1);
}

const require = createRequire(path.join(SV, 'user-service', 'package.json'));
const mongoose = require('mongoose');

const mongoUri = (svc) => fs
  .readFileSync(path.join(SV, svc, '.env'), 'utf8')
  .match(/^MONGO_URI=(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');

const PEOPLE = fs.readdirSync(path.join(media.PEXELS_DIR, 'avatars'))
  .filter((f) => f.startsWith('people-')).sort();
const person = (i) => {
  const f = PEOPLE[i % PEOPLE.length];
  return [fs.readFileSync(path.join(media.PEXELS_DIR, 'avatars', f)), f];
};

/** Posts with no recognisable topic rotate through these, so the feed is varied. */
const ROTATION = ['cricket', 'football', 'chai', 'mumbai', 'sports', 'boardgames', 'openmic', 'sketching', 'badminton'];
const counters = {};
const photoFor = (text, i) => {
  const topic = media.topicFor(text, ROTATION[i % ROTATION.length]);
  const n = counters[topic] ?? 0;
  counters[topic] = n + 1;
  return { topic, file: media.photo(topic, n) };
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** fetch with retry on 429 — the limiter is expected to catch a run this size. */
const send = async (method, url, { token, json, form } = {}) => {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fetch(GW + url, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
      },
      body: json ? JSON.stringify(json) : form?.(),
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 5000 * (attempt + 1);
      // eslint-disable-next-line no-await-in-loop
      await sleep(wait);
      continue;
    }
    const body = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data: body?.data ?? body, message: body?.message };
  }
  return { status: 429, ok: false, message: 'still rate limited after retries' };
};

const multipart = (field, files, extra = {}) => () => {
  const form = new FormData();
  for (const [bytes, name] of files) {
    form.append(field, new Blob([bytes], { type: media.MIME[path.extname(name).toLowerCase()] }), name);
  }
  for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
  return form;
};

const tokens = new Map();
const tokenFor = async (userId) => {
  if (!tokens.has(userId)) {
    const r = await send('POST', '/auth/dev/token', { json: { userId } });
    const t = r.data?.accessToken ?? r.data?.tokens?.accessToken;
    if (!t) throw new Error(`dev token for ${userId}: ${r.status} ${r.message ?? ''}`);
    tokens.set(userId, t);
  }
  return tokens.get(userId);
};

/** Runs `fn` over `items` a few at a time; collects failures instead of stopping. */
const pool = async (label, items, fn, size = 4) => {
  let done = 0; const failed = [];
  const queue = [...items.entries()];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) {
      const [i, item] = queue.shift();
      try {
        // eslint-disable-next-line no-await-in-loop
        await fn(item, i);
        done += 1;
      } catch (e) {
        failed.push(e.message);
      }
    }
  }));
  console.log(`  ${label}: ${done} done, ${failed.length} failed`);
  for (const m of failed.slice(0, 8)) console.log(`     ! ${m}`);
  if (failed.length > 8) console.log(`     … and ${failed.length - 8} more`);
};

const run = async () => {
  const health = await send('GET', '/health');
  if (health.status !== 200) throw new Error('Stack not answering. Start it with `npm run dev`.');

  const [auth, users, feed, hot] = await Promise.all(
    ['auth-service', 'user-service', 'feed-service', 'hotspot-service']
      .map((s) => mongoose.createConnection(mongoUri(s)).asPromise())
  );

  /**
   * --fix-broken: a stored key whose file is gone (404) shows as blank in the
   * app just like no key at all, and so does a 1x1 placeholder image that some
   * QA scripts uploaded. Both are checked here and treated as blank.
   */
  const ORIGIN = new URL(GW).origin;
  const missing = async (prefix, keys) => {
    const bad = new Set();
    const queue = [...new Set(keys.filter(Boolean))];
    await Promise.all(Array.from({ length: 16 }, async () => {
      while (queue.length) {
        const key = queue.shift();
        // eslint-disable-next-line no-await-in-loop
        const r = await fetch(`${ORIGIN}/${prefix}/${key}`, { method: 'HEAD' }).catch(() => null);
        if (!r || r.status === 404) bad.add(key);
      }
    }));
    return bad;
  };
  const tiny = (m) => (m.type === 'image' && ((m.width && m.width <= 2) || (m.sizeBytes && m.sizeBytes < 1000)));

  let brokenAvatars = new Set(); let brokenCovers = new Set(); let brokenPosts = [];
  if (FIX_BROKEN) {
    const profs = await users.collection('profiles').find({ avatarKey: { $nin: [null, ''] } }, { projection: { userId: 1, avatarKey: 1 } }).toArray();
    const badA = await missing('uploads', profs.map((p) => p.avatarKey));
    brokenAvatars = new Set(profs.filter((p) => badA.has(p.avatarKey)).map((p) => p.userId));

    const hs = await hot.collection('hotspots').find({ coverKey: { $nin: [null, ''] } }, { projection: { coverKey: 1 } }).toArray();
    const badC = await missing('hotspot-uploads', hs.map((h) => h.coverKey));
    brokenCovers = new Set(hs.filter((h) => badC.has(h.coverKey)).map((h) => String(h._id)));

    const ps = await feed.collection('posts').find({ status: 'active', 'media.0': { $exists: true } }).toArray();
    const badP = await missing('feed-uploads', ps.flatMap((p) => p.media.map((m) => m.key)));
    const broken = ps.filter((p) => p.media.some((m) => badP.has(m.key) || tiny(m)));
    const kept = broken.filter((p) => (p.counts?.likes || 0) > 0 || (p.counts?.comments || 0) > 0);
    brokenPosts = broken.filter((p) => !kept.includes(p));
    console.log(`\n  Broken: ${brokenAvatars.size} profile photo(s), ${brokenCovers.size} cover(s), ${broken.length} post(s)`
      + (kept.length ? ` — ${kept.length} post(s) left alone because they have likes or comments` : ''));
  }

  const blankOr = (field) => (REPLACE
    ? { $or: [{ [field]: { $in: [null, ''] } }, { [field]: { $exists: false } }, { [field]: REPLACE }] }
    : { $or: [{ [field]: { $in: [null, ''] } }, { [field]: { $exists: false } }] });

  const liveAccounts = new Set((await auth.collection('users')
    .find({ deletedAt: null, role: { $ne: 'admin' } }, { projection: { _id: 1 } }).toArray()).map((a) => String(a._id)));
  const hasGoodPhoto = new Set((await users.collection('profiles')
    .find({ avatarKey: { $nin: [null, ''] }, ...(REPLACE ? { avatarKey: { $nin: [null, ''], $not: REPLACE } } : {}) }, { projection: { userId: 1 } })
    .toArray()).map((p) => p.userId));
  const noAvatar = [...liveAccounts].filter((id) => !hasGoodPhoto.has(id) || brokenAvatars.has(id));

  const textOnly = await feed.collection('posts').find({
    status: 'active',
    authorId: { $in: [...liveAccounts] },
    'counts.likes': { $in: [0, null] },
    'counts.comments': { $in: [0, null] },
    $or: [{ media: { $size: 0 } }, ...(REPLACE ? [{ 'media.key': REPLACE }] : [])],
  }).toArray();
  const seenPost = new Set(textOnly.map((p) => String(p._id)));
  const textPosts = [...textOnly, ...brokenPosts.filter((p) => liveAccounts.has(p.authorId) && !seenPost.has(String(p._id)))];

  const coverQuery = brokenCovers.size
    ? { $or: [blankOr('coverKey'), { _id: { $in: [...brokenCovers].map((id) => new mongoose.Types.ObjectId(id)) } }] }
    : blankOr('coverKey');
  const noCover = (await hot.collection('hotspots')
    .find(coverQuery, { projection: { _id: 1, hostUserId: 1, name: 1, 'activity.label': 1, 'category.label': 1 } })
    .toArray()).filter((h) => liveAccounts.has(h.hostUserId));

  await Promise.all([auth, users, feed, hot].map((c) => c.close()));

  console.log(`\n  To do: ${noAvatar.length} profile photo(s), ${textPosts.length} post(s), ${noCover.length} hotspot cover(s)`
    + (REPLACE ? `  (incl. keys matching ${REPLACE})` : ''));
  if (DRY) return;

  await pool('profile photos', noAvatar, async (userId, i) => {
    const token = await tokenFor(userId);
    const r = await send('POST', '/users/me/avatar', { token, form: multipart('file', [person(i)]) });
    if (!r.ok) throw new Error(`avatar ${userId}: ${r.status} ${r.message ?? ''}`);
  });

  await pool('hotspot covers', noCover, async (h, i) => {
    const token = await tokenFor(h.hostUserId);
    const { file } = photoFor(`${h.name} ${h.activity?.label ?? ''} ${h.category?.label ?? ''}`, i);
    const r = await send('POST', `/hotspots/${h._id}/cover`, { token, form: multipart('file', [file]) });
    if (!r.ok) throw new Error(`cover ${h._id}: ${r.status} ${r.message ?? ''}`);
  });

  await pool('posts replaced', textPosts, async (p, i) => {
    const token = await tokenFor(p.authorId);
    const { topic, file } = photoFor(p.body, i);
    const clip = i % 4 === 3 ? media.video(topic) ?? media.video(ROTATION[i % 3]) : null;
    const extra = { visibility: p.visibility ?? 'public' };
    if (p.body) extra.body = p.body;
    const made = await send('POST', '/posts', { token, form: multipart('media', [clip ?? file], extra) });
    if (!made.ok) throw new Error(`post ${p._id}: create ${made.status} ${made.message ?? ''} (old post kept)`);
    const del = await send('DELETE', `/posts/${p._id}`, { token });
    if (!del.ok) throw new Error(`post ${p._id}: new one made, old delete ${del.status} ${del.message ?? ''}`);
  }, 2);

  console.log('');
};

run().catch((e) => { console.error('\n  ✗ ' + e.message); process.exit(1); });
