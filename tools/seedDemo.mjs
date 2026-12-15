#!/usr/bin/env node
/**
 * Builds a world worth testing against, through the real API.
 *
 *   npm run seed:demo
 *
 * The problem this solves: most screens only mean anything in a state that takes
 * several calls and two people to reach. Screen 75 needs somebody approved and
 * mid-payment with a live countdown. 75a needs that hold to have lapsed. The
 * cancelled card needs a hotspot that was called off *after* money moved.
 * Building each of those by hand, every time, is the bulk of the work in testing
 * this API — and it is why the shared database filled up with half-finished
 * attempts.
 *
 * **Driven through HTTP, not the database.** Every fixture is created the way a
 * client would create it, so what comes out is guaranteed to satisfy the same
 * validation, capacity and payment rules real data does. Writing fixtures
 * straight into Mongo is faster and produces rows the API would never have
 * accepted — which is worse than no fixtures, because they pass until the day
 * somebody trusts them.
 *
 * **Idempotent by record.** Every run writes the ids it made to fixtures.json, and
 * the next run removes exactly those before rebuilding (plus anything still named
 * `DEMO …` from older runs). Names read like real hotspots, for demos. So it is safe to run
 * repeatedly, and safe to run against a database that already has other data —
 * it only ever touches its own.
 *
 * Writes `tools/fixtures.json` and prints the same table. Ids differ per
 * database, so that file is the cheat-sheet: it is what Swagger's `{id}` boxes
 * and SETUP.md point at.
 *
 * Requires the stack to be running (`npm run dev`) and, for the accounts to be
 * usable by hand, `OTP_DEBUG_EXPOSE=true` in auth-service.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as media from './demoMedia.mjs';
import { avatarPng, photoPng } from './makeImage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GW = process.env.DEMO_BASE_URL || 'http://127.0.0.1:3000/api/v1';
const PASSWORD = 'DemoPass123!';

const log = (...a) => console.log(...a);
const fail = (msg) => { console.error('\n  ✗ ' + msg); process.exit(1); };

const call = async (method, url, { token, body, raw } = {}) => {
  const res = await fetch(GW + url, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  if (raw) return { status: res.status, json };
  if (!res.ok) {
    fail(`${method} ${url} → ${res.status}\n    ${json?.message ?? '(no message)'}`);
  }
  return json?.data ?? json;
};

/**
 * Uploads a generated image through the real multipart endpoint.
 *
 * The pictures come from `makeImage.mjs`, not from a folder of stock photos: no
 * dependency, no licence to explain, nothing large travelling in every zip, and
 * no seed run that needs the internet. Each is a real PNG in its own colour,
 * which is the property that matters — three avatars in a stack have to look like
 * three people, not one grey circle repeated.
 *
 * `type` on the Blob is not optional. Without it Node sends
 * `application/octet-stream` and the filter rejects it, correctly: it reads the
 * declared MIME type rather than the file extension, which is the right way
 * round.
 */
const { MIME } = media;

/**
 * Topic-matched HD photos and clips from tools/demo-media/pexels/ (fetched by
 * `npm run media:fetch`): a cricket hotspot gets a cricket cover, "Post-match
 * chai" gets chai. When that folder is missing the generated gradients are used
 * instead, so the seed still runs anywhere.
 */
if (!media.hasPexels()) {
  log('  ! tools/demo-media/pexels/ missing — run `npm run media:fetch` for real photos. Using plain gradients.');
}
const AVATAR_NAMES = ['riya', 'rahul', 'kavya'];
const avatarFile = (n) => media.avatar(AVATAR_NAMES[n]) ?? [avatarPng(n), 'avatar.png'];

/**
 * Next unused photo of a topic. One counter per topic across covers and posts,
 * so five cricket hotspots show five different cricket photos rather than the
 * same one five times.
 */
const nextOfTopic = {};
const photoFile = (topic) => {
  const n = nextOfTopic[topic] ?? 0;
  nextOfTopic[topic] = n + 1;
  return media.photo(topic, n) ?? [photoPng(n), 'photo.png'];
};
const coverFor = (text, fallback = 'cricket') => photoFile(media.topicFor(text, fallback));

/**
 * Hotspots the previous run made, read from its fixtures.json. That is how a
 * re-run finds what to clear now that the names read like real hotspots rather
 * than carrying a "DEMO " prefix. The prefix is still honoured, for anything
 * left by runs from before this change.
 */
const PREVIOUS_HOTSPOTS = (() => {
  try {
    const f = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'fixtures.json'), 'utf8'));
    return new Set(Object.values(f.hotspots ?? {}).map((h) => h.id).filter(Boolean));
  } catch {
    return new Set();
  }
})();
const isFromEarlierRun = (id, name) => PREVIOUS_HOTSPOTS.has(id) || Boolean(name?.startsWith('DEMO '));

const upload = async (token, url, field, bytes, filename, extra = {}) => {
  const form = new FormData();
  // One file or several (a carousel post): `bytes` may be an array of [bytes, filename].
  const files = Array.isArray(bytes) ? bytes : [[bytes, filename]];
  for (const [b, name] of files) {
    const type = MIME[path.extname(name).toLowerCase()] ?? 'image/png';
    form.append(field, new Blob([b], { type }), name);
  }
  for (const [k, v] of Object.entries(extra)) form.append(k, String(v));

  const res = await fetch(GW + url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    // Reported, never swallowed. An earlier version of this script hid an upload
    // failure behind a `.catch` and produced fixtures with no images at all —
    // the exact thing it exists to prevent.
    log(`       ! ${url} → ${res.status}: ${body?.message ?? 'no message'}`);
    return null;
  }
  return body?.data ?? true;
};

/**
 * Registers, verifies and signs in — the whole real signup, not a shortcut.
 *
 * Falls back to signing in when the address already exists, which is what makes
 * a re-run cheap: the accounts survive, only the content is rebuilt.
 */
const account = async (email, displayName) => {
  const reg = await call('POST', '/auth/register', { body: { email, password: PASSWORD }, raw: true });

  if (reg.status === 202) {
    // `devCode` is what OTP_DEBUG_EXPOSE puts on the response. The other two are
    // read defensively so a rename upstream fails loudly here rather than
    // silently skipping verification.
    const d = reg.json?.data ?? {};
    const code = d.devCode ?? d.otp ?? d.code;
    if (!code) {
      fail(
        `Registered ${email} but the OTP was not in the response.\n` +
        `    Set OTP_DEBUG_EXPOSE=true in services/auth-service/.env and restart — without it\n` +
        `    this script cannot complete a signup, and neither can you by hand.`
      );
    }
    await call('POST', '/auth/otp/verify', { body: { email, purpose: 'register', code } });
  }

  const signedIn = await call('POST', '/auth/login', {
    body: { email, password: PASSWORD },
    raw: true,
  });

  if (signedIn.status < 300) {
    const d = signedIn.json?.data ?? {};
    const token = d.accessToken ?? d.tokens?.accessToken;
    const userId = d.user?.id ?? d.user?._id ?? d.userId;
    if (!token || !userId) fail(`Signed in as ${email} but found no token in the response`);
    return { email, displayName, userId, token };
  }

  /**
   * Rate limited, which happens after several runs in quick succession.
   *
   * Not a failure of anything: repeated sign-ins from one address are exactly
   * what the limiter is for, and it catching this script is a small proof that it
   * works. Said plainly so nobody goes looking for a bug — the accounts exist and
   * the next run will be fine.
   *
   * Deliberately *not* worked around by minting a token directly. The sign-in has
   * to succeed for the password printed in the summary to be trustworthy, and a
   * fixture script that quietly stops verifying its own credentials is a fixture
   * script that hands somebody a password which does not work.
   */
  if (signedIn.status === 429) {
    fail(
      `Sign-in for ${email} was rate limited (429).\n` +
      `    Nothing is broken — the limiter is doing its job after several runs in a row.\n` +
      `    Wait about a minute and run it again.`
    );
  }

  fail(`POST /auth/login → ${signedIn.status}\n    ${signedIn.json?.message ?? '(no message)'}`);
  return null;
};

/**
 * Fills a profile in properly, because a half-filled one makes every screen look
 * broken in a way that has nothing to do with the API.
 *
 * The first version of this script set only a name and a bio — and set the name
 * under the wrong key, `displayName` instead of `fullName`, with the error
 * swallowed by a `.catch`. The result was fixtures whose participants came back
 * `{ displayName: null, username: null, avatarUrl: null }`: three blank rows in
 * the attendee list and three grey circles in the avatar stack, on data whose
 * entire purpose was to look real.
 *
 * Nothing is caught here now. If a profile cannot be filled the run stops and
 * says which call failed, because fixtures that quietly come out empty are worse
 * than no fixtures at all.
 */
const fillProfile = async (person, index, { username, jobTitle, company, skills, city, interests, bio, isPublic = true, role }) => {
  await call('PATCH', '/users/me/profile', {
    token: person.token,
    body: {
      // `fullName`, not `displayName` — that is the field the schema accepts, and
      // the one everything else reads a display name out of.
      fullName: person.displayName,
      username,
      bio,
      location: { city, country: 'IN', lat: 19.076, lng: 72.8777, source: 'manual' },
    },
  });

  await call('PUT', '/users/me/professional', {
    token: person.token,
    body: { jobTitle, company, skills, experienceBand: '3-5' },
  });

  if (interests.length) {
    await call('PUT', '/users/me/interests', { token: person.token, body: { interests } });
  }

  /**
   * Visibility, and why one account stays private.
   *
   * New accounts are private, and the API is right to refuse a public post from a
   * private profile — the first run of this hit exactly that and created no posts
   * at all. Two of the three are therefore made public, or the feed, Explore and
   * People You Might Know are empty for anyone not already connected.
   *
   * **One is deliberately left private.** Connecting with a public profile links
   * immediately; only a private one produces a *request*. With all three public
   * there is no pending request anywhere, and the requests half of screen 64 has
   * nothing to render. The private account also posts to connections only, which
   * is the visibility path that would otherwise never be exercised.
   *
   * Worth knowing while testing: **no screen can change this setting.** Edit
   * Profile has three privacy toggles and `visibility` is not among them, so a
   * real user cannot do what this line does. See `docs/data-flow-review.html`.
   */
  await call('PATCH', '/users/me/privacy', {
    token: person.token,
    body: { visibility: isPublic ? 'public' : 'private', discoverableNearby: true, showLocation: true },
  });

  const gotAvatar = Boolean(
    await upload(person.token, '/users/me/avatar', 'file', ...avatarFile(index))
  );
  return { ...person, username, gotAvatar, isPublic, role };
};

/**
 * Posts, stories and a visiting card for one person.
 *
 * Split out because the feed screens need content from *several* accounts to look
 * like a feed at all — one person posting three times is a profile grid, not a
 * home screen.
 */
/**
 * `posts`: `{ body, topic, photos }` — `photos` > 1 makes a carousel.
 * `video`: `{ topic, body }` — one clip post from videos/.
 * `story`: `{ topic, caption }` — a photo story and a clip story from stories/.
 */
const publish = async (person, index, { posts, video, story, card, visibility = 'public' }) => {
  const made = [];

  for (const p of posts) {
    const files = Array.from({ length: p.photos ?? 1 }, () => photoFile(p.topic));
    // eslint-disable-next-line no-await-in-loop
    const post = await upload(person.token, '/posts', 'media', files, null, { body: p.body, visibility });
    if (post?.id) made.push(post.id);
  }

  const clip = video && media.video(video.topic);
  if (clip) {
    const post = await upload(person.token, '/posts', 'media', ...clip, { body: video.body, visibility });
    if (post?.id) made.push(post.id);
  }

  // Stories expire — 24 hours by default — so these are only useful while fresh.
  // That is the point of them, and the reason the seed is worth re-running.
  // A photo story and a video story, so the viewer has something to advance through.
  const stories = [];
  const still = media.story(story.topic, 'photo') ?? [photoPng(index + 4, { tall: true }), 'story.png'];
  stories.push(await upload(person.token, '/stories', 'file', ...still, { caption: story.caption }));
  const storyClip = media.story(story.topic, 'video');
  if (storyClip) {
    stories.push(await upload(person.token, '/stories', 'file', ...storyClip, { caption: story.clipCaption ?? story.caption }));
  }

  const made_card = await call('POST', '/cards/me', { token: person.token, body: card });

  return {
    posts: made,
    stories: stories.map((st) => st?.id ?? st?._id).filter(Boolean),
    cardId: made_card?.id ?? null,
  };
};

/**
 * Removes the previous run's posts, stories and cards.
 *
 * These accumulate otherwise, and quickly: after four runs the demo host had
 * seventeen posts and three identical visiting cards, which is neither realistic
 * nor idempotent. Hotspots were already cleared; this is everything else.
 *
 * Safe to delete wholesale because these three accounts exist only to be demo
 * fixtures — unlike the hotspot clear, which only removes recorded ids because
 * it runs against a database that may hold somebody's real work.
 */
const clearContent = async (people) => {
  /**
   * Read from the *previous* fixtures file rather than by querying.
   *
   * There is no way to ask for one author's posts — `/posts?userId=` and
   * `?authorId=` are both ignored and return the ordinary feed — so filtering the
   * feed client-side would miss anything past the first page or hidden by
   * visibility. The last run wrote down exactly what it made, so deleting that
   * list is precise and cannot touch anybody else's content.
   *
   * A missing or malformed file just means nothing to clean, which is the right
   * behaviour on a first run.
   */
  const file = path.join(ROOT, 'tools', 'fixtures.json');
  // No file only means no recorded posts; cards below are still cleared, or
  // failed first runs pile cards up until the 5-card limit blocks the seed.
  let previous = {};
  try {
    if (fs.existsSync(file)) previous = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    previous = {};
  }

  const byRole = Object.fromEntries(people.map((p) => [p.role, p]));
  let removed = 0;

  for (const [role, ids] of Object.entries(previous.content?.posts ?? {})) {
    const person = byRole[role];
    if (!person) continue;
    for (const id of ids ?? []) {
      // eslint-disable-next-line no-await-in-loop
      const r = await call('DELETE', `/posts/${id}`, { token: person.token, raw: true });
      if (r.status < 300) removed += 1;
    }
  }

  /**
   * Cards are cleared wholesale rather than from the recorded list.
   *
   * `/cards/me` returns everything the account owns, and these three accounts
   * exist only to be fixtures — so anything there came from an earlier run,
   * including runs from before this script recorded what it made. Posts cannot be
   * cleaned the same way only because there is no endpoint that lists one
   * author's posts.
   */
  // Stories too, or every run stacks another set on top of the unexpired ones.
  for (const person of people) {
    // eslint-disable-next-line no-await-in-loop
    const s = await call('GET', '/stories/me', { token: person.token, raw: true });
    const stories = s.json?.data?.stories ?? s.json?.data ?? [];
    for (const story of Array.isArray(stories) ? stories : []) {
      // eslint-disable-next-line no-await-in-loop
      const r = await call('DELETE', `/stories/${story.id ?? story._id}`, { token: person.token, raw: true });
      if (r.status < 300) removed += 1;
    }
  }

  for (const person of people) {
    // eslint-disable-next-line no-await-in-loop
    const cards = await call('GET', '/cards/me', { token: person.token, raw: true });
    for (const card of cards.json?.data ?? []) {
      // eslint-disable-next-line no-await-in-loop
      const r = await call('DELETE', `/cards/${card.id}`, { token: person.token, raw: true });
      if (r.status < 300) removed += 1;
    }
  }

  /**
   * Posts, second pass: whatever is visible in the feed and authored by one of
   * these three.
   *
   * A best-effort sweep for debris left by runs that predate the recorded list.
   * It cannot be exhaustive — the feed is paginated and filtered by visibility,
   * and `/posts?authorId=` is ignored by the API — but it clears what a tester
   * would actually see.
   */
  const mine = new Set(people.map((x) => x.userId));
  const feed = await call('GET', '/posts?limit=50', { token: people[0].token, raw: true });
  for (const post of feed.json?.data?.posts ?? []) {
    if (!mine.has(post.authorId)) continue;
    const owner = people.find((x) => x.userId === post.authorId);
    // eslint-disable-next-line no-await-in-loop
    const r = await call('DELETE', `/posts/${post.id}`, { token: owner.token, raw: true });
    if (r.status < 300) removed += 1;
  }

  return removed;
};

/**
 * Removes hotspot chat groups left behind by deleted hotspots.
 *
 * Deleting a hotspot does not delete its chat, and chat-service has no endpoint
 * that can (DELETE /groups/:id refuses hotspot chats). So this one step goes to
 * the chat database directly — the only place this script does. It is narrow on
 * purpose: only groups whose host is one of the demo accounts, and only those
 * whose hotspot the API now answers 404 for. Skipped with a note when Mongo
 * cannot be reached, since the rest of the seed does not depend on it.
 */
const clearOrphanChats = async (people) => {
  const sv = path.join(ROOT, 'services');
  let mongoose;
  let conn;
  try {
    mongoose = createRequire(path.join(sv, 'chat-service', 'package.json'))('mongoose');
    const uri = fs.readFileSync(path.join(sv, 'chat-service', '.env'), 'utf8')
      .match(/^MONGO_URI=(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
    conn = await mongoose.createConnection(uri).asPromise();
  } catch (e) {
    log(`       ! chat cleanup skipped: ${e.message}`);
    return 0;
  }

  try {
    const hosts = people.map((p) => p.userId);
    const groups = await conn.collection('conversations')
      .find({ hotspotId: { $type: 'string' }, 'hotspot.hostUserId': { $in: hosts } }, { projection: { hotspotId: 1, 'hotspot.name': 1 } })
      .toArray();

    /**
     * Runs after clearPrevious and before this run creates anything, so every
     * group of an earlier run's hotspot (recorded id, or old `DEMO ` name) is stale. Most of those hotspots are
     * archived rather than deleted (they have requests or payments, which the API
     * keeps), so "hotspot is gone" alone would miss them. Groups of non-DEMO
     * hotspots are removed only when the hotspot itself is gone.
     */
    const ids = [];
    for (const g of groups) {
      if (isFromEarlierRun(g.hotspotId, g.hotspot?.name)) { ids.push(g._id); continue; }
      // eslint-disable-next-line no-await-in-loop
      const r = await call('GET', `/hotspots/${g.hotspotId}`, { token: people[0].token, raw: true });
      if (r.status === 404) ids.push(g._id);
    }
    if (!ids.length) return 0;

    const msgIds = (await conn.collection('messages')
      .find({ conversationId: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map((m) => m._id);
    await conn.collection('attachments').deleteMany({ messageId: { $in: msgIds } });
    for (const c of ['members', 'messages', 'topics', 'scheduleds', 'groupinvites', 'groupjoinrequests', 'calls', 'callreminders', 'reports']) {
      // eslint-disable-next-line no-await-in-loop
      await conn.collection(c).deleteMany({ conversationId: { $in: ids } });
    }
    const r = await conn.collection('conversations').deleteMany({ _id: { $in: ids } });
    return r.deletedCount;
  } finally {
    await conn.close();
  }
};

/** Removes the previous DEMO set so a re-run rebuilds rather than accumulates. */
const clearPrevious = async (people) => {
  let total = 0;
  for (const person of people) {
    // eslint-disable-next-line no-await-in-loop
    total += await clearHotspotsFor(person.token);
  }
  return total;
};

/** The per-account half of the above. */
const clearHotspotsFor = async (token) => {
  // 50 is the endpoint's ceiling. Fine here — this only ever has to find the
  // handful this script created on its last run.
  const mine = await call('GET', '/hotspots/me/hosting?limit=50', { token });
  const demos = (mine ?? []).filter((h) => isFromEarlierRun(h.id, h.name));
  for (const h of demos) {
    // Cancel first: /permanent refuses anything still live or upcoming, which is
    // most of what this script creates.
    // eslint-disable-next-line no-await-in-loop
    await call('POST', `/hotspots/${h.id}/cancel`, { token, body: { notify: false }, raw: true });
    // eslint-disable-next-line no-await-in-loop
    await call('DELETE', `/hotspots/${h.id}/permanent`, { token, raw: true });
  }
  return demos.length;
};

/**
 * The create form's three controls — Date, Start time, End time — for a hotspot
 * `d` days out running `hours` long.
 *
 * Emitted in UTC and sent with `timezone: 'UTC'` so a seeded hotspot lands the
 * same distance from now on every machine. Without that the server would read
 * the wall clock in its own default zone and the demo data would drift by the
 * offset between them.
 */
const inDays = (d, hours = 2) => {
  const start = new Date(Date.now() + d * 864e5);
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (date) => `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;

  return {
    date: start.toISOString().slice(0, 10),
    startTime: clock(start),
    endTime: clock(new Date(start.getTime() + hours * 36e5)),
    timezone: 'UTC',
  };
};

/**
 * Heading (the line under the title) and tags for each demo hotspot, by name.
 * Without them the detail screen hides both rows and looks unfinished.
 */
const DETAILS = {
  'Sunday Morning Cricket': { heading: 'Friendly tennis-ball game, all levels', tags: ['cricket', 'beginner-friendly', 'weekend', 'free'] },
  'Friday Night Box Cricket': { heading: 'Floodlit 7-a-side under the lights', tags: ['cricket', 'box-cricket', 'night', 'turf'] },
  'Saturday T20 Friendly': { heading: 'Full 20 overs, mixed teams', tags: ['cricket', 'twenty-over', 'weekend'] },
  'Weekend Cricket League — Open Trials': { heading: 'Trials for the weekend league squad', tags: ['cricket', 'league', 'trials', 'competitive'] },
  'Shivaji Park Morning Nets': { heading: 'Nets session before work', tags: ['cricket', 'nets', 'morning', 'practice'] },
};

const makeHotspot = async (token, catalog, over) => {
  // "What to bring": up to four of the activity's own requirements, the
  // required ones first, so the detail screen's requirement tiles are not empty.
  const reqs = await call('GET', `/catalog/requirements?activityId=${catalog.activityId}`, { token });
  const requirementIds = [...(Array.isArray(reqs) ? reqs : [])]
    .sort((a, b) => Number(Boolean(a.isOptional)) - Number(Boolean(b.isOptional)))
    .slice(0, 4)
    .map((r) => r.id);

  const body = {
    ...(requirementIds.length ? { requirementIds } : {}),
    ...(DETAILS[over.name] ?? {}),
    name: over.name,
    description: over.description,
    categoryId: catalog.categoryId,
    activityId: catalog.activityId,
    ...(over.schedule ?? inDays(7)),
    maxSpots: over.maxSpots ?? 12,
    location: {
      name: over.locationName ?? 'Aryan stadium',
      city: 'Mumbai',
      lat: 19.076,
      lng: 72.8777,
      locationType: 'public_place',
    },
    ...(over.pricing ? { pricing: over.pricing } : { pricing: { mode: 'free' } }),
  };
  const made = await call('POST', '/hotspots', { token, body });
  // Cover photo, so hotspot cards are not blank. Before any cancel, since a
  // cancelled hotspot can no longer be edited.
  await upload(token, `/hotspots/${made.id}/cover`, 'file', ...coverFor(over.name));
  return made;
};

const run = async () => {
  log('\n  Building demo fixtures through ' + GW + '\n');

  const health = await call('GET', '/health', { raw: true });
  if (health.status !== 200) {
    fail('The stack is not answering. Start it with `npm run dev` and try again.');
  }

  log('  1/6  accounts');
  let host = await account('demo.host@chum.test', 'Riya Sharma');
  let guest = await account('demo.guest@chum.test', 'Rahul Mehta');
  let other = await account('demo.other@chum.test', 'Kavya Nair');

  const cats = await call('GET', '/catalog/interest-categories', { token: host.token });
  const sports = (cats.categories ?? cats).find((c) => c.slug === 'sports');
  if (!sports) fail('No "sports" category. Run `npm run seed` in user-service first.');
  const music = (cats.categories ?? cats).find((c) => c.slug === 'music');

  const interestIds = [sports.id, music?.id].filter(Boolean);

  host = await fillProfile(host, 0, {
    role: 'host', username: 'riya_demo', jobTitle: 'Product Designer', company: 'Techverse',
    skills: ['UI Design', 'Figma'], city: 'Mumbai', interests: interestIds,
    bio: 'Product designer at Techverse. Weekend cricketer, always up for a Sunday match.',
  });
  guest = await fillProfile(guest, 1, {
    role: 'guest', username: 'rahul_demo', jobTitle: 'Backend Engineer', company: 'Northwind',
    skills: ['Node.js', 'MongoDB'], city: 'Mumbai', interests: [sports.id],
    bio: 'Backend engineer by day, opening batsman by weekend. Shivaji Park regular.',
  });
  // Left private on purpose — see fillProfile. This is the account that holds a
  // pending connection request, and the one whose posts are connections-only.
  other = await fillProfile(other, 2, {
    role: 'other', isPublic: false,
    username: 'kavya_demo', jobTitle: 'UX Researcher', company: 'Lumen',
    skills: ['User Research'], city: 'Mumbai', interests: interestIds,
    bio: 'UX researcher. Looking for a football crew in Bandra. Sunsets at Bandstand.',
  });

  const withPhoto = [host, guest, other].filter((p) => p.gotAvatar).length;
  log(`       ${host.displayName} · ${guest.displayName} · ${other.displayName}`);
  log(`       ${withPhoto}/3 with a photo`);

  /**
   * Connections — one accepted pair, and one request left waiting.
   *
   * Both states are needed. An accepted connection is what the Connections tab
   * renders and what "mutual connections" counts; a pending one is what the
   * requests screen is for, and there is no way to see it without leaving one
   * unanswered.
   *
   * Every account defaults to private, so connecting always produces a request
   * rather than an immediate link — which is exactly the flow to exercise.
   */
  log('  2/8  connections — one linked, one request left waiting');

  /**
   * Disconnected first, because a re-run would otherwise find them already
   * connected and the connect call would be a no-op — leaving the requests screen
   * permanently empty after the first run, which is exactly what happened.
   */
  await call('DELETE', `/users/${other.userId}/connect`, { token: host.token, raw: true });

  // Both public, so this links immediately rather than queueing a request.
  await call('POST', `/users/${host.userId}/connect`, { token: guest.token, raw: true });

  // Kavya is private, so this becomes a request sitting in her inbox — the only
  // way the requests half of screen 64 has anything to show.
  await call('POST', `/users/${other.userId}/connect`, { token: host.token, raw: true });

  log('  3/8  posts, stories and cards');
  const cleared = await clearContent([host, guest, other]);
  if (cleared) log(`       cleared ${cleared} post(s) and card(s) from a previous run`);
  const content = {};
  content.host = await publish(host, 0, {
    posts: [
      { body: 'Sunday cricket at Aryan stadium. Bring water.', topic: 'cricket', photos: 2 },
      { body: 'Great game today. Same time next week?', topic: 'sports' },
    ],
    video: { topic: 'cricket', body: 'Last over from Sunday. What a finish 🏏' },
    story: { topic: 'cricket', caption: 'Warm-up', clipCaption: 'Nets before the match 🏏' },
    card: {
      title: 'Riya · Work', kind: 'professional', headline: 'Product Designer at Techverse',
      fields: [
        { kind: 'email', label: 'Email', value: 'riya@techverse.test' },
        { kind: 'linkedin', label: 'LinkedIn', value: 'linkedin.com/in/riya-demo' },
      ],
    },
  });
  content.guest = await publish(guest, 1, {
    posts: [{ body: 'First match with this group. Good crowd.', topic: 'cricket', photos: 2 }],
    video: { topic: 'running', body: 'Morning run before the match 🏃' },
    story: { topic: 'street', caption: 'On my way', clipCaption: 'Mumbai mornings' },
    card: {
      title: 'Rahul · Work', kind: 'professional', headline: 'Backend Engineer',
      fields: [{ kind: 'email', label: 'Email', value: 'rahul@northwind.test' }],
    },
  });
  content.other = await publish(other, 2, {
    posts: [{ body: 'Looking for a weekend football group in Bandra.', topic: 'football', photos: 2 }],
    video: { topic: 'football', body: 'Sunday kickabout ⚽' },
    visibility: 'connections',
    story: { topic: 'sunset', caption: 'Bandra sunset', clipCaption: 'Golden hour 🌅' },
    card: {
      title: 'Kavya · Personal', kind: 'general', headline: 'UX Researcher',
      general: { activity: 'Football' },
      fields: [{ kind: 'instagram', label: 'Instagram', value: '@kavya.demo' }],
    },
  });
  /**
   * Viewers on the host's stories — a view, a like and a reply each.
   *
   * Without this the author's side of the story viewer (viewer list, heart
   * marks, "replied to your story" in chat) has nothing to show. Stories are
   * connections-only, so only Rahul can see them: Kavya's request to the host
   * stays pending on purpose (screen 64). Failures are logged, not fatal — a
   * missing reply should not throw away every hotspot fixture after it.
   */
  const storyReplies = ['Looking sharp 🔥', 'Save me a spot in the nets!'];
  let engaged = 0;
  if (content.host.stories.length) {
    const dm = await call('POST', '/conversations/direct', {
      token: guest.token, body: { userId: host.userId }, raw: true,
    });
    const convId = dm.json?.data?.id ?? dm.json?.data?._id ?? dm.json?.data?.conversationId;
    if (!convId) log(`       ! POST /conversations/direct → ${dm.status}: ${dm.json?.message ?? 'no id'}`);
    for (const [i, storyId] of content.host.stories.entries()) {
      const steps = [
        ['POST', `/stories/${storyId}/view`, undefined],
        ['POST', `/stories/${storyId}/like`, { like: true }],
        ...(convId ? [['POST', `/conversations/${convId}/messages`, {
          text: storyReplies[i % storyReplies.length], story: { storyId },
        }]] : []),
      ];
      let ok = true;
      for (const [method, url, body] of steps) {
        // eslint-disable-next-line no-await-in-loop
        const r = await call(method, url, { token: guest.token, body, raw: true });
        if (r.status >= 300) { ok = false; log(`       ! ${method} ${url} → ${r.status}: ${r.json?.message ?? ''}`); }
      }
      if (ok) engaged += 1;
    }
  }
  log(`       ${engaged}/${content.host.stories.length} host stories viewed, liked and replied to by ${guest.displayName}`);

  const acts = await call('GET', `/catalog/interests?categoryId=${sports.id}`, { token: host.token });
  const list = acts.interests ?? (acts.categories ?? []).flatMap((c) => c.interests ?? []) ?? acts;
  const cricket = list.find((a) => /cricket/i.test(a.label)) ?? list[0];
  const catalog = { categoryId: sports.id, activityId: cricket.id };

  const removed = await clearPrevious([host, guest, other]);
  if (removed) log(`       cleared ${removed} hotspot(s) from a previous run`);
  const chats = await clearOrphanChats([host, guest, other]);
  if (chats) log(`       cleared ${chats} hotspot chat group(s) from a previous run`);

  log('  4/8  a free hotspot, with someone already going');
  const free = await makeHotspot(host.token, catalog, {
    name: 'Sunday Morning Cricket',
    description: 'Friendly tennis-ball cricket, all levels welcome. Bats and stumps provided — just bring water and good vibes.',
    maxSpots: 14,
  });
  const freeReq = await call('POST', `/hotspots/${free.id}/requests`, {
    token: guest.token, body: { message: 'I keep wicket.' },
  });
  await call('POST', `/hotspots/requests/${freeReq.requestId}/approve`, { token: host.token });

  log('  5/8  a paid hotspot, one seat held with a live countdown  → screen 75');
  const paid = await makeHotspot(host.token, catalog, {
    name: 'Friday Night Box Cricket',
    description: 'Floodlit box cricket, 7-a-side. Turf booking split equally between players.',
    maxSpots: 14,
    pricing: { mode: 'paid', totalCost: 2800, currency: 'INR' },
  });
  const paidReq = await call('POST', `/hotspots/${paid.id}/requests`, {
    token: guest.token, body: { message: 'Count me in.' },
  });
  const held = await call('POST', `/hotspots/requests/${paidReq.requestId}/approve`, { token: host.token });

  log('  6/8  a declined request  → screen 75b');
  const declinedReq = await call('POST', `/hotspots/${paid.id}/requests`, {
    token: other.token, body: { message: 'Room for one more?' },
  });
  await call('POST', `/hotspots/requests/${declinedReq.requestId}/decline`, { token: host.token });

  log('  7/8  a hotspot with money in it, then cancelled  → Hotspot Cancelled');
  const cancelled = await makeHotspot(host.token, catalog, {
    name: 'Saturday T20 Friendly',
    description: 'A 20-over friendly against the Andheri XI. Ground fee shared by the squad.',
    maxSpots: 10,
    pricing: { mode: 'paid', totalCost: 2000, currency: 'INR' },
  });
  const cReq = await call('POST', `/hotspots/${cancelled.id}/requests`, {
    token: guest.token, body: { message: 'See you there.' },
  });
  await call('POST', `/hotspots/requests/${cReq.requestId}/approve`, { token: host.token });
  // Marked by hand rather than paid through a gateway: no provider keys are
  // configured in development, and this is the documented cash fallback.
  await call('PATCH', `/hotspots/${cancelled.id}/attendees/${guest.userId}/payment`, {
    token: host.token, body: { status: 'paid', reference: 'Cash at ground' },
  });
  const cancellation = await call('POST', `/hotspots/${cancelled.id}/cancel`, {
    token: host.token, body: { notify: false },
  });

  log('  8/8  pending requests waiting on the host  → screen 66');
  const busy = await makeHotspot(host.token, catalog, {
    name: 'Weekend Cricket League — Open Trials',
    description: 'Trials for our weekend league squad. Come for a net session and a short practice match.',
    maxSpots: 16,
  });
  await call('POST', `/hotspots/${busy.id}/requests`, { token: guest.token, body: { message: 'Please!' } });
  await call('POST', `/hotspots/${busy.id}/requests`, { token: other.token, body: { message: 'Me too.' } });

  /**
   * The host, joined to somebody else's hotspot.
   *
   * Without this the Joined Hotspots screens are empty for the very account a
   * tester is most likely to be signed in as — they host four things and have
   * joined nothing, which is not a state a real user is ever in.
   */
  const guestHosted = await makeHotspot(guest.token, catalog, {
    name: 'Shivaji Park Morning Nets',
    description: 'Early nets before work — batting, bowling and fielding drills. Coffee after.',
    maxSpots: 12,
    locationName: 'Shivaji Park',
  });
  const hostJoin = await call('POST', `/hotspots/${guestHosted.id}/requests`, {
    token: host.token, body: { message: 'Room for one more?' },
  });
  await call('POST', `/hotspots/requests/${hostJoin.requestId}/approve`, { token: guest.token });

  /**
   * Older hotspots on these accounts (left by other test runs) get a cover that
   * matches their name — every run, so they also lose any unrelated picture an
   * earlier backfill gave them. Only the three demo accounts' own hotspots are
   * touched; the ones this run just made already have theirs.
   */
  const fresh = new Set([free.id, paid.id, cancelled.id, busy.id, guestHosted.id]);
  let recovered = 0;
  if (media.hasPexels()) {
    for (const person of [host, guest, other]) {
      // eslint-disable-next-line no-await-in-loop
      const hosting = await call('GET', '/hotspots/me/hosting?limit=50', { token: person.token, raw: true });
      for (const h of hosting.json?.data ?? []) {
        if (fresh.has(h.id)) continue;
        const text = `${h.name} ${h.activity?.label ?? ''} ${h.category?.label ?? ''}`;
        // eslint-disable-next-line no-await-in-loop
        if (await upload(person.token, `/hotspots/${h.id}/cover`, 'file', ...coverFor(text, 'sports'))) recovered += 1;
      }
    }
  }
  if (recovered) log(`       matched covers on ${recovered} older hotspot(s)`);

  const fixtures = {
    generatedAt: new Date().toISOString(),
    baseUrl: GW,
    password: PASSWORD,
    accounts: {
      host: { email: host.email, userId: host.userId, name: host.displayName, username: host.username, visibility: 'public' },
      guest: { email: guest.email, userId: guest.userId, name: guest.displayName, username: guest.username },
      other: {
        email: other.email, userId: other.userId, name: other.displayName, username: other.username,
        visibility: 'private',
        note: 'private on purpose — holds the pending connection request, and posts to connections only',
      },
    },
    hotspots: {
      free: { id: free.id, name: free.name, note: 'guest is going' },
      paidHeld: {
        id: paid.id, name: paid.name,
        note: 'guest is reserved — live hold, ₹200 + 2% fee',
        holdExpiresAt: held.holdExpiresAt,
        requestId: paidReq.requestId,
      },
      declined: { id: paid.id, requestId: declinedReq.requestId, note: 'other was declined on the paid hotspot' },
      cancelled: {
        id: cancelled.id, name: cancelled.name,
        note: 'cancelled after payment — refunds issued',
        refundPerPerson: cancellation.refundPerPerson,
      },
      pendingRequests: { id: busy.id, name: busy.name, note: 'two requests waiting' },
      joinedByHost: {
        id: guestHosted.id, name: guestHosted.name,
        note: 'hosted by guest — the host account is going, so Joined Hotspots is not empty',
      },
    },
    content: {
      posts: {
        host: content.host.posts,
        guest: content.guest.posts,
        other: content.other.posts,
      },
      stories: {
        host: content.host.stories,
        note: 'guest viewed, liked and replied to each host story',
      },
      cards: {
        host: content.host.cardId,
        guest: content.guest.cardId,
        other: content.other.cardId,
      },
      note: 'Stories expire after 24h — re-run the seed if the story screens look empty.',
    },
  };

  fs.writeFileSync(path.join(ROOT, 'tools', 'fixtures.json'), JSON.stringify(fixtures, null, 2));

  log('\n  ─────────────────────────────────────────────────────────────');
  log('  Accounts — password for all three: ' + PASSWORD);
  for (const [role, a] of Object.entries(fixtures.accounts)) {
    log(`    ${role.padEnd(6)} ${a.email.padEnd(24)} ${a.userId}  ${a.name}`);
  }
  log('\n  Hotspots');
  for (const [key, h] of Object.entries(fixtures.hotspots)) {
    log(`    ${key.padEnd(16)} ${String(h.id).padEnd(26)} ${h.note}`);
  }
  log('\n  Written to tools/fixtures.json');
  log('  Token without a password:  POST /auth/dev/token  { "userId": "…" }');
  log('  ─────────────────────────────────────────────────────────────\n');
};

run().catch((e) => fail(e.message));
