/**
 * Picks demo media by topic from tools/demo-media/pexels/ (see fetchDemoMedia.mjs).
 *
 * Every picker returns `[bytes, filename]`, ready for a multipart upload, or
 * null when the file is missing — callers fall back to the generated gradients
 * so a seed still runs on a machine that never fetched the media.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PEXELS_DIR = path.join(ROOT, 'tools', 'demo-media', 'pexels');

export const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4' };

const read = (rel) => {
  const file = path.join(PEXELS_DIR, rel);
  return fs.existsSync(file) ? [fs.readFileSync(file), path.basename(file)] : null;
};

const numbered = (dir, topic, ext) => {
  const full = path.join(PEXELS_DIR, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full)
    .filter((f) => f.startsWith(`${topic}-`) && f.endsWith(`.${ext}`))
    .sort((a, b) => parseInt(a.slice(topic.length + 1), 10) - parseInt(b.slice(topic.length + 1), 10))
    .map((f) => `${dir}/${f}`);
};

export const hasPexels = () => fs.existsSync(path.join(PEXELS_DIR, 'photos'));

/** riya | rahul | kavya */
export const avatar = (name) => read(`avatars/${name}.jpg`);

/** n-th photo of a topic (wraps around), from photos/. */
export const photo = (topic, n = 0) => {
  const list = numbered('photos', topic, 'jpg');
  return list.length ? read(list[n % list.length]) : null;
};

/** Post clip of a topic, from videos/. */
export const video = (topic) => {
  const list = numbered('videos', topic, 'mp4');
  return list.length ? read(list[0]) : null;
};

/** Portrait clip of a topic for the Explore grid, from reels/. */
export const reel = (topic) => {
  const list = numbered('reels', topic, 'mp4');
  return list.length ? read(list[0]) : null;
};

/** Story photo or clip of a topic, from stories/. */
export const story = (topic, kind = 'photo', n = 0) => {
  const list = numbered('stories', topic, kind === 'video' ? 'mp4' : 'jpg');
  return list.length ? read(list[n % list.length]) : null;
};

/**
 * Best topic for free text (a hotspot name, a post body). Order matters:
 * "football match" must not land on cricket because of "match".
 */
const RULES = [
  ['badminton', /badminton|shuttle/i],
  ['yoga', /yoga/i],
  ['running', /\brun\b|running|marathon|jog/i],
  ['hiking', /hike|hiking|trek/i],
  ['networking', /founder|startup|networking|meetup|chai|coffee|breakfast|brunch/i],
  ['dining', /food|dinner|restaurant|trail/i],
  ['football', /football|soccer|futsal|kickabout/i],
  ['cricket', /cricket|wicket|innings|nets|\bover\b|\bmatch\b|\bgame\b/i],
  ['openmic', /open mic|mic night|music|jam|gig|acoustic|sing/i],
  ['sketching', /sketch|draw|paint|art walk|heritage/i],
  ['boardgames', /board ?game|catan|chess|carrom|quiz/i],
  ['mumbai', /walk|city|street|mumbai|bandra|tour/i],
];

export const topicFor = (text, fallback = 'sports') =>
  RULES.find(([, re]) => re.test(text ?? ''))?.[0] ?? fallback;
