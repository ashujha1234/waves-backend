#!/usr/bin/env node
/**
 * Puts a spread of upcoming hotspots around one point, so the map's "nearby"
 * search has something to show for a device sitting there.
 *
 *   node tools/seedNearby.mjs                      # San Francisco (Union Square)
 *   node tools/seedNearby.mjs --lat 19.076 --lng 72.8777 --city Mumbai
 *
 * Why: the iOS simulator and many emulators default to San Francisco
 * (37.785834, -122.406417). The demo seed puts everything in Mumbai, so a
 * developer signed in as Riya on such a device sees an empty map.
 *
 * Hosted mostly by Rahul and Kavya, so Riya sees them as joinable rather than as
 * her own; one is Riya's so "Hosting" has a nearby entry too. Each venue is a
 * fixed offset from the centre (all inside 6 km), so the same layout works for
 * any --lat/--lng.
 *
 * Driven through the API like seedDemo.mjs. Idempotent: ids are written to
 * tools/nearby-fixtures.json and the next run deletes exactly those first.
 * Needs the demo accounts (run `npm run seed:demo` once) and the stack running.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as media from './demoMedia.mjs';
import { photoPng } from './makeImage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GW = process.env.DEMO_BASE_URL || 'http://127.0.0.1:3000/api/v1';
const PASSWORD = 'DemoPass123!';
const FIXTURES = path.join(ROOT, 'tools', 'nearby-fixtures.json');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const LAT = Number(arg('lat', 37.785834));
const LNG = Number(arg('lng', -122.406417));
const CITY = arg('city', 'San Francisco');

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
  if (!res.ok) fail(`${method} ${url} → ${res.status}: ${json?.message ?? 'no message'}`);
  return json?.data ?? json;
};

const login = async (email) => {
  const d = await call('POST', '/auth/login', { body: { email, password: PASSWORD } });
  const token = d.accessToken ?? d.tokens?.accessToken;
  if (!token) fail(`No token for ${email} — run npm run seed:demo first`);
  return token;
};

const uploadCover = async (token, id, topic, n) => {
  const [bytes, name] = media.photo(topic, n) ?? [photoPng(n), 'photo.png'];
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: name.endsWith('.png') ? 'image/png' : 'image/jpeg' }), name);
  const res = await fetch(`${GW}/hotspots/${id}/cover`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) console.log(`       ! cover for ${id} → ${res.status}`);
};

/** Date / start / end for `d` days out at `hour`:00 UTC, `hours` long. */
const schedule = (d, hour, hours = 2) => {
  const start = new Date(Date.now() + d * 864e5);
  start.setUTCHours(hour, 0, 0, 0);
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
 * dLat/dLng are offsets from the centre in degrees (0.01° ≈ 1.1 km). Venue
 * names are generic so they read right whichever city the centre is in.
 */
/** Heading and tags per hotspot, by name — the detail screen hides empty ones. */
const DETAILS = {
  'Evening 5-a-side Football': { heading: 'Quick 5-a-side after work', tags: ['football', '5-a-side', 'evening', 'all-levels'] },
  'Badminton Doubles Meetup': { heading: 'Rotating doubles, rackets welcome', tags: ['badminton', 'doubles', 'indoor'] },
  'Weekend Tennis-ball Cricket': { heading: 'Weekend game, turf cost split', tags: ['cricket', 'weekend', 'paid', 'turf'] },
  'Open Mic Night': { heading: 'Bring a song, a poem or just listen', tags: ['music', 'open-mic', 'live', 'night'] },
  'Urban Sketching Walk': { heading: 'Draw the city, one corner at a time', tags: ['sketching', 'art', 'walk', 'outdoors'] },
  'Board Game Evening': { heading: 'Catan, Codenames and more', tags: ['board-games', 'indoor', 'social', 'evening'] },
  'Sunday Coffee & Chat': { heading: 'Slow coffee, good conversation', tags: ['coffee', 'social', 'sunday', 'meetup'] },
  'Sunset City Walk': { heading: 'Easy waterfront walk at golden hour', tags: ['walk', 'sunset', 'outdoors', 'easy'] },
  'Riya’s Morning Kickabout': { heading: 'Casual morning kickabout', tags: ['football', 'morning', 'casual'] },
};

const SPOTS = [
  { host: 'guest', category: 'sports', activity: /football|soccer/i, topic: 'football', name: 'Evening 5-a-side Football', venue: 'City Park Turf', dLat: -0.018, dLng: -0.020, day: 2, hour: 1, maxSpots: 10 },
  { host: 'other', category: 'sports', activity: /badminton/i, topic: 'badminton', name: 'Badminton Doubles Meetup', venue: 'Community Rec Center', dLat: 0.008, dLng: 0.012, day: 3, hour: 16, maxSpots: 8 },
  { host: 'guest', category: 'sports', activity: /cricket/i, topic: 'cricket', name: 'Weekend Tennis-ball Cricket', venue: 'Bayfront Field', dLat: 0.015, dLng: -0.035, day: 4, hour: 17, maxSpots: 14, paid: 1400 },
  { host: 'other', category: 'music', activity: /sing|karaoke|guitar|jam|open/i, topic: 'openmic', name: 'Open Mic Night', venue: 'Downtown Café Stage', dLat: 0.002, dLng: 0.004, day: 1, hour: 3, maxSpots: 20 },
  { host: 'guest', category: 'art-and-creative', activity: /sketch|draw|paint/i, topic: 'sketching', name: 'Urban Sketching Walk', venue: 'Main Square Steps', dLat: -0.001, dLng: 0.001, day: 5, hour: 18, maxSpots: 12 },
  { host: 'other', category: 'gaming', activity: /board|chess|carrom/i, topic: 'boardgames', name: 'Board Game Evening', venue: 'Corner Game Lounge', dLat: 0.012, dLng: -0.006, day: 2, hour: 2, maxSpots: 8 },
  { host: 'guest', category: 'food-and-drink', activity: /coffee|cafe|brunch|food/i, topic: 'chai', name: 'Sunday Coffee & Chat', venue: 'Ferry Market Café', dLat: 0.010, dLng: 0.013, day: 6, hour: 17, maxSpots: 10 },
  { host: 'other', category: 'outdoors', activity: /walk|hik|trek/i, topic: 'mumbai', name: 'Sunset City Walk', venue: 'Waterfront Promenade', dLat: 0.020, dLng: -0.025, day: 3, hour: 1, maxSpots: 15 },
  { host: 'host', category: 'sports', activity: /football|soccer/i, topic: 'football', name: 'Riya’s Morning Kickabout', venue: 'Hilltop Park Ground', dLat: -0.010, dLng: -0.028, day: 7, hour: 15, maxSpots: 12 },
];

const run = async () => {
  console.log(`\n  Nearby hotspots around ${LAT}, ${LNG} (${CITY}) through ${GW}\n`);
  if ((await call('GET', '/health', { raw: true })).status !== 200) fail(`Gateway not reachable at ${GW}`);

  const tokens = {
    host: await login('demo.host@chum.test'),
    guest: await login('demo.guest@chum.test'),
    other: await login('demo.other@chum.test'),
  };

  // Remove the previous run's hotspots.
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(FIXTURES, 'utf8')).hotspots ?? []; } catch { /* first run */ }
  for (const h of previous) {
    const token = tokens[h.host];
    if (!token) continue;
    await call('POST', `/hotspots/${h.id}/cancel`, { token, body: { notify: false }, raw: true });
    await call('DELETE', `/hotspots/${h.id}/permanent`, { token, raw: true });
  }
  if (previous.length) console.log(`  removed ${previous.length} hotspot(s) from the previous run`);

  const cats = await call('GET', '/catalog/interest-categories', { token: tokens.host });
  const categories = cats.categories ?? cats;
  const activitiesOf = {};

  const made = [];
  const used = {};
  for (const spot of SPOTS) {
    const category = categories.find((c) => c.slug === spot.category);
    if (!category) { console.log(`  ! no category ${spot.category} — skipped ${spot.name}`); continue; }
    if (!activitiesOf[category.id]) {
      const acts = await call('GET', `/catalog/interests?categoryId=${category.id}`, { token: tokens.host });
      activitiesOf[category.id] = acts.interests ?? (acts.categories ?? []).flatMap((c) => c.interests ?? []) ?? acts;
    }
    const list = activitiesOf[category.id];
    const activity = list.find((a) => spot.activity.test(a.label)) ?? list[0];

    // "What to bring": up to four of the activity's own requirements, the
    // required ones first. Activities with no designed icons (illustration,
    // dance, theatre, yoga, gym, language) have none, by design.
    const reqs = await call('GET', `/catalog/requirements?activityId=${activity.id}`, { token: tokens.host });
    const requirementIds = [...(Array.isArray(reqs) ? reqs : [])]
      .sort((a, b) => Number(Boolean(a.isOptional)) - Number(Boolean(b.isOptional)))
      .slice(0, 4)
      .map((r) => r.id);

    const token = tokens[spot.host];
    const body = {
      ...(requirementIds.length ? { requirementIds } : {}),
      ...(DETAILS[spot.name] ?? {}),
      name: spot.name,
      description: `${spot.name} at ${spot.venue}. All levels welcome — come say hi.`,
      categoryId: category.id,
      activityId: activity.id,
      ...schedule(spot.day, spot.hour),
      maxSpots: spot.maxSpots,
      location: {
        name: spot.venue,
        city: CITY,
        lat: Number((LAT + spot.dLat).toFixed(6)),
        lng: Number((LNG + spot.dLng).toFixed(6)),
        locationType: spot.paid ? 'paid_venue' : 'public_place',
      },
      pricing: spot.paid ? { mode: 'paid', totalCost: spot.paid, currency: 'INR' } : { mode: 'free' },
    };
    let res = await call('POST', '/hotspots', { token, body, raw: true });
    if (res.status >= 300 && spot.paid) {
      // Paid needs a payout account on some setups — fall back to free.
      console.log(`  ! paid ${spot.name} → ${res.status}: ${res.json?.message}; creating it free`);
      res = await call('POST', '/hotspots', { token, body: { ...body, pricing: { mode: 'free' }, location: { ...body.location, locationType: 'public_place' } }, raw: true });
    }
    if (res.status >= 300) { console.log(`  ! ${spot.name} → ${res.status}: ${res.json?.message}`); continue; }
    const id = res.json.data.id;
    used[spot.topic] = (used[spot.topic] ?? 0) + 1;
    await uploadCover(token, id, spot.topic, used[spot.topic] - 1);
    made.push({ id, host: spot.host, name: spot.name, category: spot.category, activity: activity.label, requirements: requirementIds.length, venue: spot.venue, lat: body.location.lat, lng: body.location.lng });
    console.log(`  ✓ ${spot.name.padEnd(30)} ${spot.category.padEnd(17)} ${activity.label.padEnd(16)} reqs=${requirementIds.length} host=${spot.host}`);
  }

  fs.writeFileSync(FIXTURES, JSON.stringify({ generatedAt: new Date().toISOString(), centre: { lat: LAT, lng: LNG, city: CITY }, hotspots: made }, null, 2) + '\n');
  console.log(`\n  ${made.length} hotspot(s) written to tools/nearby-fixtures.json`);
};

run().catch((e) => fail(e.stack ?? String(e)));
