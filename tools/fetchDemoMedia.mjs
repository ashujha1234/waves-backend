#!/usr/bin/env node
/**
 * Downloads topic-matched HD photos and clips from Pexels for the demo data.
 *
 *   npm run media:fetch            (needs PEXELS_API_KEY in tools/.env)
 *   npm run media:fetch -- --force (download everything again)
 *   npm run media:fetch -- --only=reels (one folder only)
 *
 * Layout, under tools/demo-media/pexels/:
 *
 *   avatars/riya.jpg …         profile photos, 800x800
 *   photos/cricket-1.jpg …     hotspot covers and post photos, 1920px wide
 *   stories/street-1.jpg …     story photos and clips, 1080x1920
 *   videos/cricket-1.mp4 …     post clips, 1920x1080
 *   reels/guitar-1.mp4 …       portrait clips for the Explore grid, 1080x1920
 *   credits.json               Pexels id, photographer and page for every file
 *
 * seedDemo.mjs and backfillMedia.mjs pick files from here by topic (see
 * demoMedia.mjs). Pexels does not require credit; credits.json is there so
 * anyone can trace a picture back to its source.
 *
 * Videos with their own sound are preferred (most Pexels clips are silent) and
 * the sound is kept. Videos are trimmed to 10s and re-encoded at 1080p so they sit well under the
 * app's 15s / 50MB limits.
 *
 * `ids` pins exact Pexels photos where search alone picks badly (portraits
 * especially). Otherwise the top search results are used, skipping any photo
 * already used elsewhere so no picture appears twice.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'tools', 'demo-media', 'pexels');
const FORCE = process.argv.includes('--force');
// --only=reels fetches one folder and leaves the others alone.
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7);

const envFile = path.join(ROOT, 'tools', '.env');
const KEY = (fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '')
  .match(/^PEXELS_API_KEY=(.*)$/m)?.[1].trim().replace(/^["']|["']$/g, '') || process.env.PEXELS_API_KEY;
if (!KEY) {
  console.error('\n  ✗ No PEXELS_API_KEY in tools/.env — get one free at https://www.pexels.com/api/\n');
  process.exit(1);
}

const SHAPES = {
  wide: { orientation: 'landscape', size: '&w=1920' },
  tall: { orientation: 'portrait', size: '&w=1080&h=1920&fit=crop' },
  square: { orientation: 'square', size: '&w=800&h=800&fit=crop' },
};

/** `name` is the file name without number; count > 1 adds -1, -2, … */
const PHOTOS = [
  { dir: 'avatars', name: 'riya', shape: 'square', ids: [25651531], crop: '480:480:373:0' },
  { dir: 'avatars', name: 'rahul', shape: 'square', ids: [39172781], crop: '360:360:220:20' },
  { dir: 'avatars', name: 'kavya', shape: 'square', ids: [7752790], crop: '440:440:220:0' },
  // Everyone else (backfillMedia.mjs): varied faces so the demo accounts' own
  // photos are not repeated across hundreds of test users.
  {
    dir: 'avatars', name: 'people', count: 24, shape: 'square',
    // Pinned: seedShowcase.mjs matches names to these faces, so a fresh search
    // must not reshuffle them. people-2 (a monkey), 15 (a building) and 17–19
    // (groups) are unused.
    ids: [7515076, 37821908, 37273005, 15116520, 7752820, 9271168, 7752846, 11156392, 35052348, 14408917, 7752850, 36434829, 7752822, 7752788, 38797894, 17265016, 8199613, 2676888, 8199625, 26871122, 38740728, 928364, 26871123, 16160848],
    queries: ['young indian man portrait', 'young indian woman portrait', 'indian professional headshot', 'indian college student portrait', 'smiling indian person portrait'],
  },

  { dir: 'photos', name: 'cricket', count: 5, shape: 'wide', queries: ['cricket match', 'cricket batsman', 'cricket ground'] },
  { dir: 'photos', name: 'football', count: 3, shape: 'wide', queries: ['friends playing soccer', 'soccer game amateur'] },
  { dir: 'photos', name: 'badminton', count: 2, shape: 'wide', queries: ['badminton'] },
  { dir: 'photos', name: 'openmic', count: 2, shape: 'wide', queries: ['open mic singer', 'acoustic guitar performance cafe'] },
  { dir: 'photos', name: 'sketching', count: 2, shape: 'wide', queries: ['urban sketching', 'drawing sketchbook city'] },
  { dir: 'photos', name: 'boardgames', count: 2, shape: 'wide', queries: ['friends playing board games'] },
  { dir: 'photos', name: 'sports', count: 3, shape: 'wide', queries: ['friends sports park', 'group workout outdoor'] },
  { dir: 'photos', name: 'networking', count: 3, shape: 'wide', queries: ['professional networking event', 'startup meetup', 'business people discussion'] },
  { dir: 'photos', name: 'workspace', count: 2, shape: 'wide', queries: ['team working laptop office', 'coworking space'] },
  { dir: 'photos', name: 'running', count: 2, shape: 'wide', queries: ['group running city', 'marathon runners'] },
  { dir: 'photos', name: 'yoga', count: 2, shape: 'wide', queries: ['group yoga outdoor', 'yoga class sunrise'] },
  { dir: 'photos', name: 'hiking', count: 2, shape: 'wide', queries: ['hiking group mountains', 'trekking india'] },
  { dir: 'photos', name: 'dining', count: 2, shape: 'wide', queries: ['friends dinner restaurant', 'food festival'] },
  { dir: 'photos', name: 'mumbai', count: 2, shape: 'wide', queries: ['mumbai street', 'mumbai city'] },

  { dir: 'stories', name: 'cricket', count: 2, shape: 'tall', queries: ['cricket practice', 'cricket player'] },
  { dir: 'stories', name: 'street', count: 1, shape: 'tall', queries: ['mumbai street'] },
  { dir: 'stories', name: 'sunset', count: 1, shape: 'tall', queries: ['mumbai sea sunset', 'sunset sea promenade'] },
];

/** Pexels ids looked at and turned down — never picked by a search. */
const EXCLUDE = [40969867, 31217825, 4993172];

const VIDEOS = [
  { dir: 'videos', name: 'cricket', orientation: 'landscape', queries: ['cricket'] },
  { dir: 'videos', name: 'football', orientation: 'landscape', queries: ['playing soccer friends'] },
  { dir: 'videos', name: 'running', orientation: 'landscape', queries: ['people running city', 'jogging'] },
  { dir: 'videos', name: 'badminton', orientation: 'landscape', queries: ['badminton'] },
  { dir: 'videos', name: 'yoga', orientation: 'landscape', queries: ['yoga class', 'yoga'] },
  { dir: 'videos', name: 'networking', orientation: 'landscape', queries: ['business meeting team', 'startup team office'] },
  { dir: 'videos', name: 'concert', orientation: 'landscape', queries: ['acoustic guitar performance', 'live music concert crowd'] },
  { dir: 'stories', name: 'yoga', orientation: 'portrait', queries: ['yoga'] },
  { dir: 'stories', name: 'running', orientation: 'portrait', queries: ['running'] },
  { dir: 'stories', name: 'workspace', orientation: 'portrait', queries: ['working laptop'] },
  { dir: 'stories', name: 'cricket', orientation: 'portrait', queries: ['cricket'] },
  { dir: 'stories', name: 'street', orientation: 'portrait', queries: ['mumbai', 'india street'] },
  { dir: 'stories', name: 'sunset', orientation: 'portrait', queries: ['sunset sea'] },
  // Portrait clips for the Explore grid (seedShowcase.mjs creators), one topic each.
  { dir: 'reels', name: 'streetfood', orientation: 'portrait', queries: ['indian street food', 'street food cooking'] },
  { dir: 'reels', name: 'guitar', orientation: 'portrait', queries: ['playing guitar', 'guitarist'] },
  { dir: 'reels', name: 'skate', orientation: 'portrait', queries: ['skateboarding', 'skateboarder trick'] },
  { dir: 'reels', name: 'dance', orientation: 'portrait', queries: ['dancing street', 'hip hop dance'] },
  { dir: 'reels', name: 'cycling', orientation: 'portrait', queries: ['cycling road', 'bicycle ride'] },
  { dir: 'reels', name: 'beach', orientation: 'portrait', queries: ['beach waves', 'ocean waves beach'] },
  { dir: 'reels', name: 'coffee', orientation: 'portrait', queries: ['latte art', 'barista coffee'] },
  { dir: 'reels', name: 'painting', orientation: 'portrait', queries: ['painting canvas', 'artist painting'] },
  { dir: 'reels', name: 'football', orientation: 'portrait', queries: ['football skills', 'soccer ball juggling'] },
  { dir: 'reels', name: 'boxing', orientation: 'portrait', queries: ['boxing training', 'boxer workout'] },
  { dir: 'reels', name: 'hiking', orientation: 'portrait', queries: ['hiking mountain', 'trekking'] },
  { dir: 'reels', name: 'city', orientation: 'portrait', queries: ['city night lights', 'city traffic night'] },
];

const api = async (url) => {
  const res = await fetch(url, { headers: { Authorization: KEY } });
  if (!res.ok) throw new Error(`${res.status} ${url.replace(/\?.*/, '')}`);
  return res.json();
};

/**
 * True when the clip has sound you can hear. Many Pexels clips carry an audio
 * track that is pure silence, so the first 6s of the smallest rendition are
 * measured over HTTP (ffmpeg volumedetect), not just checked for a stream.
 */
const hasAudio = (v) => {
  const small = v.video_files.filter((f) => f.file_type === 'video/mp4').sort((a, b) => a.width - b.width)[0];
  if (!small) return false;
  try {
    const out = spawnSync('ffmpeg', ['-hide_banner', '-t', '6', '-i', small.link, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { timeout: 45000 }).stderr?.toString() ?? '';
    const mean = Number(out.match(/mean_volume: (-?[\d.]+) dB/)?.[1] ?? -99);
    return mean > -45;
  } catch {
    return false;
  }
};

const download = async (url, file) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} downloading ${url}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
};

const creditsFile = path.join(OUT, 'credits.json');
const credits = !FORCE && fs.existsSync(creditsFile) ? JSON.parse(fs.readFileSync(creditsFile, 'utf8')) : {};

const fileName = (want, i, ext) => `${want.name}${(want.count ?? 1) > 1 || want.dir !== 'avatars' ? `-${i + 1}` : ''}.${ext}`;

const run = async () => {
  for (const d of ['avatars', 'photos', 'stories', 'videos', 'reels']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
  // Pinned ids first, so a search never takes a photo that is pinned elsewhere.
  const used = new Set([...Object.values(credits).map((c) => c.id), ...PHOTOS.flatMap((w) => w.ids ?? []), ...EXCLUDE]);

  for (const want of PHOTOS) {
    if (ONLY && want.dir !== ONLY) continue;
    const count = want.ids?.length ?? want.count ?? 1;
    const picks = [];
    if (want.ids) {
      // eslint-disable-next-line no-await-in-loop
      for (const id of want.ids) picks.push(await api(`https://api.pexels.com/v1/photos/${id}`));
    } else {
      for (const q of want.queries) {
        if (picks.length >= count) break;
        // eslint-disable-next-line no-await-in-loop
        const r = await api(`https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&orientation=${SHAPES[want.shape].orientation}&per_page=15`);
        for (const p of r.photos) {
          if (picks.length >= count) break;
          if (used.has(p.id)) continue;
          used.add(p.id);
          picks.push(p);
        }
      }
    }
    for (const [i, p] of picks.entries()) {
      const rel = `${want.dir}/${fileName(want, i, 'jpg')}`;
      const file = path.join(OUT, rel);
      if (!FORCE && fs.existsSync(file) && credits[rel]?.id === p.id) continue;
      // eslint-disable-next-line no-await-in-loop
      await download(`${p.src.original}?auto=compress&cs=tinysrgb${SHAPES[want.shape].size}`, file);
      if (want.crop) {
        // `crop` = w:h:x:y on the 800x800 download, framing the face for the
        // round avatar; scaled back to 800x800.
        const tmp = `${file}.tmp.jpg`;
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vf', `crop=${want.crop},scale=800:800`, '-q:v', '2', tmp]);
        fs.renameSync(tmp, file);
      }
      credits[rel] = { id: p.id, by: p.photographer, page: p.url, alt: p.alt };
    }
    console.log(`  ${`${want.dir}/${want.name}`.padEnd(20)} ${picks.length}/${count} photo(s)`);
  }

  for (const want of VIDEOS) {
    if (ONLY && want.dir !== ONLY) continue;
    const rel = `${want.dir}/${want.name}-1.mp4`;
    // Already fetched with sound: keep it. Clips from before sound mattered
    // (no `audio` in credits) are searched again.
    if (!FORCE && fs.existsSync(path.join(OUT, rel)) && credits[rel]?.audio) {
      console.log(`  ${`${want.dir}/${want.name}`.padEnd(20)} kept (has sound)`);
      continue;
    }
    let pick = null;
    let silent = null;
    for (const q of want.queries) {
      if (pick) break;
      // eslint-disable-next-line no-await-in-loop
      const r = await api(`https://api.pexels.com/videos/search?query=${encodeURIComponent(q)}&orientation=${want.orientation}&size=medium&per_page=40`);
      for (const v of r.videos) {
        if (used.has(v.id) || v.duration < 6) continue;
        // The 1080p rendition: 1920 on the long side.
        const hd = v.video_files
          .filter((f) => f.file_type === 'video/mp4' && Math.max(f.width, f.height) >= 1920)
          .sort((a, b) => Math.max(a.width, a.height) - Math.max(b.width, b.height))[0];
        if (!hd) continue;
        // Most Pexels clips are silent. Prefer one with its own sound (waves,
        // a guitar, a sizzling pan); keep the first silent one as a fallback.
        if (!hasAudio(v)) {
          silent ??= { v, hd };
          continue;
        }
        used.add(v.id);
        pick = { v, hd, audio: true };
        break;
      }
    }
    pick ??= silent;
    if (pick) {
      used.add(pick.v.id);
      const file = path.join(OUT, rel);
      if (FORCE || !fs.existsSync(file) || credits[rel]?.id !== pick.v.id) {
        const raw = path.join(OUT, `.raw-${want.dir}-${want.name}.mp4`);
        // eslint-disable-next-line no-await-in-loop
        await download(pick.hd.link, raw);
        const fit = want.orientation === 'portrait' ? '1080:1920' : '1920:1080';
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-t', '10',
          '-vf', `scale=${fit}:force_original_aspect_ratio=increase,crop=${fit}`, '-r', '30',
          '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p',
          '-map', '0:v:0', '-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
          '-movflags', '+faststart', file]);
        fs.rmSync(raw);
        credits[rel] = { id: pick.v.id, by: pick.v.user?.name, page: pick.v.url, audio: Boolean(pick.audio) };
      }
    }
    console.log(`  ${`${want.dir}/${want.name}`.padEnd(20)} ${pick ? 1 : 0}/1 video${pick && !pick.audio ? ' (no sound found)' : ''}`);
  }

  fs.writeFileSync(creditsFile, JSON.stringify(credits, null, 2));
  console.log(`\n  Saved to ${path.relative(ROOT, OUT)}\n`);
};

run().catch((e) => { console.error('\n  ✗ ' + e.message); process.exit(1); });
