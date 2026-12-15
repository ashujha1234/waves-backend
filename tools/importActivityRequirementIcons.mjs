/**
 * Copies the designer's "Activity Requirement Icons" drop (Imp Assets/) into
 * assets/activity-requirement-icons/, one folder per activity slug and one file
 * per requirement slug:
 *
 *   assets/activity-requirement-icons/football/shin-guards.svg
 *   assets/activity-requirement-icons/manifest.json
 *
 *   node tools/importActivityRequirementIcons.mjs
 *   node tools/importActivityRequirementIcons.mjs "D:/path/to/Activity Requirement Icons"
 *
 * Why a normalised copy instead of reading the drop directly: the drop is shaped
 * by how the designer exported it, not by anything the backend can key on.
 * Folder names are display names ("Twnnis", "Hackathons", "AI_ML"), a label with
 * a slash in it ("Meat/vegetables") was exported as a sub-folder, Gatherings came
 * as zips, and 82 files are named "image 94 [Vectorized].svg". The table below is
 * the one place that untangles all of that, and the output is a folder the seed
 * can read by name alone.
 *
 * **The file name is the label.** Every icon keeps the designer's wording, with
 * only the first letter capitalised. "(optional)", "(if needed)",
 * "(if applicable)" and "(preferred)" become `optional: true` and are dropped
 * from the label, the same rule seed.js has always used.
 *
 * The exceptions are the files whose names say nothing ("image 94
 * [Vectorized]", "Frame 1"). Their labels were read off the artwork and the
 * designer's earlier written list — see UNNAMED below.
 *
 * Re-runnable: the output folder is rebuilt from scratch each time.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.resolve(process.argv[2] || path.join(ROOT, 'Imp Assets', 'Activity Requirement Icons'));
const TARGET = path.join(ROOT, 'assets', 'activity-requirement-icons');

/** Designer folder -> Interest slug in user-service. Folders not listed are skipped. */
const ACTIVITY_SLUGS = {
  // Sports Activities
  Archery: 'archery',
  Athletics: 'athletics',
  Badminton: 'badminton',
  Baseball: 'baseball',
  Basketball: 'basketball',
  Boxing: 'boxing',
  Carrom: 'carrom',
  Chess: 'chess',
  Cricket: 'cricket',
  Cycling: 'cycling',
  Discus: 'discus',
  Dodgeball: 'dodgeball',
  Fencing: 'fencing',
  Football: 'football',
  Frisbee: 'frisbee',
  Golf: 'golf',
  Gymnastics: 'gymnastics',
  HandBall: 'handball',
  Highjump: 'high-jump',
  Hockey: 'hockey',
  Javelin: 'javelin',
  Kabaddi: 'kabaddi',
  'Kho Kho': 'kho-kho',
  Lacrosse: 'lacrosse',
  'Long Jump': 'long-jump',
  'Martial Arts': 'martial-arts',
  Polo: 'polo',
  Rowing: 'rowing',
  Rugby: 'rugby',
  Running: 'running',
  Shooting: 'shooting',
  Shotput: 'shot-put',
  Skateboarding: 'skateboarding',
  Skating: 'skating',
  Snooker: 'snooker',
  Softball: 'softball',
  Squash: 'squash',
  Swimming: 'swimming',
  'Table tennis': 'table-tennis',
  'Tug of war': 'tug-of-war',
  Twnnis: 'tennis',
  Volleyball: 'volleyball',
  Wrestling: 'wrestling',
  // Music Activities
  'Band Practice': 'band-practice',
  Classical: 'classical',
  Concerts: 'concerts',
  'DJ Night': 'dj-night',
  'Jam Sessions': 'jam-session',
  Karaoke: 'karaoke',
  'Open Mic': 'open-mic',
  Production: 'production',
  Singing: 'singing',
  // Tech Activities ("Blockchain Design" matches no activity and is skipped)
  AI_ML: 'ai-ml',
  Blockchain: 'blockchain',
  Coding: 'coding',
  Design: 'design',
  Hackathons: 'hackathon',
  'Mobile Dev': 'mobile-dev',
  Robotics: 'robotics',
  'Web Dev': 'web-dev',
  // Gathering Activities (zips). Game Dev is filed under Tech in user-service.
  'Art Class': 'art-class',
  'Book Club': 'book-club',
  'Game Dev': 'gaming-dev',
  'Game Night': 'game-night',
  'Movie Night': 'movie-night',
  Networking: 'networking',
  Photography: 'photography',
  Potluck: 'potluck',
  Volunteering: 'volunteering',
  // Food and Drinking Activities
  BBQ: 'bbq',
  Baking: 'baking',
  'Coffee Meet': 'coffee-meet',
  'Cooking Class': 'cooking-class',
  'Food Tour': 'food-tour',
  'Wine Tasting': 'wine-tasting',
  // Outdoor Activities
  Camping: 'camping',
  Fishing: 'fishing',
  Hiking: 'hiking',
  Kayaking: 'kayaking',
  'Rock Climbing': 'rock-climbing',
  Surfing: 'surfing',
  // Gaming Activities
  'Board Games': 'board-games',
  'Card Games': 'card-games',
  Console: 'console',
  'PC Gaming': 'pc-gaming',
  'Retro Gaming': 'retro-gaming',
  'VR Gaming': 'vr-gaming',
};

/**
 * Labels for files whose names carry none, read off the artwork. Wording comes
 * from the designer's earlier "Equipment Requirements for All Activities" list
 * wherever the picture matches a line of it.
 */
const UNNAMED = {
  athletics: { 'image 90': 'Track shoes', 'image 91': 'Athletic uniform', 'image 92': 'Starting blocks (for sprints)' },
  carrom: { 'image 165': 'Carrom board', 'image 166': 'Queen piece', 'image 167': 'Striker', 'image 168': 'Carrom men (coins)' },
  chess: { 'Frame 1': 'Strategic thinking', 'image 169': 'Chess board', 'image 170': 'Chess clock', 'image 172': 'Chess pieces' },
  cycling: { 'image 118': 'Bicycle', 'image 119': 'Lights/reflectors', 'image 120': 'Cycling shoes', 'image 121': 'Helmet' },
  discus: { 'image 110': 'Discus', 'image 111': 'Throwing technique', 'image 112': 'Athletic shoes', 'image 113': 'Throwing circle' },
  dodgeball: { 'image 153': 'Dodgeballs', 'image 154': 'Jersey/team attire', 'image 155': 'Reflexes & agility', 'image 156': 'Athletic shoes' },
  frisbee: { 'image 157': 'Frisbee disc', 'image 158': 'Jersey', 'image 159': 'Throwing accuracy', 'image 160': 'Athletic shoes' },
  golf: { 'image 137': 'Golf clubs (set)', 'image 138': 'Golf attire', 'image 139': 'Golf bag', 'image 140': 'Golf balls' },
  'high-jump': { 'image 102': 'High jump shoes', 'image 103': 'High jump bar', 'image 104': 'Mat/landing area', 'image 105': 'Explosive power' },
  javelin: { 'image 114': 'Javelin', 'image 115': 'Arm strength', 'image 116': 'Throwing shoes', 'image 117': 'Throwing runway' },
  lacrosse: { 'image 149': 'Lacrosse stick', 'image 150': 'Jersey', 'image 151': 'Protective gear', 'image 152': 'Lacrosse ball' },
  'long-jump': { 'image 98': 'Long jump shoes', 'image 99': 'Runway', 'image 100': 'Sand pit', 'image 101': 'Leg strength' },
  polo: { 'image 145': 'Horse', 'image 146': 'Helmet', 'image 147': 'Polo ball', 'image 148': 'Polo stick' },
  rowing: { 'image 125': 'Rowing boat', 'image 126': 'Upper body strength', 'image 127': 'Water shoes', 'image 128': 'Rowing oars' },
  running: { 'image 94': 'Running shoes', 'image 95': 'Running attire', 'image 96': 'Water bottle', 'image 97': 'Running app/tracker' },
  'shot-put': { 'image 106': 'Shot put ball', 'image 107': 'Throwing circle', 'image 108': 'Throwing shoes', 'image 109': 'Upper body strength' },
  skateboarding: { 'image 133': 'Skateboard', 'image 134': 'Skateboard shoes', 'image 135': 'Protective pads', 'image 136': 'Helmet' },
  skating: { 'image 129': 'Ice skates', 'image 130': 'Gloves', 'image 131': 'Protective pads', 'image 132': 'Helmet' },
  snooker: { 'Frame 1': 'Chalk', 'image 173': 'Cue stick' },
  squash: { 'image 141': 'Squash racket', 'image 142': 'Eye protection', 'image 143': 'Court shoes', 'image 144': 'Squash ball' },
  swimming: { 'image 122': 'Swimsuit', 'image 123': 'Towel', 'image 124': 'Goggles' },
  'tug-of-war': { 'image 161': 'Rope', 'image 162': 'Team jersey', 'image 163': 'Team strength', 'image 164': 'Athletic shoes' },
};

/** Optional although the file name does not say so — carried over from the earlier list. */
const ALSO_OPTIONAL = { football: ['gloves'], handball: ['gloves'] };

const OPTIONAL_MARKER = /\s*\((optional|if needed|if applicable|preferred)\)\s*$/i;

const slugify = (value) =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const capitalise = (value) => value.charAt(0).toUpperCase() + value.slice(1);

// --- "[Vectorized]" icons ----------------------------------------------------
//
// 80 of the icons are not really vectors: a 512px PNG wrapped as an alpha
// <mask> over a solid rect. flutter_svg evaluates masks by luminance and ignores
// `mask-type:alpha`, so in the app they draw as empty tiles. They are flattened
// here into the PNG they mean — the rect's colour, with the embedded image's
// alpha — downscaled to OUTPUT_SIZE. Built-in zlib only, no image library.

const OUTPUT_SIZE = 128;

const readPng = (buffer) => {
  let offset = 8;
  let width;
  let height;
  let colourType;
  let bitDepth;
  let interlace;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  if (colourType !== 6 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported embedded PNG (colour type ${colourType}, depth ${bitDepth}, interlace ${interlace})`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, pixels };
};

const writePng = (width, height, rgba) => {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/** The PNG a masked "[Vectorized]" SVG draws, or null for a real vector. */
const flattenMaskedSvg = (svg) => {
  const embedded = svg.match(/xlink:href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/);
  if (!embedded || !svg.includes('<mask')) return null;
  const fill = svg.match(/<g mask="[^"]*">\s*<rect[^>]*fill="#([0-9A-Fa-f]{6})"/);
  if (!fill) throw new Error('Masked SVG without a solid fill');
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(fill[1].slice(i, i + 2), 16));

  const { width, height, pixels } = readPng(Buffer.from(embedded[1], 'base64'));
  const scale = width / OUTPUT_SIZE;
  if (width !== height || !Number.isInteger(scale)) {
    throw new Error(`Embedded PNG is ${width}x${height}, expected a square multiple of ${OUTPUT_SIZE}`);
  }

  // Box-filter the alpha; the colour is one solid value, so only alpha varies.
  const out = Buffer.alloc(OUTPUT_SIZE * OUTPUT_SIZE * 4);
  for (let y = 0; y < OUTPUT_SIZE; y += 1) {
    for (let x = 0; x < OUTPUT_SIZE; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          sum += pixels[((y * scale + dy) * width + x * scale + dx) * 4 + 3];
        }
      }
      const at = (y * OUTPUT_SIZE + x) * 4;
      out[at] = r;
      out[at + 1] = g;
      out[at + 2] = b;
      out[at + 3] = Math.round(sum / (scale * scale));
    }
  }
  return writePng(OUTPUT_SIZE, OUTPUT_SIZE, out);
};

const listSvgs = (dir) => {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.name === '__MACOSX') continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.name.toLowerCase().endsWith('.svg')) out.push(full);
    }
  };
  walk(dir);
  return out;
};

/** Every activity folder in the drop, zips unpacked into a temp dir first. */
const collectActivityDirs = () => {
  const dirs = [];
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-icons-'));
  for (const category of fs.readdirSync(SOURCE, { withFileTypes: true })) {
    if (!category.isDirectory()) continue;
    const categoryDir = path.join(SOURCE, category.name);
    for (const entry of fs.readdirSync(categoryDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        dirs.push({ name: entry.name, dir: path.join(categoryDir, entry.name) });
      } else if (entry.name.toLowerCase().endsWith('.zip')) {
        const name = entry.name.replace(/\.zip$/i, '');
        const dest = path.join(temp, name);
        fs.mkdirSync(dest, { recursive: true });
        execFileSync('unzip', ['-oq', path.join(categoryDir, entry.name), '-d', dest]);
        dirs.push({ name, dir: dest });
      }
    }
  }
  return { dirs, temp };
};

const run = () => {
  if (!fs.existsSync(SOURCE)) throw new Error(`Not found: ${SOURCE}`);

  const { dirs, temp } = collectActivityDirs();
  // Emptied rather than removed: on Windows a folder something has open cannot be deleted.
  fs.mkdirSync(TARGET, { recursive: true });
  for (const entry of fs.readdirSync(TARGET)) fs.rmSync(path.join(TARGET, entry), { recursive: true, force: true });

  const manifest = {};
  const skipped = [];
  let flattenedCount = 0;

  for (const { name, dir } of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const activity = ACTIVITY_SLUGS[name];
    if (!activity) {
      skipped.push(name);
      continue;
    }

    const items = [];
    for (const file of listSvgs(dir).sort()) {
      // "Meat/vegetables.svg" arrives as Meat/vegetables.svg — the folder is part of the label.
      const relative = path.relative(dir, file).split(path.sep).join('/').replace(/\.svg$/i, '');
      const unnamed = UNNAMED[activity]?.[relative.replace(/\s*\[Vectorized\]$/, '')];
      if (/\[Vectorized\]|^Frame \d+$/.test(relative) && !unnamed) {
        throw new Error(`No label for ${name}/${relative}.svg — add it to UNNAMED`);
      }

      let label = capitalise((unnamed ?? relative).trim());
      let optional = OPTIONAL_MARKER.test(label);
      label = label.replace(OPTIONAL_MARKER, '').trim();
      const slug = slugify(label);
      if (ALSO_OPTIONAL[activity]?.includes(slug)) optional = true;

      if (items.some((item) => item.slug === slug)) {
        throw new Error(`Two icons for "${label}" under ${activity}`);
      }

      fs.mkdirSync(path.join(TARGET, activity), { recursive: true });
      const flattened = flattenMaskedSvg(fs.readFileSync(file, 'utf8'));
      if (flattened) {
        fs.writeFileSync(path.join(TARGET, activity, `${slug}.png`), flattened);
        flattenedCount += 1;
      } else {
        fs.copyFileSync(file, path.join(TARGET, activity, `${slug}.svg`));
      }
      items.push({ slug, label, optional });
    }
    manifest[activity] = items;
  }

  fs.writeFileSync(path.join(TARGET, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.rmSync(temp, { recursive: true, force: true });

  const icons = Object.values(manifest).reduce((sum, list) => sum + list.length, 0);
  console.log(`Activities: ${Object.keys(manifest).length}, icons: ${icons} (${flattenedCount} masked SVGs flattened to PNG)`);
  if (skipped.length) console.log(`Skipped (no activity): ${skipped.join(', ')}`);
};

run();
