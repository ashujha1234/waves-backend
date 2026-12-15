/**
 * Seed video posts so a viewer's Explore tab (the reels) has something in it.
 *
 * Everything goes through the real API: each author signs in with
 * POST /auth/login, uploads short generated videos with POST /posts, and the
 * service extracts the poster image itself — so thumbnails show exactly as
 * they would for a real upload.
 *
 * Explore only shows public video posts by people the viewer is NOT connected
 * to, from public profiles, from the last FEED_TRENDING_WINDOW_DAYS days. The
 * script skips authors that are connected to the viewer and says so.
 *
 * Usage (run from services/feed-service):
 *   node scripts/seed-explore-reels.js
 *
 * Options (env vars):
 *   API_BASE   gateway base, default http://127.0.0.1:3000/api/v1
 *   VIEWER          email whose Explore should fill, default amit1@gmail.com
 *   VIEWER_PASSWORD viewer's password, default Amit@123
 *   AUTHORS         comma-separated author emails
 *   PASSWORD        password for every author, default DemoPass123!
 *   PER_AUTHOR      videos per author, default 8
 *   DRY_RUN=1       only log in and check who can post; creates nothing
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import ffmpegPath from 'ffmpeg-static';

const run = promisify(execFile);

const API_BASE = (process.env.API_BASE || 'http://127.0.0.1:3000/api/v1').replace(/\/$/, '');
const VIEWER = process.env.VIEWER || 'amit1@gmail.com';
const VIEWER_PASSWORD = process.env.VIEWER_PASSWORD || 'Amit@123';
const PASSWORD = process.env.PASSWORD || 'DemoPass123!';
const PER_AUTHOR = Number(process.env.PER_AUTHOR || 8);
const DRY_RUN = process.env.DRY_RUN === '1';
const AUTHORS = (
  process.env.AUTHORS ||
  [
    'you@example.com',
    'rahul.testfeed@example.com',
    'amit@gmail.com',
    'amit2@gmail.com',
    'ramu@gmail.com',
    'demo.guest@chum.test',
    'gadekarbhakti08@gmail.com',
  ].join(',')
)
  .split(',')
  .map((e) => e.trim())
  .filter((e) => e && e.toLowerCase() !== VIEWER.toLowerCase());

// Different ffmpeg test sources so the reels do not all look the same.
const SOURCES = [
  'testsrc2=size=720x1280:rate=30',
  'smptehdbars=size=720x1280:rate=30',
  'rgbtestsrc=size=720x1280:rate=30',
  'mandelbrot=size=720x1280:rate=30',
  'life=size=720x1280:rate=30:mold=10:ratio=0.3:death_color=#1e3a8a:life_color=#f59e0b',
  'cellauto=size=720x1280:rate=30:rule=110',
];

const CAPTIONS = [
  'Evening vibes at the beach',
  'Weekend jam session',
  'Morning run done',
  'Street food crawl',
  'Rooftop sunset',
  'New dance step unlocked',
  'Quick sketch timelapse',
  'Football practice',
];

const api = async (method, url, { token, json, form } = {}) => {
  const res = await fetch(`${API_BASE}${url}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: json ? JSON.stringify(json) : form,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
};

const login = async (email, password = PASSWORD) => {
  const { status, body } = await api('POST', '/auth/login', { json: { email, password } });
  if (status !== 200) return { error: `${status} ${body?.message ?? ''}` };
  if (body?.data?.twoStepRequired) return { error: 'two-step login is on for this account' };
  const token = body?.data?.accessToken ?? body?.data?.tokens?.accessToken;
  const id = body?.data?.user?.id ?? body?.data?.user?._id;
  return token ? { token, id: String(id) } : { error: 'no accessToken in login response' };
};

const makeVideo = async (dir, n) => {
  const file = path.join(dir, `reel-${n}.mp4`);
  const hue = (n * 47) % 360;
  await run(ffmpegPath, [
    '-y',
    '-f', 'lavfi', '-i', SOURCES[n % SOURCES.length],
    '-f', 'lavfi', '-i', `sine=frequency=${300 + n * 40}:sample_rate=44100`,
    '-t', '6',
    '-vf', `hue=h=${hue}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest',
    '-movflags', '+faststart',
    file,
  ]);
  return file;
};

const main = async () => {
  console.log(`API: ${API_BASE}\nViewer: ${VIEWER}${DRY_RUN ? '\nDRY RUN — nothing will be created' : ''}\n`);

  const viewer = await login(VIEWER, VIEWER_PASSWORD);
  if (viewer.error) throw new Error(`Viewer login failed (${VIEWER}): ${viewer.error}`);

  const ctx = await api('GET', '/users/me/feed-context', { token: viewer.token });
  if (ctx.status !== 200) throw new Error(`Could not read ${VIEWER}'s connections: ${ctx.status} ${ctx.body?.message ?? ''}`);
  const connected = new Set((ctx.body?.data?.connectionIds ?? []).map(String));

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chum-reels-'));
  let n = 0;
  let created = 0;

  for (const email of AUTHORS) {
    const author = await login(email);
    if (author.error) {
      console.log(`SKIP ${email}: login failed — ${author.error}`);
      continue;
    }
    if (connected.has(author.id)) {
      console.log(`SKIP ${email}: connected to ${VIEWER}, Explore hides connections' posts`);
      continue;
    }
    const own = await api('GET', '/users/me/feed-context', { token: author.token });
    if (own.body?.data?.visibility === 'private') {
      console.log(`SKIP ${email}: private profile, cannot post publicly`);
      continue;
    }
    if (DRY_RUN) {
      console.log(`READY ${email}: would post ${PER_AUTHOR} reel(s)`);
      continue;
    }

    for (let i = 0; i < PER_AUTHOR; i += 1) {
      const file = await makeVideo(dir, n);
      const form = new FormData();
      form.append('body', `${CAPTIONS[n % CAPTIONS.length]} #reel`);
      form.append('visibility', 'public');
      form.append('media', new Blob([await fs.readFile(file)], { type: 'video/mp4' }), path.basename(file));
      n += 1;

      const { status, body } = await api('POST', '/posts', { token: author.token, form });
      if (status === 201) {
        created += 1;
        const media = body?.data?.post?.media?.[0] ?? body?.data?.media?.[0];
        console.log(`OK   ${email}: post ${body?.data?.post?.id ?? body?.data?.id ?? ''} poster=${media?.posterUrl ?? '?'}`);
      } else {
        console.log(`FAIL ${email}: ${status} ${body?.message ?? ''}`);
        // A private profile cannot post publicly — no point trying the rest.
        if (status === 400 && /private/i.test(body?.message ?? '')) break;
      }
    }
  }

  await fs.rm(dir, { recursive: true, force: true });

  const explore = await api('GET', '/posts/explore?type=video&limit=50', { token: viewer.token });
  const count = explore.body?.data?.items?.length ?? 0;
  console.log(`\nCreated ${created} video posts. ${VIEWER} Explore now shows ${count} reel(s).`);
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
