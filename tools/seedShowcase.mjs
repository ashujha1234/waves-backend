#!/usr/bin/env node
/**
 * Fills the app with a believable community for a demo.
 *
 *   npm run seed:showcase
 *
 * seedDemo.mjs builds the *states* a tester needs (a held seat, a declined
 * request). This builds the *crowd* a demo needs: sixteen more people around
 * Mumbai, posts with likes and comments, hotspots with real attendee lists,
 * stories, chats, notifications, and enough reports, KYC submissions and
 * support tickets that the admin console's queues are not empty.
 *
 * Driven through the real API, like seedDemo.mjs, so every row passes the same
 * validation real data does. The three seedDemo accounts (Riya, Rahul, Kavya)
 * are woven in, so signing in as any of them shows a full app.
 *
 * Every post carries a categoryId. The Posts tab shows strangers' public posts
 * only when their category is one the viewer picked at onboarding, so a post
 * without one never reaches a brand-new account.
 *
 * Idempotent by record: ids go to tools/showcase-fixtures.json and the next run
 * removes exactly those before rebuilding. Accounts survive; content is rebuilt.
 * Support tickets are made once per database (they cannot be deleted by users).
 *
 * Needs: the stack running, `npm run seed:demo` run once, user-service and
 * hotspot-service catalogs seeded, and OTP_DEBUG_EXPOSE=true in auth-service.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import * as media from './demoMedia.mjs';
import { photoPng, makePng } from './makeImage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GW = process.env.DEMO_BASE_URL || 'http://127.0.0.1:3000/api/v1';
const PASSWORD = 'DemoPass123!';
const FIXTURES = path.join(ROOT, 'tools', 'showcase-fixtures.json');
const DEMO_FIXTURES = path.join(ROOT, 'tools', 'fixtures.json');

const log = (...a) => console.log(...a);
const fail = (msg) => { console.error('\n  ✗ ' + msg); process.exit(1); };

// Seeded random, so every run builds the same world.
let seed = 20261212;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const pick = (list) => list[Math.floor(rand() * list.length)];
const sample = (list, n) => {
  const copy = [...list];
  const out = [];
  while (copy.length && out.length < n) out.push(copy.splice(Math.floor(rand() * copy.length), 1)[0]);
  return out;
};
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

let warnings = 0;
const call = async (method, url, { token, body, raw, soft } = {}) => {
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
    const msg = `${method} ${url} → ${res.status}: ${json?.message ?? '(no message)'}`;
    if (soft) { warnings += 1; log('       ! ' + msg); return null; }
    fail(msg);
  }
  return json?.data ?? json;
};
// For the many optional calls (a like, a comment): report, never abort the run.
const soft = (method, url, opts = {}) => call(method, url, { ...opts, soft: true });

const upload = async (token, url, field, files, extra = {}) => {
  const form = new FormData();
  for (const [bytes, name] of files) {
    const type = media.MIME[path.extname(name).toLowerCase()] ?? 'image/png';
    form.append(field, new Blob([bytes], { type }), name);
  }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) form.append(k, String(v));
  const res = await fetch(GW + url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    warnings += 1;
    log(`       ! ${url} → ${res.status}: ${body?.message ?? 'no message'}`);
    return null;
  }
  return body?.data ?? true;
};

const nextOfTopic = {};
const photoFile = (topic) => {
  const n = nextOfTopic[topic] ?? 0;
  nextOfTopic[topic] = n + 1;
  return media.photo(topic, n) ?? [photoPng(n), 'photo.png'];
};
const avatarFile = (file) => {
  const p = path.join(media.PEXELS_DIR, 'avatars', file);
  return fs.existsSync(p) ? [fs.readFileSync(p), file] : [photoPng(3), 'avatar.png'];
};

const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

// ─── The people ─────────────────────────────────────────────────────────────
// Names match the photos (see demo-media/pexels/credits.json). Key 'pooja' is
// Pranav now; the key stays so the account and its earlier content carry over.
// Areas are real Mumbai neighbourhoods, so "nearby" and distance labels read right.
const AREAS = {
  Bandra: [19.0596, 72.8295], Andheri: [19.1197, 72.8468], Powai: [19.1176, 72.906],
  Colaba: [18.9067, 72.8147], Dadar: [19.0178, 72.8478], Juhu: [19.0988, 72.8267],
  'Lower Parel': [18.9986, 72.8303], Worli: [19.0176, 72.8174], Malad: [19.1874, 72.8484],
  Chembur: [19.0522, 72.9005], Goregaon: [19.1663, 72.8526], Thane: [19.2183, 72.9781],
};

const PEOPLE = [
  { key: 'arjun', name: 'Arjun Kapoor', user: 'arjun.k', avatar: 'people-6.jpg', area: 'Bandra', job: 'Brand Strategist', co: 'Ogilvy', skills: ['Branding', 'Copywriting'], cats: ['sports', 'music'], bio: 'Brand strategist. Sunday footballer. Will travel for good vada pav.' },
  { key: 'vikram', name: 'Vikram Singh', user: 'vikram.runs', avatar: 'people-5.jpg', area: 'Juhu', job: 'Founder', co: 'StrideLab', skills: ['Fundraising', 'Product'], cats: ['sports', 'outdoors'], bio: 'Building StrideLab. Juhu beach runs at 6, every day. Marathon #4 loading.' },
  { key: 'rohan', name: 'Rohan Desai', user: 'rohan.plays', avatar: 'people-16.jpg', area: 'Dadar', job: 'Data Analyst', co: 'Fractal', skills: ['SQL', 'Python'], cats: ['sports', 'gaming'], bio: 'Leg-spinner, Shivaji Park regular. Numbers by day, googlies by weekend.' },
  { key: 'karan', name: 'Karan Malhotra', user: 'karan.m', avatar: 'people-21.jpg', area: 'Lower Parel', job: 'Investment Banker', co: 'Kotak', skills: ['Valuation', 'M&A'], cats: ['gaming', 'food-and-drink'], bio: 'Spreadsheets Monday to Friday, Catan on Saturdays. Always bringing snacks.' },
  { key: 'aditya', name: 'Aditya Rao', user: 'aditya.lens', avatar: 'people-3.jpg', area: 'Colaba', job: 'Photographer', co: 'Freelance', skills: ['Photography', 'Lightroom'], cats: ['art-and-creative', 'outdoors'], bio: 'Street and event photographer. Find me shooting the Colaba causeway at golden hour.' },
  { key: 'siddharth', name: 'Siddharth Iyer', user: 'sid.iyer', avatar: 'people-7.jpg', area: 'Powai', job: 'Software Engineer', co: 'Microsoft', skills: ['TypeScript', 'Azure'], cats: ['tech', 'sports'], bio: 'Engineer at Microsoft. Badminton every Tuesday and Thursday in Powai.' },
  { key: 'nikhil', name: 'Nikhil Joshi', user: 'nikhil.builds', avatar: 'people-13.jpg', area: 'Chembur', job: 'Product Manager', co: 'Swiggy', skills: ['Roadmaps', 'Analytics'], cats: ['food-and-drink', 'gatherings'], bio: 'PM at Swiggy. Runs a Sunday founders circle in South Mumbai.' },
  { key: 'farhan', name: 'Farhan Sheikh', user: 'farhan.sings', avatar: 'people-22.jpg', area: 'Andheri', job: 'Music Producer', co: 'Indie', skills: ['Ableton', 'Guitar'], cats: ['music', 'gatherings'], bio: 'Producer and guitarist. Hosting the Andheri acoustic open mic every Friday.' },
  { key: 'dev', name: 'Dev Patel', user: 'dev.p', avatar: 'people-8.jpg', area: 'Goregaon', job: 'UI Engineer', co: 'Zeta', skills: ['React', 'Design Systems'], cats: ['tech', 'gaming'], bio: 'Frontend at Zeta. Board games, retro consoles and very strong opinions on Monopoly.' },
  { key: 'ananya', name: 'Ananya Verma', user: 'ananya.v', avatar: 'people-24.jpg', area: 'Bandra', job: 'Content Creator', co: 'Self', skills: ['Video', 'Storytelling'], cats: ['food-and-drink', 'art-and-creative'], bio: 'Food and city stories. 50 street-food stalls reviewed and counting.' },
  { key: 'meera', name: 'Meera Pillai', user: 'meera.yoga', avatar: 'people-4.jpg', area: 'Worli', job: 'Yoga Instructor', co: 'Prana Studio', skills: ['Hatha Yoga', 'Breathwork'], cats: ['sports', 'outdoors'], bio: 'Certified yoga teacher. Free rooftop sessions in Worli on Sunday mornings.' },
  { key: 'priya', name: 'Priya Menon', user: 'priya.draws', avatar: 'people-14.jpg', area: 'Colaba', job: 'Illustrator', co: 'Studio Kaagaz', skills: ['Illustration', 'Watercolour'], cats: ['art-and-creative', 'music'], bio: 'Illustrator. I lead the Kala Ghoda sketch walk — bring a pencil, that is all.' },
  { key: 'sneha', name: 'Sneha Kulkarni', user: 'sneha.k', avatar: 'people-1.jpg', area: 'Thane', job: 'HR Lead', co: 'Infosys', skills: ['Hiring', 'Culture'], cats: ['outdoors', 'gatherings'], bio: 'People person. Weekend trekker — 30 Sahyadri forts and counting.' },
  { key: 'isha', name: 'Isha Gupta', user: 'isha.g', avatar: 'people-20.jpg', area: 'Andheri', job: 'Marketing Manager', co: 'Nykaa', skills: ['Growth', 'Social'], cats: ['music', 'food-and-drink'], bio: 'Marketing at Nykaa. Karaoke queen. Open mic regular, mostly in the audience.' },
  { key: 'tanvi', name: 'Tanvi Shah', user: 'tanvi.s', avatar: 'people-23.jpg', area: 'Malad', job: 'Architect', co: 'Studio Tarq', skills: ['AutoCAD', 'Sketching'], cats: ['art-and-creative', 'gatherings'], bio: 'Architect who sketches old Mumbai buildings before they disappear.' },
  { key: 'pooja', name: 'Pranav Nair', user: 'pranav.plays', avatar: 'people-11.jpg', area: 'Chembur', job: 'Doctor', co: 'Fortis', skills: ['Medicine'], cats: ['sports', 'gaming'], bio: 'Resident doctor. Badminton is my therapy. Chess too, when the shift allows.' },
  // Explore creators: never connected to Riya or Rahul, so their reels are what
  // the demo accounts' Explore tab shows (Explore leaves out connections).
  { key: 'zaid', explore: true, name: 'Zaid Khan', user: 'zaid.films', avatar: 'people-10.jpg', area: 'Bandra', job: 'Videographer', co: 'Freelance', skills: ['Filmmaking', 'Editing'], cats: ['art-and-creative', 'music'], bio: 'Filming Mumbai one reel at a time. Skaters, dancers, city lights.' },
  { key: 'rajat', explore: true, name: 'Rajat Bhatia', user: 'rajat.rides', avatar: 'people-9.jpg', area: 'Juhu', job: 'Fitness Coach', co: 'Self', skills: ['Strength', 'Endurance'], cats: ['sports', 'outdoors'], bio: 'Coach. Cycling at dawn, boxing at dusk, a trek every other weekend.' },
  { key: 'noor', explore: true, name: 'Noor Sen', user: 'noor.makes', avatar: 'people-12.jpg', area: 'Colaba', job: 'Barista and Artist', co: 'Kala Cafe', skills: ['Latte Art', 'Painting'], cats: ['food-and-drink', 'art-and-creative'], bio: 'Coffee by day, canvas by night. Street food scout on weekends.' },
];

// ─── Posts ──────────────────────────────────────────────────────────────────
// `cat` is the interest category slug; `topic` picks the photo.
const POSTS = {
  // reel: a portrait clip from reels/, for the Explore grid. Only clips with
  // their own sound are used (dance, painting and boxing have none).
  zaid: [
    { reel: 'skate', body: 'Bandra promenade skate session. Still landing that kickflip 🛹', cat: 'sports' },
    { reel: 'city', body: 'Late night drive through the city lights 🌃', cat: 'art-and-creative' },
    { reel: 'beach', body: 'High tide at Bandstand. Turn the sound on 🌊', cat: 'outdoors' },
  ],
  rajat: [
    { reel: 'cycling', body: '40 km ride before breakfast. Join us Saturday, 5:30 am from Juhu 🚴', cat: 'sports' },
    { reel: 'hiking', body: 'Made it to the top before the clouds rolled in ⛰️', cat: 'outdoors' },
    { reel: 'football', body: 'Saturday training with the under-14s. Ladder drills first ⚽', cat: 'sports' },
  ],
  noor: [
    { reel: 'coffee', body: 'Today’s pour-over. Slow mornings at the cafe ☕', cat: 'food-and-drink' },
    { reel: 'guitar', body: 'Closing time at the cafe means guitar time 🎸', cat: 'music' },
    { reel: 'streetfood', body: 'Fresh jalebi straight out of the kadhai. Best breakfast in town 🤤', cat: 'food-and-drink' },
  ],
  arjun: [
    { body: 'Juhu 5-a-side was chaos tonight. 7–6 in the last minute ⚽🔥', topic: 'football', cat: 'sports', at: 'Juhu Beach' },
    { body: 'New week, new playlist. Drop your gym anthems below 👇', cat: 'music' },
  ],
  vikram: [
    { body: '21 km done before sunrise. Mumbai mornings hit different 🌅', topic: 'running', cat: 'outdoors', at: 'Marine Drive' },
    { video: 'running', body: 'Starting a Bandstand sunset run every Wednesday. Easy pace, all welcome. Who is in?', cat: 'sports' },
  ],
  rohan: [
    { body: 'Took 3 wickets this Sunday. The leg-spin is finally landing 🏏', topic: 'cricket', cat: 'sports', at: 'Shivaji Park', photos: 2 },
    { video: 'cricket', body: 'That last over though. Shivaji Park never disappoints 🏏', cat: 'sports' },
  ],
  karan: [
    { body: 'Catan night got intense. Nobody trades with me anymore 😂', topic: 'boardgames', cat: 'gaming', at: 'Lower Parel' },
  ],
  aditya: [
    { body: 'Golden hour at the causeway. Shot on a 35mm, no edits.', topic: 'mumbai', cat: 'art-and-creative', at: 'Colaba Causeway' },
    { body: 'Behind the scenes from last weekend\'s sketch walk. These people are so talented ✏️', topic: 'sketching', cat: 'art-and-creative', at: 'Kala Ghoda' },
  ],
  siddharth: [
    { video: 'badminton', body: 'Tuesday doubles in Powai — we need two more players. Intermediate level 🏸', cat: 'sports' },
    { body: 'Hot take: the best code reviews happen in person, not on GitHub.', cat: 'tech' },
  ],
  nikhil: [
    { body: 'Great turnout at this Sunday\'s founders circle. 30 builders, 4 live demos, one very honest Q&A.', topic: 'networking', cat: 'gatherings', at: 'Kala Ghoda' },
    { body: 'Hosted 30 founders at this month\'s circle. Biggest lesson: talk to users before you write a line of code. Next session Sunday — product and growth folks very welcome.', topic: 'workspace', cat: 'gatherings', at: 'Lower Parel' },
    { video: 'networking', body: 'Highlights from the founders circle — product, growth and hiring, all in one room.', cat: 'gatherings' },
  ],
  farhan: [
    { body: 'Friday open mic was packed. 14 performers, one broken string, zero regrets 🎸', topic: 'openmic', cat: 'music', at: 'Andheri West', photos: 2 },
    { video: 'concert', body: 'A little clip from Friday night. Thank you Andheri 🎸', cat: 'music' },
  ],
  dev: [
    { body: 'Retro gaming meetup next week. Bringing my old PS2 — Tekken 3 tournament anyone?', cat: 'gaming' },
    { body: 'Board game cafe find of the month. 300+ games and a great menu.', topic: 'boardgames', cat: 'gaming', at: 'Goregaon' },
  ],
  ananya: [
    { body: 'Colaba food trail — 8 stops, 3 hours, the best kebabs in the city 🍢', topic: 'dining', cat: 'food-and-drink', at: 'Colaba' },
    { body: 'Mumbai in the monsoon is a whole different city. Missing it already.', topic: 'mumbai', cat: 'outdoors', at: 'Bandra' },
  ],
  meera: [
    { body: 'Sunrise yoga on the Worli rooftop. 22 people showed up today 🧘‍♀️', topic: 'yoga', cat: 'sports', at: 'Worli' },
    { video: 'yoga', body: 'Sun salutations with a sea view. Free every Sunday, all levels.', cat: 'sports' },
  ],
  priya: [
    { body: 'Sketched the Rajabai tower in 40 minutes. Next walk is this Saturday!', topic: 'sketching', cat: 'art-and-creative', at: 'Fort' },
    { body: 'Reminder: you do not need to be "good at drawing" to join the sketch walk. Just come.', cat: 'art-and-creative' },
  ],
  sneha: [
    { body: 'Kalsubai summit at 5:40 am. Highest point in Maharashtra ⛰️', topic: 'hiking', cat: 'outdoors', at: 'Kalsubai' },
  ],
  isha: [
    { body: 'Open mic debut! My hands were shaking but the crowd was so kind 🎤', topic: 'openmic', cat: 'music', at: 'Andheri West' },
  ],
  tanvi: [
    { body: 'Art Deco Mumbai is underrated. Spent the whole Sunday sketching Marine Drive.', topic: 'sketching', cat: 'art-and-creative', at: 'Marine Drive' },
  ],
  pooja: [
    { video: 'football', body: 'Hospital 5-a-side is back on Saturdays! Beginners very welcome ⚽', cat: 'sports' },
    { body: 'Post-night-shift badminton. Lost every game. Still worth it 🏸', topic: 'badminton', cat: 'sports', at: 'Chembur' },
  ],
};

const COMMENTS = [
  'This looks amazing 🔥', 'Count me in next time!', 'Haha the vibe 😂', 'Wow, great shot!',
  'I need to join this', 'Which day next week?', 'So good. Same time next week?', 'Love this ❤️',
  'Bhai kya baat hai 👏', 'Saving this', 'Was so fun meeting everyone', 'Need the location please',
  'Legend', 'Sign me up!', 'This made my day', 'Finally someone said it', 'Okay this is inspiring',
  'Missed it 😭 next one for sure', 'Mumbai at its best', 'Can beginners join?',
];
const REPLIES = ['Yes! See you there', 'Haha thank you 🙏', 'DM me, will share', 'Absolutely, everyone welcome', 'Next Sunday 🙌'];

// ─── Hotspots ───────────────────────────────────────────────────────────────
const HOTSPOTS = [
  { key: 'bandstandRun', host: 'vikram', cat: 'sports', act: 'running', topic: 'running', name: 'Bandstand Sunset Run', heading: 'Easy 5 km along the sea', tags: ['running', 'sunset', 'beginner-friendly'], desc: 'Easy-paced 5 km along Bandstand and Carter Road. All levels, nobody gets left behind. Cool-down stretch at the end.', venue: 'Bandstand Promenade', at: [19.0469, 72.8196], day: 1, spots: 25, going: 9 },
  { key: 'juhuFootball', host: 'arjun', cat: 'sports', act: 'football', topic: 'football', name: 'Juhu Beach 5-a-side Football', heading: 'Barefoot football on the sand', tags: ['football', 'beach', 'weekend'], desc: 'Barefoot 5-a-side on Juhu beach. We rotate teams every 10 minutes so everyone plays.', venue: 'Juhu Beach', at: [19.0988, 72.8267], day: 2, spots: 10, going: 10 },
  { key: 'powaiBadminton', host: 'siddharth', cat: 'sports', act: 'badminton', topic: 'badminton', name: 'Powai Badminton Doubles Night', heading: 'Intermediate doubles, 2 courts', tags: ['badminton', 'doubles', 'indoor'], desc: 'Two courts booked for two hours. Court fee split between players. Shuttles provided.', venue: 'Hiranandani Sports Club', at: [19.1176, 72.906], day: 3, spots: 8, going: 6, paid: 1600 },
  { key: 'sketchWalk', host: 'priya', cat: 'art-and-creative', act: 'illustration', topic: 'sketching', name: 'Kala Ghoda Sketch Walk', heading: 'Draw the heritage precinct', tags: ['sketching', 'heritage', 'art'], desc: 'A slow walk through Kala Ghoda, stopping to sketch the buildings. Any skill level. Bring a pencil and a notebook.', venue: 'Kala Ghoda Art Precinct', at: [18.9281, 72.8317], day: 4, spots: 15, going: 7 },
  { key: 'boardGames', host: 'karan', cat: 'gaming', act: 'board-games', topic: 'boardgames', name: 'Board Game Night — Catan & Codenames', heading: 'Strategy games and snacks', tags: ['board-games', 'catan', 'indoor'], desc: 'Catan, Codenames, Splendor and more. Snacks shared. New players taught the rules.', venue: 'The Game Room, Lower Parel', at: [18.9986, 72.8303], day: 2, spots: 12, going: 8, paid: 3600 },
  { key: 'openMic', host: 'farhan', cat: 'music', act: 'open-mic', topic: 'openmic', name: 'Acoustic Open Mic — Andheri', heading: '5-minute slots, acoustic only', tags: ['open-mic', 'acoustic', 'music'], desc: 'Bring a song, a poem or just yourself. 5-minute slots, sign-ups at the door. Audience very welcome.', venue: 'Bombay Adda, Andheri West', at: [19.1364, 72.8296], day: 5, spots: 40, going: 11 },
  { key: 'founderChai', host: 'nikhil', cat: 'gatherings', act: 'networking', topic: 'networking', name: 'Sunday Founders Circle', heading: 'Startups, product and honest talk', tags: ['networking', 'startups', 'founders'], desc: 'Founders, builders and the startup-curious. No pitches — short demos, honest conversation and introductions.', venue: 'Kala Ghoda Cafe', at: [18.9293, 72.8318], day: 6, spots: 14, going: 8 },
  { key: 'ovalCricket', host: 'rohan', cat: 'sports', act: 'cricket', topic: 'cricket', name: 'Oval Maidan Weekend Cricket', heading: 'Leather-ball 20 overs', tags: ['cricket', 'leather-ball', 'weekend'], desc: 'Leather-ball 20-over match on the Oval. Ground and ball cost split. Kit available for those without.', venue: 'Oval Maidan', at: [18.9298, 72.8277], day: 3, spots: 22, going: 12, paid: 4400 },
  { key: 'sgnpHike', host: 'sneha', cat: 'outdoors', act: 'hiking', topic: 'hiking', name: 'Sanjay Gandhi National Park Morning Hike', heading: 'Kanheri caves trail, 8 km', tags: ['hiking', 'nature', 'morning'], desc: 'Kanheri caves trail. Moderate, about 8 km round trip. Carry water and an entry ticket.', venue: 'SGNP Main Gate, Borivali', at: [19.2147, 72.9106], day: 7, spots: 20, going: 9 },
  { key: 'streetFood', host: 'ananya', cat: 'food-and-drink', act: 'food-tour', topic: 'dining', name: 'Colaba Street Food Trail', heading: '8 stalls, 3 hours', tags: ['food', 'street-food', 'evening'], desc: 'Baida roti, kebabs, falooda and more. Everyone pays for what they eat. Come hungry.', venue: 'Colaba Causeway', at: [18.9067, 72.8147], day: 4, spots: 12, going: 7 },
  { key: 'rooftopYoga', host: 'meera', cat: 'sports', act: 'yoga', topic: 'yoga', name: 'Worli Rooftop Sunrise Yoga', heading: 'Hatha flow with a sea view', tags: ['yoga', 'sunrise', 'wellness'], desc: 'One hour of gentle hatha flow on a Worli rooftop. Bring a mat if you have one; spares available.', venue: 'Worli Sea Face', at: [19.0176, 72.8174], day: 1, spots: 25, going: 10 },
  { key: 'parkChess', host: 'pooja', cat: 'sports', act: 'chess', topic: 'boardgames', name: 'Chess in the Park — Shivaji Park', heading: 'Casual games and blitz', tags: ['chess', 'outdoor', 'casual'], desc: 'Boards provided. Casual games, then a quick blitz round for whoever is up for it.', venue: 'Shivaji Park', at: [19.027, 72.8383], day: 5, spots: 16, going: 6 },
];

// ─── Chats ──────────────────────────────────────────────────────────────────
// [speaker, text]. `a` and `b` are the two people.
const DMS = [
  { a: 'riya', b: 'arjun', lines: [
    ['b', 'Hey Riya! Saw you were at the Sunday cricket'], ['a', 'Haha yes, got out first ball 😅'], ['b', 'Happens to the best of us'],
    ['b', 'We are playing football at Juhu tomorrow evening, want to come?'], ['a', 'I have never played on sand'], ['b', 'Nobody is good on sand, that is the fun part'],
    ['a', 'Okay fine, I am in! What time?'], ['b', '6:30. I will send you the hotspot link'], ['a', 'Perfect 🙌'] ] },
  { a: 'riya', b: 'priya', lines: [
    ['b', 'Riya! Are you joining the sketch walk this Saturday?'], ['a', 'I want to but I can barely draw a straight line'], ['b', 'That is literally everyone on day one 😂'],
    ['b', 'Just bring a notebook and a pencil'], ['a', 'Okay convinced. Kala Ghoda at 8?'], ['b', 'Yes! We start at the Jehangir art gallery steps'], ['a', 'See you there ✏️'] ] },
  { a: 'riya', b: 'nikhil', lines: [
    ['b', 'Loved your post on the design system. Are you at Techverse?'], ['a', 'Yes! Product design there'], ['b', 'We are hiring a design lead at Swiggy, would love to chat sometime'],
    ['a', 'Thank you! Happy to grab a coffee'], ['b', 'Come to the founders circle on Sunday, easier to talk there'], ['a', 'Sounds good, I will request to join 🙌'] ] },
  { a: 'riya', b: 'meera', lines: [
    ['a', 'Hi Meera, is the rooftop yoga okay for absolute beginners?'], ['b', 'Totally! Half the group started last month'], ['a', 'Do I need a mat?'],
    ['b', 'Bring one if you have it, else we have spares'], ['a', 'Great, see you at 6 then 🧘‍♀️'], ['b', 'Come 10 minutes early, the sunrise is the best part'] ] },
  { a: 'rahul', b: 'rohan', lines: [
    ['b', 'Rahul bhai, Oval match this weekend. You opening?'], ['a', 'Obviously 😎'], ['b', 'Need one more bowler though'],
    ['a', 'Ask Siddharth, he bowls decent medium pace'], ['b', 'Good call. Payment link is in the hotspot, ₹200 each'], ['a', 'Paid ✅'] ] },
  { a: 'rahul', b: 'karan', lines: [
    ['b', 'Board game night Saturday. You coming?'], ['a', 'Only if you promise not to hoard all the sheep in Catan'], ['b', 'No promises 🐑'], ['a', 'Haha fine, I am in'] ] },
];

const GROUPS = [
  { name: 'Sunday Cricket Crew', by: 'riya', members: ['rahul', 'rohan', 'arjun', 'siddharth', 'vikram', 'pooja'], cat: 'sports', desc: 'Weekend cricket in Mumbai. Matches, nets and post-game breakfast.', lines: [
    ['rohan', 'Oval this Sunday, 7 am sharp. Who is confirmed?'], ['rahul', 'In'], ['arjun', 'In, bringing my kit'], ['siddharth', 'In! Can someone share a bat?'],
    ['riya', 'I have two, will bring both'], ['vikram', 'Might be 15 mins late, running first 🏃'], ['rohan', 'Classic Vikram 😂'], ['pooja', 'Can I come and watch? Will bring snacks'], ['riya', 'Snacks = automatic entry 🙌'] ] },
  { name: 'Mumbai Board Gamers', by: 'karan', members: ['dev', 'rahul', 'pooja', 'isha', 'riya'], cat: 'gaming', desc: 'Catan, Codenames, chess and more. Weekly game nights.', lines: [
    ['karan', 'Saturday is confirmed at The Game Room, 7 pm'], ['dev', 'Bringing Splendor and Ticket to Ride'], ['isha', 'I have never played Catan, will someone teach me?'],
    ['karan', 'Of course, we teach every week'], ['pooja', 'I will come after my shift, around 8'], ['rahul', 'Karan please share the sheep this time'], ['karan', 'Never 🐑'] ] },
];

const HOTSPOT_CHAT = {
  juhuFootball: [['arjun', 'Hey everyone! Meet near the Juhu Hotel side entrance'], ['vikram', 'Got it 👍'], ['rohan', 'Should we bring a ball?'], ['arjun', 'I have two, we are covered'], ['pooja', 'See you all at 6:30 ⚽']],
  openMic: [['farhan', 'Sign-ups start at 7:30 at the door. First come first served!'], ['isha', 'Can I do two songs?'], ['farhan', 'If slots are left at the end, yes 🎸'], ['priya', 'Coming to watch, so excited']],
};

// ─── Admin queues ───────────────────────────────────────────────────────────
const POST_REPORTS = [
  { post: ['dev', 0], by: ['karan', 'isha'], reason: 'spam', note: 'Looks like the same promo posted in several places.' },
  { post: ['arjun', 1], by: ['tanvi'], reason: 'harassment', note: 'Some comments on this got personal.' },
];
const HOTSPOT_REPORTS = [
  { hotspot: 'boardGames', by: 'dev', reason: 'payment_problem', note: 'Was charged but my seat still shows as pending.' },
  { hotspot: 'sgnpHike', by: 'tanvi', reason: 'misleading_details', note: 'Distance says 8 km but the route looks much longer.' },
  { hotspot: 'streetFood', by: 'karan', reason: 'other', note: 'Meeting point is not clear in the description.' },
];
const TICKETS = [
  { by: 'arjun', body: { kind: 'email', topic: 'refunds_cancellations', message: 'A hotspot I paid for was cancelled two days ago and I have not received my refund yet. Can you check?' } },
  { by: 'isha', body: { kind: 'email', topic: 'payments', message: 'Payment went through on UPI but the app still shows my seat as reserved, not confirmed.' } },
  { by: 'sneha', body: { kind: 'email', topic: 'account', message: 'I submitted my Aadhaar for verification three days ago. How long does the review usually take?' } },
  { by: 'dev', body: { kind: 'report', category: 'app_broken', message: 'The map screen goes blank when I zoom out too far on Android 14.' } },
  { by: 'tanvi', body: { kind: 'email', topic: 'hotspots', message: 'How do I transfer hosting of my hotspot to a friend?' } },
];
const KYC_BY = ['vikram', 'aditya', 'meera', 'sneha', 'farhan'];

// ─── Accounts ───────────────────────────────────────────────────────────────
const account = async (email) => {
  const reg = await call('POST', '/auth/register', { body: { email, password: PASSWORD }, raw: true });
  if (reg.status === 202) {
    const d = reg.json?.data ?? {};
    const code = d.devCode ?? d.otp ?? d.code;
    if (!code) fail(`Registered ${email} but no OTP came back. Set OTP_DEBUG_EXPOSE=true in auth-service.`);
    await call('POST', '/auth/otp/verify', { body: { email, purpose: 'register', code } });
  }
  const signedIn = await call('POST', '/auth/login', { body: { email, password: PASSWORD }, raw: true });
  if (signedIn.status < 300) {
    const d = signedIn.json?.data ?? {};
    return { email, token: d.accessToken ?? d.tokens?.accessToken, userId: d.user?.id ?? d.user?._id ?? d.userId };
  }
  if (signedIn.status === 429) fail(`Sign-in for ${email} was rate limited (429). Wait a minute and re-run.`);
  fail(`POST /auth/login ${email} → ${signedIn.status}: ${signedIn.json?.message ?? ''}`);
  return null;
};

const fillProfile = async (p, catIds) => {
  const [lat, lng] = AREAS[p.area];
  await call('PATCH', '/users/me/profile', {
    token: p.token,
    body: { fullName: p.name, username: p.user, bio: p.bio, location: { city: 'Mumbai', country: 'IN', lat, lng, source: 'manual' } },
  });
  await call('PUT', '/users/me/professional', { token: p.token, body: { jobTitle: p.job, company: p.co, skills: p.skills, experienceBand: '3-5' } });
  await call('PUT', '/users/me/interests', { token: p.token, body: { interests: p.cats.map((c) => catIds[c]).filter(Boolean) } });
  await call('PATCH', '/users/me/privacy', { token: p.token, body: { visibility: 'public', discoverableNearby: true, showLocation: true } });
  await upload(p.token, '/users/me/avatar', 'file', [avatarFile(p.avatar)]);
};

// ─── Clearing the previous run ──────────────────────────────────────────────
const clearPrevious = async (prev, who) => {
  if (!prev) return;
  let n = 0;
  for (const [key, ids] of Object.entries(prev.posts ?? {})) {
    for (const id of ids) if ((await call('DELETE', `/posts/${id}`, { token: who[key]?.token, raw: true })).status < 300) n += 1;
  }
  for (const [key, list] of Object.entries(prev.hotspots ?? {})) {
    const token = who[list.host]?.token;
    if (!token) continue;
    await call('POST', `/hotspots/${list.id}/cancel`, { token, body: { notify: false }, raw: true });
    if ((await call('DELETE', `/hotspots/${list.id}/permanent`, { token, raw: true })).status < 300) n += 1;
    void key;
  }
  for (const g of prev.groups ?? []) {
    if ((await call('DELETE', `/groups/${g.id}`, { token: who[g.by]?.token, raw: true })).status < 300) n += 1;
  }
  for (const p of PEOPLE) {
    const s = await call('GET', '/stories/me', { token: who[p.key].token, raw: true });
    const stories = s.json?.data?.stories ?? s.json?.data ?? [];
    for (const st of Array.isArray(stories) ? stories : []) {
      if ((await call('DELETE', `/stories/${st.id ?? st._id}`, { token: who[p.key].token, raw: true })).status < 300) n += 1;
    }
  }
  if (n) log(`       cleared ${n} item(s) from the previous run`);
  await clearHotspotChats(Object.values(prev.hotspots ?? {}).map((h) => h.id));
};

// Deleting a hotspot leaves its chat group behind and no endpoint removes it
// (same as seedDemo.mjs). Narrow: only groups of hotspots this script recorded.
const clearHotspotChats = async (hotspotIds) => {
  if (!hotspotIds.length) return;
  const sv = path.join(ROOT, 'services', 'chat-service');
  let conn;
  try {
    const mongoose = createRequire(path.join(sv, 'package.json'))('mongoose');
    const uri = fs.readFileSync(path.join(sv, '.env'), 'utf8').match(/^MONGO_URI=(.*)$/m)[1].trim().replace(/^["']|["']$/g, '');
    conn = await mongoose.createConnection(uri).asPromise();
  } catch (e) {
    log(`       ! hotspot chat cleanup skipped: ${e.message}`);
    return;
  }
  try {
    const ids = (await conn.collection('conversations').find({ hotspotId: { $in: hotspotIds } }, { projection: { _id: 1 } }).toArray()).map((c) => c._id);
    if (!ids.length) return;
    const msgIds = (await conn.collection('messages').find({ conversationId: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map((m) => m._id);
    await conn.collection('attachments').deleteMany({ messageId: { $in: msgIds } });
    for (const c of ['members', 'messages', 'topics', 'scheduleds', 'groupinvites', 'groupjoinrequests', 'calls', 'callreminders', 'reports']) {
      await conn.collection(c).deleteMany({ conversationId: { $in: ids } });
    }
    await conn.collection('conversations').deleteMany({ _id: { $in: ids } });
    log(`       cleared ${ids.length} hotspot chat(s) from the previous run`);
  } finally {
    await conn.close();
  }
};

const inDays = (d, hourUtc) => {
  const start = new Date(Date.now() + d * 864e5);
  start.setUTCHours(hourUtc, 0, 0, 0);
  const end = new Date(start.getTime() + 2 * 36e5);
  const clock = (x) => `${String(x.getUTCHours()).padStart(2, '0')}:${String(x.getUTCMinutes()).padStart(2, '0')}`;
  return { date: start.toISOString().slice(0, 10), startTime: clock(start), endTime: clock(end), timezone: 'UTC' };
};

const send = (token, conversationId, text) =>
  soft('POST', `/conversations/${conversationId}/messages`, { token, body: { text, clientMessageId: `showcase-${conversationId}-${text.length}-${text.slice(0, 20)}` } });

// ─── Run ────────────────────────────────────────────────────────────────────
const run = async () => {
  log('\n  Building the showcase through ' + GW + '\n');
  if ((await call('GET', '/health', { raw: true })).status !== 200) fail('Stack not answering. Start it with `npm run dev`.');

  const demo = readJson(DEMO_FIXTURES);
  if (!demo?.accounts) fail('tools/fixtures.json missing. Run `npm run seed:demo` first.');
  const prev = readJson(FIXTURES);

  log('  1/9  accounts');
  const who = {};
  for (const [role, key] of [['host', 'riya'], ['guest', 'rahul'], ['other', 'kavya']]) {
    const a = await account(demo.accounts[role].email);
    who[key] = { key, name: demo.accounts[role].name, ...a };
  }
  for (const p of PEOPLE) {
    const a = await account(`showcase.${p.key}@chum.test`);
    Object.assign(p, a);
    who[p.key] = p;
  }

  const cats = await call('GET', '/catalog/interest-categories', { token: who.riya.token });
  const catList = cats.categories ?? cats;
  const catIds = Object.fromEntries(catList.map((c) => [c.slug, c.id]));
  const activities = {};
  for (const c of catList) {
    const r = await call('GET', `/catalog/interests?categoryId=${c.id}`, { token: who.riya.token });
    const list = r.interests ?? (r.categories ?? []).flatMap((x) => x.interests ?? []) ?? r;
    for (const i of list) activities[i.slug] = { categoryId: c.id, activityId: i.id };
  }

  log('  2/9  profiles');
  for (const p of PEOPLE) await fillProfile(p, catIds);
  log(`       ${PEOPLE.length} people, ${PEOPLE.map((p) => p.name.split(' ')[0]).join(', ')}`);

  await clearPrevious(prev, who);

  log('  3/9  connections');
  // Everyone public, so a connect links straight away. Riya and Rahul are
  // connected to most people so their feed, stories and chats are full.
  const keys = PEOPLE.map((p) => p.key);
  const pairs = new Set();
  const link = (a, b) => pairs.add([a, b].sort().join('|'));
  const isCreator = (k) => who[k]?.explore === true;
  for (const k of keys) {
    if (!isCreator(k)) {
      link('riya', k);
      if (rand() < 0.6) link('rahul', k);
    }
    for (const o of sample(keys.filter((x) => x !== k), 4)) link(k, o);
  }
  // Chats need both sides connected: otherwise a DM is a request and a group
  // member is only invited.
  for (const dm of DMS) link(dm.a, dm.b);
  for (const g of GROUPS) for (const m of g.members) link(g.by, m);
  const linkedTo = (a, b) => pairs.has([a, b].sort().join('|'));
  let linked = 0;
  for (const pair of pairs) {
    const [a, b] = pair.split('|');
    const r = await call('POST', `/users/${who[b].userId}/connect`, { token: who[a].token, raw: true });
    if (r.status < 300 || r.status === 409) linked += 1;
  }
  // Kavya is private: these become requests waiting in her inbox.
  for (const k of ['arjun', 'priya', 'isha']) {
    await call('POST', `/users/${who.kavya.userId}/connect`, { token: who[k].token, raw: true });
  }
  log(`       ${linked} connections, 3 requests waiting for Kavya`);

  log('  4/9  posts, likes and comments');
  const madePosts = {};
  const postList = [];
  for (const p of PEOPLE) {
    madePosts[p.key] = [];
    for (const spec of POSTS[p.key] ?? []) {
      const extra = { body: spec.body, visibility: 'public', categoryId: catIds[spec.cat] };
      if (spec.at) {
        const [lat, lng] = AREAS[p.area];
        Object.assign(extra, { locationName: `${spec.at}, Mumbai`, lat, lng });
      }
      let post;
      if (spec.reel || spec.video) {
        const clip = spec.reel ? media.reel(spec.reel) : media.video(spec.video);
        post = clip ? await upload(p.token, '/posts', 'media', [clip], extra) : null;
      } else if (spec.topic) {
        post = await upload(p.token, '/posts', 'media', Array.from({ length: spec.photos ?? 1 }, () => photoFile(spec.topic)), extra);
      } else {
        post = await soft('POST', '/posts', { token: p.token, body: extra });
      }
      if (post?.id) {
        madePosts[p.key].push(post.id);
        postList.push({ id: post.id, author: p.key });
      }
    }
  }
  const everyone = ['riya', 'rahul', ...keys];
  let likes = 0;
  let comments = 0;
  for (const post of postList) {
    // Creators' reels stay unliked by the demo accounts, so Explore looks fresh to them.
    const crowd = everyone.filter((k) => k !== post.author && !(who[post.author].explore && (k === 'riya' || k === 'rahul')));
    for (const k of sample(crowd, between(6, 15))) {
      await soft('POST', `/posts/${post.id}/view`, { token: who[k].token });
      if (await soft('POST', `/posts/${post.id}/like`, { token: who[k].token, body: { like: true } })) likes += 1;
    }
    for (const k of sample(crowd, between(1, 5))) {
      const c = await soft('POST', `/posts/${post.id}/comments`, { token: who[k].token, body: { body: pick(COMMENTS) } });
      if (!c) continue;
      comments += 1;
      const cid = c.id ?? c.comment?.id;
      if (cid && rand() < 0.4) {
        await soft('POST', `/posts/${post.id}/comments`, { token: who[post.author].token, body: { body: pick(REPLIES), parentId: cid } });
        comments += 1;
      }
      if (cid && rand() < 0.5) await soft('POST', `/comments/${cid}/like`, { token: who[post.author].token, body: { like: true } });
    }
    if (rand() < 0.3) await soft('POST', `/posts/${post.id}/save`, { token: who.riya.token, body: { save: true } });
  }
  // The seedDemo posts had no category, so a new account never saw them.
  for (const [role, ids] of Object.entries(demo.content?.posts ?? {})) {
    if (role === 'other') continue;
    for (const id of ids) await call('PATCH', `/posts/${id}`, { token: who[role === 'host' ? 'riya' : 'rahul'].token, body: { categoryId: catIds.sports }, raw: true });
  }
  log(`       ${postList.length} posts, ${likes} likes, ${comments} comments`);

  // Older QA and test accounts (placeholder clips, "[qa] … post") crowd the
  // demo accounts' Explore, Posts tab and story row. Mute them for Riya, Rahul
  // and Kavya only: private to those three, nobody else's data changes, and
  // DELETE /posts/muted/:id undoes it.
  const known = new Set([...Object.values(who).map((p) => String(p.userId))]);
  let muted = 0;
  for (const k of ['riya', 'rahul', 'kavya']) {
    const authors = new Set();
    for (const url of ['/posts/explore?limit=50', '/posts/explore?limit=50&sort=recent', '/posts?limit=50', '/stories/feed']) {
      const r = await call('GET', url, { token: who[k].token, raw: true });
      const d = r.json?.data;
      const items = Array.isArray(d) ? d : d?.items ?? d?.posts ?? d?.rings ?? [];
      for (const it of items) {
        const id = it.author?.id ?? it.author?.userId ?? it.authorId;
        if (id && !known.has(String(id))) authors.add(String(id));
      }
    }
    for (const id of authors) if ((await call('POST', `/posts/muted/${id}`, { token: who[k].token, raw: true })).status < 300) muted += 1;
  }
  log(`       ${muted} older test account(s) muted for Riya, Rahul and Kavya`);

  log('  5/9  stories');
  const storyPool = [['running', 'video'], ['cricket', 'video'], ['yoga', 'video'], ['street', 'video'], ['sunset', 'photo'], ['workspace', 'video'], ['cricket', 'photo']];
  const captions = ['Morning run ☀️', 'Game day 🏏', 'Sunrise flow 🧘‍♀️', 'On my way 🚕', 'Golden hour 🌅', 'Deep work mode 💻', 'Nets 🏏'];
  let stories = 0;
  for (const [i, k] of ['vikram', 'rohan', 'meera', 'arjun', 'ananya', 'aditya', 'siddharth'].entries()) {
    const [topic, kind] = storyPool[i];
    const file = media.story(topic, kind, i) ?? [photoPng(i, { tall: true }), 'story.png'];
    const made = await upload(who[k].token, '/stories', 'file', [file], { caption: captions[i] });
    if (!made) continue;
    stories += 1;
    const sid = made.id ?? made.story?.id;
    if (sid) for (const v of sample(everyone.filter((x) => x !== k && linkedTo(x, k)), 5)) {
      await soft('POST', `/stories/${sid}/view`, { token: who[v].token });
      if (rand() < 0.5) await soft('POST', `/stories/${sid}/like`, { token: who[v].token, body: { like: true } });
    }
  }
  log(`       ${stories} stories`);

  log('  6/9  hotspots, attendees and payments');
  const madeHotspots = {};
  let attendees = 0;
  let paidCount = 0;
  for (const h of HOTSPOTS) {
    const cat = activities[h.act];
    if (!cat) { log(`       ! no activity "${h.act}" in the catalog, skipped ${h.name}`); continue; }
    const host = who[h.host];
    const reqs = await call('GET', `/catalog/requirements?activityId=${cat.activityId}`, { token: host.token, raw: true });
    const requirementIds = (Array.isArray(reqs.json?.data) ? reqs.json.data : []).slice(0, 4).map((r) => r.id);
    const made = await soft('POST', '/hotspots', {
      token: host.token,
      body: {
        ...(requirementIds.length ? { requirementIds } : {}),
        name: h.name, heading: h.heading, tags: h.tags, description: h.desc,
        categoryId: cat.categoryId, activityId: cat.activityId,
        ...inDays(h.day, between(1, 13)),
        maxSpots: h.spots,
        location: { name: h.venue, city: 'Mumbai', lat: h.at[0], lng: h.at[1], locationType: 'public_place' },
        pricing: h.paid ? { mode: 'paid', totalCost: h.paid, currency: 'INR' } : { mode: 'free' },
      },
    });
    if (!made?.id) continue;
    madeHotspots[h.key] = { id: made.id, name: h.name, host: h.host };
    await upload(host.token, `/hotspots/${made.id}/cover`, 'file', [photoFile(h.topic)]);

    // Riya and Rahul go to some, so their Joined lists are full too.
    const pool = everyone.filter((k) => k !== h.host);
    // Whoever talks in the hotspot chat has to be going, so they go first.
    const speakers = [...new Set((HOTSPOT_CHAT[h.key] ?? []).map(([k]) => k).filter((k) => k !== h.host))];
    const going = [...speakers, ...sample(pool.filter((k) => !speakers.includes(k)), Math.max(0, h.going - speakers.length))];
    if (['juhuFootball', 'sketchWalk', 'founderChai', 'rooftopYoga'].includes(h.key) && !going.includes('riya')) going[speakers.length] = 'riya';
    if (['ovalCricket', 'boardGames'].includes(h.key) && !going.includes('rahul')) going[speakers.length + 1] = 'rahul';
    const waiting = sample(pool.filter((k) => !going.includes(k)), 2);

    for (const k of going) {
      const req = await soft('POST', `/hotspots/${made.id}/requests`, { token: who[k].token, body: { message: pick(['Count me in!', 'See you there', 'Excited for this 🙌', 'First time, hope that is okay']) } });
      if (!req?.requestId) continue;
      if (!(await soft('POST', `/hotspots/requests/${req.requestId}/approve`, { token: host.token }))) continue;
      attendees += 1;
      // Paid: most settle up (cash fallback, no gateway keys in dev); one stays held.
      if (h.paid && k !== going[going.length - 1]) {
        if (await soft('PATCH', `/hotspots/${made.id}/attendees/${who[k].userId}/payment`, { token: host.token, body: { status: 'paid', reference: pick(['UPI', 'Cash at venue', 'GPay']) } })) paidCount += 1;
      }
    }
    for (const k of waiting) await soft('POST', `/hotspots/${made.id}/requests`, { token: who[k].token, body: { message: 'Is there still space?' } });
  }
  log(`       ${Object.keys(madeHotspots).length} hotspots, ${attendees} attendees, ${paidCount} payments`);

  log('  7/9  chats');
  let messages = 0;
  for (const dm of DMS) {
    const conv = await soft('POST', '/conversations/direct', { token: who[dm.a].token, body: { userId: who[dm.b].userId } });
    const cid = conv?.id ?? conv?._id;
    if (!cid) continue;
    // Accounts survive re-runs and so do their DMs: only fill an empty thread.
    const existing = await call('GET', `/conversations/${cid}/messages?limit=5`, { token: who[dm.a].token, raw: true });
    const had = existing.json?.data?.messages ?? existing.json?.data?.items ?? existing.json?.data ?? [];
    if (Array.isArray(had) && had.length >= 3) continue;
    // A thread left as a message request by an earlier run: accept it first.
    await call('POST', `/conversations/${cid}/accept`, { token: who[dm.b].token, raw: true });
    await call('POST', `/conversations/${cid}/accept`, { token: who[dm.a].token, raw: true });
    for (const [speaker, text] of dm.lines) if (await send(who[dm[speaker]].token, cid, text)) messages += 1;
  }
  const madeGroups = [];
  for (const g of GROUPS) {
    const made = await soft('POST', '/groups', {
      token: who[g.by].token,
      body: { name: g.name, description: g.desc, groupType: 'private', category: g.cat, memberIds: g.members.map((k) => who[k].userId) },
    });
    const gid = made?.id ?? made?._id ?? made?.conversationId ?? made?.group?.id;
    if (!gid) continue;
    madeGroups.push({ id: gid, by: g.by, name: g.name });
    for (const [speaker, text] of g.lines) if (await send(who[speaker].token, gid, text)) messages += 1;
  }
  for (const [key, lines] of Object.entries(HOTSPOT_CHAT)) {
    const h = madeHotspots[key];
    if (!h) continue;
    const chat = await soft('GET', `/chat/hotspots/${h.id}`, { token: who[h.host].token });
    const cid = chat?.id ?? chat?._id ?? chat?.conversationId ?? chat?.conversation?.id;
    if (!cid) continue;
    for (const [speaker, text] of lines) if (await send(who[speaker].token, cid, text)) messages += 1;
  }
  log(`       ${DMS.length} direct chats, ${madeGroups.length} groups, ${messages} messages`);

  log('  8/9  admin queues — reports, KYC, support');
  let reports = 0;
  for (const r of POST_REPORTS) {
    const id = madePosts[r.post[0]]?.[r.post[1]];
    if (!id) continue;
    for (const k of r.by) if (await soft('POST', `/posts/${id}/report`, { token: who[k].token, body: { reason: r.reason, note: r.note } })) reports += 1;
  }
  for (const r of HOTSPOT_REPORTS) {
    const h = madeHotspots[r.hotspot];
    if (h && await soft('POST', `/hotspots/${h.id}/report`, { token: who[r.by].token, body: { reason: r.reason, note: r.note } })) reports += 1;
  }
  // A sample image, plainly not a real document.
  let kyc = 0;
  for (const [i, k] of KYC_BY.entries()) {
    const front = [makePng(640, 400, [40 + i * 30, 90, 160], [20, 40, 90]), 'aadhaar-front-sample.png'];
    const back = [makePng(640, 400, [20, 40, 90], [40 + i * 30, 90, 160]), 'aadhaar-back-sample.png'];
    const form = new FormData();
    for (const [field, [bytes, name]] of [['front', front], ['back', back]]) form.append(field, new Blob([bytes], { type: 'image/png' }), name);
    form.append('countryCode', 'IN');
    form.append('documentType', 'aadhaar');
    const res = await fetch(GW + '/users/me/kyc/document', { method: 'POST', headers: { authorization: `Bearer ${who[k].token}` }, body: form });
    if (res.ok || res.status === 409) kyc += 1;
  }
  let tickets = 0;
  if (!prev?.ticketsMade) {
    for (const t of TICKETS) if (await soft('POST', '/support/tickets', { token: who[t.by].token, body: t.body })) tickets += 1;
  }
  log(`       ${reports} reports, ${kyc} KYC submissions, ${tickets ? tickets + ' new support tickets' : 'support tickets already made'}`);

  log('  9/9  writing tools/showcase-fixtures.json');
  const fixtures = {
    generatedAt: new Date().toISOString(),
    baseUrl: GW,
    password: PASSWORD,
    accounts: Object.fromEntries(PEOPLE.map((p) => [p.key, { email: p.email, userId: p.userId, name: p.name, username: p.user }])),
    posts: madePosts,
    hotspots: madeHotspots,
    groups: madeGroups,
    ticketsMade: Boolean(prev?.ticketsMade || tickets),
    note: 'Stories expire after 24h — re-run on demo day.',
  };
  fs.writeFileSync(FIXTURES, JSON.stringify(fixtures, null, 2));

  log('\n  ─────────────────────────────────────────────────────────────');
  log('  Best accounts for the demo — password ' + PASSWORD);
  log(`    ${demo.accounts.host.email.padEnd(30)} Riya — full feed, stories, chats, joined hotspots`);
  log(`    ${demo.accounts.guest.email.padEnd(30)} Rahul`);
  log(`    showcase.<name>@chum.test        any of: ${keys.join(', ')}`);
  if (warnings) log(`\n  ${warnings} optional call(s) failed — see the ! lines above.`);
  log('  ─────────────────────────────────────────────────────────────\n');
};

run().catch((e) => fail(e.stack ?? e.message));
