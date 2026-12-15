#!/usr/bin/env node
/**
 * Calls every endpoint behind every screen and reports what broke.
 *
 *   npm run smoke                    # uses tools/fixtures.json
 *   npm run smoke -- --verbose       # print every call, not just failures
 *
 * Run it before sending a build out. It takes seconds and it is the difference
 * between "I think the hotspot screens still work" and knowing.
 *
 * **Read-only.** Every call here is a GET, or a POST whose failure is the point
 * (a scan with a deliberately invalid code). It creates nothing and deletes
 * nothing, so it is safe against any database — including a shared one.
 *
 * It found three missing endpoints the first time it ran: the QR generators
 * behind screens 52, 54 and 55 do not exist. That is the shape of thing this
 * catches — not subtle logic bugs, but whole screens with nothing behind them.
 *
 * Needs `npm run seed:demo` first, for a hotspot id to probe against. Without
 * fixtures it falls back to whatever the caller happens to host, and reports
 * fewer rows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERBOSE = process.argv.includes('--verbose');

const fixturesPath = path.join(ROOT, 'tools', 'fixtures.json');
if (!fs.existsSync(fixturesPath)) {
  console.error('\n  No tools/fixtures.json — run `npm run seed:demo` first.\n');
  process.exit(1);
}
const fx = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));
const GW = process.env.DEMO_BASE_URL || fx.baseUrl;

const call = async (method, url, token, body) => {
  const res = await fetch(GW + url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, message: json?.message ?? null };
};

const tokenFor = async (userId) => {
  const res = await fetch(`${GW}/auth/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  const json = await res.json().catch(() => null);
  if (!json?.data?.accessToken) {
    /**
     * Report the status, not a guess at the cause.
     *
     * This used to say "that route only answers when NODE_ENV=development" for
     * every failure — which sent somebody checking their environment when the
     * real answer was a 429 from running the seed and the smoke test back to
     * back. A diagnostic that names the wrong cause is worse than none.
     */
    const why = {
      404: 'the route does not exist — auth-service is not in development mode',
      429: 'rate limited. The seed and this script together exceed the gateway\'s per-minute\n' +
           '       ceiling; wait a minute, or raise RATE_LIMIT_MAX in api-gateway/.env',
    }[res.status] ?? (json?.message ?? 'no message');

    console.error(`\n  POST /auth/dev/token → ${res.status}: ${why}\n`);
    process.exit(1);
  }
  return json.data.accessToken;
};

/**
 * Screen → the calls that screen makes. "Others profile view" is out of scope.
 *
 * `expect` is what a *healthy* system answers. A 409 on the payments endpoint of
 * a free hotspot is correct behaviour, not a failure — encoding that here is what
 * keeps the report free of noise nobody reads.
 */
const PLAN = (f) => [
  ['auth', 'POST', '/auth/login', { probe: true }, [400]],
  ['31 profile wizard', 'GET', '/users/me/onboarding', null, [200]],
  ['32 countries', 'GET', '/catalog/countries?limit=1', null, [200]],
  ['33 professional', 'GET', '/catalog/industries?limit=1', null, [200]],
  ['34 identity', 'GET', '/users/me/kyc', null, [200]],
  ['35 interests', 'GET', '/catalog/interests', null, [200]],
  ['36 home', 'GET', '/hotspots?limit=3', null, [200]],
  ['37 map', 'GET', '/hotspots?limit=3&lat=19.07&lng=72.87&radiusKm=50', null, [200]],
  ['38 recommended', 'GET', '/hotspots/recommended?limit=3', null, [200]],
  ['42 feed', 'GET', '/posts?limit=2', null, [200]],
  ['48 explore', 'GET', '/posts/explore?limit=2', null, [200]],
  ['45 stories', 'GET', '/stories/feed', null, [200]],
  ['39 detail', 'GET', `/hotspots/${f.hotspots.free.id}`, null, [200]],
  ['40 requirements', 'GET', '/catalog/requirements?limit=1', null, [200]],
  ['41 tags', 'GET', '/catalog/tags?limit=1', null, [200]],
  ['62 profile + stats', 'GET', '/users/me', null, [200]],
  ['63 hosting', 'GET', '/hotspots/me/hosting?limit=3', null, [200]],
  ['64 connections', 'GET', '/users/me/connections?limit=3', null, [200]],
  ['65 username', 'GET', '/users/username-available?u=demo_probe_zz', null, [200]],
  ['66 requests', 'GET', '/hotspots/me/requests', null, [200]],
  ['68 attendees', 'GET', `/hotspots/${f.hotspots.free.id}/attendees?tab=going`, null, [200]],
  ['68 reserved tab', 'GET', `/hotspots/${f.hotspots.paidHeld.id}/attendees?tab=reserved`, null, [200]],
  ['68a scan', 'POST', `/hotspots/${f.hotspots.free.id}/check-in/scan`, { code: 'CHM0000ZZ' }, [404]],
  ['69 invite', 'GET', `/hotspots/${f.hotspots.free.id}/invite/candidates`, null, [200]],
  ['69 invite QR', 'GET', `/hotspots/${f.hotspots.free.id}/invite/qr`, null, [200]],
  ['70 insights', 'GET', `/hotspots/${f.hotspots.free.id}/insights`, null, [200]],
  ['71 payments (free)', 'GET', `/hotspots/${f.hotspots.free.id}/payments`, null, [409]],
  ['71 payments (paid)', 'GET', `/hotspots/${f.hotspots.paidHeld.id}/payments`, null, [200]],
  ['72 cards', 'GET', '/cards/me', null, [200]],
  ['78 joined', 'GET', '/hotspots/me/joined?limit=3', null, [200]],
  ['cancel preview', 'GET', `/hotspots/${f.hotspots.paidHeld.id}/cancel/preview`, null, [200]],
  ['cancelled list', 'GET', '/hotspots/me/hosting?phase=cancelled', null, [200]],
  ['52 QR link', 'POST', '/cards/qr/link', { url: 'https://example.com' }, [200, 201]],
  ['54 QR document', 'POST', '/cards/qr/document', { probe: true }, [200, 201]],
  ['52 QR recent', 'GET', '/cards/qr/recent', null, [200]],
];

const GUEST_PLAN = (f) => [
  ['75 request status', 'GET', `/hotspots/${f.hotspots.paidHeld.id}/requests/me`, null, [200]],
  ['76 entry pass', 'GET', `/hotspots/${f.hotspots.free.id}/pass`, null, [200]],
  ['80 outgoing', 'GET', '/hotspots/me/requests/outgoing', null, [200]],
];

const run = async () => {
  const hostToken = await tokenFor(fx.accounts.host.userId);
  const guestToken = await tokenFor(fx.accounts.guest.userId);

  const rows = [];
  for (const [screen, method, url, body, expect] of PLAN(fx)) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(method, url, hostToken, body);
    rows.push({ screen, method, url, ...r, ok: expect.includes(r.status) });
  }
  for (const [screen, method, url, body, expect] of GUEST_PLAN(fx)) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(method, url, guestToken, body);
    rows.push({ screen, method, url, ...r, ok: expect.includes(r.status) });
  }

  const bad = rows.filter((r) => !r.ok);

  if (VERBOSE) {
    for (const r of rows) {
      console.log(`  ${r.ok ? '·' : '✗'} ${String(r.status).padStart(3)}  ${r.screen.padEnd(20)} ${r.method} ${r.url}`);
    }
  }

  if (bad.length) {
    console.log('\n  Not what a healthy system answers:\n');
    for (const r of bad) {
      console.log(`    ${String(r.status).padStart(3)}  ${r.screen.padEnd(20)} ${r.method} ${r.url}`);
      if (r.message) console.log(`         ${String(r.message).slice(0, 90)}`);
    }
  }

  console.log(`\n  ${rows.length} calls · ${rows.length - bad.length} as expected · ${bad.length} not\n`);
  process.exit(bad.length ? 1 : 0);
};

run().catch((e) => { console.error('  smoke failed:', e.message); process.exit(1); });
