/**
 * Seeds the catalogs with the exact values shown in the Chum design screens,
 * and the four POPULAR TOPICS help articles on Help & support.
 *
 *   npm run seed
 *   npm run seed:countries   # only countries, flags and document types
 *
 * Idempotent — every row is upserted by slug (or country code), so running it
 * twice changes nothing and re-running after an edit repairs drift.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import {
  Country,
  DocumentType,
  Industry,
  Interest,
  InterestCategory,
  Skill,
} from './models/catalog.model.js';
import { HelpArticle } from './models/support.model.js';
import { logger } from './utils/logger.js';
import { buildFileName, ensureStorageDirs, putObject } from './utils/storage.js';

const INDUSTRIES = [
  'Technology',
  'Design',
  'Finance',
  'Healthcare',
  'Education',
  'Media and Entertainment',
  'Retail and E-commerce',
  'Manufacturing',
  'Real Estate',
  'Travel and Hospitality',
  'Legal',
  'Non-profit',
];

// Pre-populates the "Search or add skills" field. Users can still add their own.
const SKILLS = [
  'UI Design',
  'Figma',
  'Prototyping',
  'User Research',
  'Product Management',
  'JavaScript',
  'TypeScript',
  'React',
  'Node.js',
  'Python',
  'Data Analysis',
  'Machine Learning',
  'Marketing',
  'Copywriting',
  'Photography',
  'Video Editing',
];

const COUNTRIES = [
  { code: 'IN', name: 'India', flagEmoji: '🇮🇳', dialCode: '+91', sortOrder: 1 },
  { code: 'US', name: 'United States', flagEmoji: '🇺🇸', dialCode: '+1', sortOrder: 2 },
  { code: 'GB', name: 'United Kingdom', flagEmoji: '🇬🇧', dialCode: '+44', sortOrder: 3 },
  { code: 'AE', name: 'United Arab Emirates', flagEmoji: '🇦🇪', dialCode: '+971', sortOrder: 4 },
  { code: 'SG', name: 'Singapore', flagEmoji: '🇸🇬', dialCode: '+65', sortOrder: 5 },
  { code: 'AU', name: 'Australia', flagEmoji: '🇦🇺', dialCode: '+61', sortOrder: 6 },
  { code: 'CA', name: 'Canada', flagEmoji: '🇨🇦', dialCode: '+1', sortOrder: 7 },
  { code: 'DE', name: 'Germany', flagEmoji: '🇩🇪', dialCode: '+49', sortOrder: 8 },
  // Added Dec 2026 with the designer's `Imp Assets/Flag/` set. `name` must match the flag's
  // file name there (`Saudi Arabia.png`), which is how the artwork is attached.
  { code: 'SA', name: 'Saudi Arabia', flagEmoji: '🇸🇦', dialCode: '+966', sortOrder: 9 },
  { code: 'QA', name: 'Qatar', flagEmoji: '🇶🇦', dialCode: '+974', sortOrder: 10 },
  { code: 'KW', name: 'Kuwait', flagEmoji: '🇰🇼', dialCode: '+965', sortOrder: 11 },
  { code: 'OM', name: 'Oman', flagEmoji: '🇴🇲', dialCode: '+968', sortOrder: 12 },
  { code: 'BH', name: 'Bahrain', flagEmoji: '🇧🇭', dialCode: '+973', sortOrder: 13 },
  { code: 'MY', name: 'Malaysia', flagEmoji: '🇲🇾', dialCode: '+60', sortOrder: 14 },
  { code: 'NZ', name: 'New Zealand', flagEmoji: '🇳🇿', dialCode: '+64', sortOrder: 15 },
  { code: 'IE', name: 'Ireland', flagEmoji: '🇮🇪', dialCode: '+353', sortOrder: 16 },
  { code: 'NP', name: 'Nepal', flagEmoji: '🇳🇵', dialCode: '+977', sortOrder: 17 },
  { code: 'BD', name: 'Bangladesh', flagEmoji: '🇧🇩', dialCode: '+880', sortOrder: 18 },
  { code: 'LK', name: 'Sri Lanka', flagEmoji: '🇱🇰', dialCode: '+94', sortOrder: 19 },
  { code: 'BT', name: 'Bhutan', flagEmoji: '🇧🇹', dialCode: '+975', sortOrder: 20 },
];

const DOCUMENT_TYPES = [
  // India — Aadhaar is the national ID and needs both faces.
  { countryCode: 'IN', slug: 'aadhaar', label: 'Aadhaar Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'IN', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },
  { countryCode: 'IN', slug: 'driving-licence', label: "Driving Licence", isMandatory: false, requiresBackSide: true, sortOrder: 3 },
  { countryCode: 'IN', slug: 'pan-card', label: 'PAN Card', isMandatory: false, sortOrder: 4 },

  { countryCode: 'US', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 1 },
  { countryCode: 'US', slug: 'drivers-license', label: "Driver's License", isMandatory: true, requiresBackSide: true, sortOrder: 2 },
  { countryCode: 'US', slug: 'state-id', label: 'State ID', isMandatory: false, requiresBackSide: true, sortOrder: 3 },

  { countryCode: 'GB', slug: 'passport', label: 'Passport', isMandatory: true, sortOrder: 1 },
  { countryCode: 'GB', slug: 'driving-licence', label: 'Driving Licence', isMandatory: false, requiresBackSide: true, sortOrder: 2 },

  { countryCode: 'AE', slug: 'emirates-id', label: 'Emirates ID', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'AE', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'SG', slug: 'nric', label: 'NRIC', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'SG', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'AU', slug: 'passport', label: 'Passport', isMandatory: true, sortOrder: 1 },
  { countryCode: 'AU', slug: 'drivers-licence', label: "Driver's Licence", isMandatory: false, requiresBackSide: true, sortOrder: 2 },

  { countryCode: 'CA', slug: 'passport', label: 'Passport', isMandatory: true, sortOrder: 1 },
  { countryCode: 'CA', slug: 'drivers-license', label: "Driver's License", isMandatory: false, requiresBackSide: true, sortOrder: 2 },

  { countryCode: 'DE', slug: 'personalausweis', label: 'Personalausweis', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'DE', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  // Added Dec 2026. The national ID card is mandatory where one exists (both
  // faces); Ireland and New Zealand have no universal ID card, so the passport
  // leads there, as for GB/AU/CA.
  { countryCode: 'SA', slug: 'national-id', label: 'National ID / Iqama', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'SA', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'QA', slug: 'qatar-id', label: 'Qatar ID', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'QA', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'KW', slug: 'civil-id', label: 'Civil ID', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'KW', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'OM', slug: 'resident-card', label: 'National ID / Resident Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'OM', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'BH', slug: 'cpr-card', label: 'CPR Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'BH', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'MY', slug: 'mykad', label: 'MyKad', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'MY', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'NZ', slug: 'passport', label: 'Passport', isMandatory: true, sortOrder: 1 },
  { countryCode: 'NZ', slug: 'driver-licence', label: 'Driver Licence', isMandatory: false, requiresBackSide: true, sortOrder: 2 },

  { countryCode: 'IE', slug: 'passport', label: 'Passport', isMandatory: true, sortOrder: 1 },
  { countryCode: 'IE', slug: 'driving-licence', label: 'Driving Licence', isMandatory: false, requiresBackSide: true, sortOrder: 2 },

  { countryCode: 'NP', slug: 'citizenship-certificate', label: 'Citizenship Certificate', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'NP', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'BD', slug: 'nid', label: 'National ID Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'BD', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'LK', slug: 'nic', label: 'National Identity Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'LK', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },

  { countryCode: 'BT', slug: 'citizenship-id', label: 'Citizenship ID Card', isMandatory: true, requiresBackSide: true, sortOrder: 1 },
  { countryCode: 'BT', slug: 'passport', label: 'Passport', isMandatory: false, sortOrder: 2 },
];

/**
 * The tiles on profile step 5 of 5, and the Category / Activity Type dropdowns on
 * the Create Hotspot form. One catalog, two screens — hotspot-service reads these
 * over HTTP rather than owning a second copy.
 *
 * **Transcribed from the design's own reference lists** (`CHUM design/Hotspot
 * joining and creation/image 2`–`image 8`), which enumerate seven categories and
 * name every activity under each. The earlier version of this file had four
 * categories and, for Music, a list of *genres* — Hip-Hop, Rock, Jazz — where the
 * design asks for *activities*: Jam Session, Open Mic, DJ Night. A hotspot is
 * something people do together, so "Rock" was never a valid activity for one.
 *
 * `art-and-creative` is kept although image 2 does not list it: the Interests
 * block on screen 65 (Edit Profile) does show an "Art & Creative" chip, and this
 * catalog feeds both screens.
 *
 * **An interest slug is globally unique** (see `interestSchema`), so the same
 * activity cannot sit under two categories. Two names in the design collide with
 * the old Art-and-creative list and are filed where the design puts them:
 * Photography under Gatherings (image 5) and Board Games under Gaming (image 8).
 *
 * Seeding **upserts and never deletes**, so rows retired from this list — the old
 * Music genres among them — survive in the database until removed by hand. That
 * is deliberate: a user may already have picked one as an interest, and a seed
 * script is the wrong place to delete somebody's profile data.
 */
/**
 * Tile tints for the Search screen's "BROWSE BY CATEGORY", read off the design.
 * Applied only when the seed has one, so re-seeding never blanks a colour an
 * admin set by hand.
 */
const CATEGORY_COLORS = {
  sports: '#5B5BD6',
  music: '#2F7D5C',
  tech: '#E07B39',
  'art-and-creative': '#E0719B',
  gaming: '#9A86E8',
  gatherings: '#C8924A',
  'food-and-drink': '#D25A5A',
  outdoors: '#4E9C82',
};

const INTEREST_CATEGORIES = [
  {
    slug: 'sports',
    label: 'Sports',
    sortOrder: 1,
    interests: [
      'Football',
      'Cricket',
      'Basketball',
      'Tennis',
      'Swimming',
      'Badminton',
      'Volleyball',
      'Running',
      'Cycling',
      'Table Tennis',
      'Yoga',
      'Gym',
      // The other 33 from the designer's equipment list ("SPORTS ACTIVITIES (43
      // Activities)", 4 Oct 2026), in its order. Yoga and Gym are not on that
      // list but stay, since users may already have picked them.
      'Hockey',
      'Baseball',
      'Softball',
      'Rugby',
      'Handball',
      'Kabaddi',
      'Kho Kho',
      'Wrestling',
      'Boxing',
      'Martial Arts',
      'Fencing',
      'Archery',
      'Shooting',
      'Gymnastics',
      'Athletics',
      'Long Jump',
      'High Jump',
      'Shot Put',
      'Discus',
      'Javelin',
      'Rowing',
      'Skating',
      'Skateboarding',
      'Golf',
      'Squash',
      'Polo',
      'Lacrosse',
      'Dodgeball',
      'Frisbee',
      'Tug of War',
      'Carrom',
      'Chess',
      'Snooker',
    ],
  },
  {
    slug: 'music',
    label: 'Music',
    sortOrder: 2,
    interests: [
      'Jam Session',
      'Open Mic',
      'DJ Night',
      'Band Practice',
      'Karaoke',
      'Production',
      'Classical',
      'Concerts',
      'Singing',
    ],
  },
  {
    slug: 'tech',
    label: 'Tech',
    sortOrder: 3,
    interests: [
      'Hackathon',
      'Coding',
      'AI/ML',
      'Web Dev',
      'Mobile Dev',
      'Gaming Dev',
      'Robotics',
      'Blockchain',
      'Design',
    ],
  },
  {
    slug: 'gatherings',
    label: 'Gatherings',
    sortOrder: 4,
    interests: [
      'Book Club',
      'Networking',
      'Potluck',
      'Movie Night',
      'Game Night',
      'Art Class',
      'Photography',
      'Language',
      'Volunteering',
    ],
  },
  {
    slug: 'food-and-drink',
    label: 'Food & Drink',
    sortOrder: 5,
    interests: ['Cooking Class', 'Wine Tasting', 'Coffee Meet', 'BBQ', 'Baking', 'Food Tour'],
  },
  {
    slug: 'outdoors',
    label: 'Outdoors',
    sortOrder: 6,
    interests: ['Hiking', 'Camping', 'Fishing', 'Rock Climbing', 'Surfing', 'Kayaking'],
  },
  {
    slug: 'gaming',
    label: 'Gaming',
    sortOrder: 7,
    interests: ['Board Games', 'PC Gaming', 'Console', 'VR Gaming', 'Retro Gaming', 'Card Games'],
  },
  {
    // Not on image 2's dropdown list, but screen 65 shows an "Art & Creative"
    // interest chip. Photography and Board Games are deliberately absent — the
    // design files them under Gatherings and Gaming, and a slug can only be used
    // once.
    slug: 'art-and-creative',
    label: 'Art and creative',
    sortOrder: 8,
    interests: ['Illustration', 'Dance', 'Theatre'],
  },
];

const slugify = (value) =>
  value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * POPULAR TOPICS on Help & support — the four rows in the design, in its order.
 *
 * The figures in the copy follow the rulings, not the mockups: the 2% fee is on
 * top of the price and is not refunded, a cancellation refunds the price in
 * full, and an unpaid seat is held for 6 hours (29 Aug 2026 rulings). Edit them
 * from the admin side; this seed only inserts what is missing.
 */
const HELP_ARTICLES = [
  {
    slug: 'how-joining-a-hotspot-works',
    title: 'How joining a hotspot works',
    topic: 'hotspots',
    icon: 'ticket',
    popular: true,
    order: 1,
    published: true,
    body: [
      'Open a hotspot and tap Request to join. Every hotspot is approved by its host, so your request waits in their list until they accept or decline it — you can follow it on the Request status screen.',
      'For a paid hotspot you pay once the host has approved you. Your seat is held for up to 6 hours while you pay — if the time runs out, the seat goes to the next person.',
      'If the hotspot is full, the host can put you on the waitlist. When a spot opens up you are moved in automatically and we let you know.',
      'Once you are in, you get an entry pass for that hotspot. On the day, show its QR at the entrance — the host scans it to check you in. Each pass works for one person at one hotspot, once.',
    ].join('\n\n'),
  },
  {
    slug: 'refunds-and-cancellations',
    title: 'Refunds and cancellations',
    topic: 'refunds_cancellations',
    icon: 'wallet',
    popular: true,
    order: 2,
    published: true,
    body: [
      'You can leave a paid hotspot up to 1 hour before it starts and get the ticket price back in full. The 2% processing fee added at payment is not refunded. Leaving later than that is not refunded.',
      'If the host cancels, everyone who paid is refunded the ticket price automatically.',
      'Refunds go back to the method you paid with. Once we send it, your bank usually takes a few working days to show it. You can follow each refund under the hotspot, on the Refund status screen.',
      "Still not there after that? Use Email us, pick \"Refunds and cancellations\" and choose the hotspot — we'll look into it.",
    ].join('\n\n'),
  },
  {
    slug: 'scanning-and-sharing-cards',
    title: 'Scanning and sharing cards',
    topic: 'cards',
    icon: 'qr',
    popular: true,
    order: 3,
    published: true,
    body: [
      'Your DID cards live in My cards. Each card has its own link and QR code, so you can hand out a work card and a personal card to different people.',
      'To share, open a card and tap Share — send the link, or let someone scan the QR. Switch a card off and every link already shared stops working.',
      'Your phone number and email on a card are shown only to your connections, unless you change that in Privacy & safety. Anything you mark private on a card is never shown on the shared version.',
      'Your card is for sharing who you are. Checking in to a hotspot uses the separate entry pass you get when you are approved, not your card.',
    ].join('\n\n'),
  },
  {
    slug: 'verifying-your-identity',
    title: 'Verifying your identity',
    topic: 'account',
    icon: 'user',
    popular: true,
    order: 4,
    published: true,
    body: [
      'Verifying puts a tick next to your name, so people know your profile is really you.',
      'Go to your profile, choose Verify identity, pick your country and document type, and upload a clear photo of the front (and back, if it has one). JPG, PNG or PDF, up to 10MB.',
      'Our team reviews it — usually within a couple of working days. You will get a notification either way; if something was unclear we say what to fix so you can upload again.',
      'Your document is stored privately and is only ever seen by the review team.',
    ].join('\n\n'),
  },
];

/** The designer's flags, `<Country name>.png`. Repo root is three levels up. */
const FLAG_DIR =
  process.env.COUNTRY_FLAG_ASSET_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../Imp Assets/Flag');

const upsert = (Model, filter, doc) =>
  Model.findOneAndUpdate(filter, { $set: doc }, { upsert: true, new: true, setDefaultsOnInsert: true });

/**
 * Downloads each flag once and stores it locally, so nothing at runtime depends
 * on an external CDN staying up. Flag designs are public domain; flagcdn.com
 * serves them as small plain-shape SVGs.
 *
 * A country that already has a flag file is left alone, and a failed download
 * only means that country keeps its emoji — a network hiccup must not take the
 * whole seed down with it.
 */
const seedFlags = async () => {
  await ensureStorageDirs();
  let stored = 0;
  let skipped = 0;

  for (const { code } of COUNTRIES) {
    const country = await Country.findOne({ code });
    if (!country) continue;
    if (country.flagKey) {
      skipped += 1;
      continue;
    }

    try {
      // The designer's artwork in `Imp Assets/Flag/<Country name>.png` wins; flagcdn is the
      // fallback for a country the designer has not drawn.
      const designerFile = path.join(FLAG_DIR, `${country.name}.png`);
      let buffer;
      let mimeType;
      if (existsSync(designerFile)) {
        buffer = await readFile(designerFile);
        mimeType = 'image/png';
      } else {
        const response = await fetch(`https://flagcdn.com/${code.toLowerCase()}.svg`, {
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffer = Buffer.from(await response.arrayBuffer());
        mimeType = 'image/svg+xml';
      }

      const fileName = buildFileName({
        kind: 'flag',
        parts: [code, country.name],
        mimeType,
      });

      country.flagKey = await putObject({
        visibility: 'public',
        folder: 'flags',
        fileName,
        buffer,
      });
      await country.save();
      stored += 1;
    } catch (error) {
      logger.warn(`Flag for ${code} not stored (${error.message}) — emoji still available`);
    }
  }

  logger.info(`Flags stored: ${stored}, already present: ${skipped}`);
};

/**
 * Help articles: inserted when missing, never overwritten. `$setOnInsert`
 * rather than the catalog's `$set`, because an admin editing an article's
 * wording in /admin/support/articles is the expected thing to happen next,
 * and re-running the seed must not silently revert it.
 *
 * Runs on its own with `npm run seed:help` — the full seed re-applies every
 * catalog with `$set`, which is not something to do to a live database just to
 * add four articles.
 */
const seedHelpArticles = async () => {
  let articlesInserted = 0;
  for (const article of HELP_ARTICLES) {
    const result = await HelpArticle.updateOne(
      { slug: article.slug },
      { $setOnInsert: article },
      { upsert: true }
    );
    if (result.upsertedCount) articlesInserted += 1;
  }
  logger.info(`Help articles: ${articlesInserted} inserted, ${HELP_ARTICLES.length - articlesInserted} already present`);
};

/** Countries, their flags and their document types — the Verify Identity catalog. */
const seedCountries = async () => {
  for (const country of COUNTRIES) {
    await upsert(Country, { code: country.code }, country);
  }
  logger.info(`Countries seeded: ${COUNTRIES.length}`);

  await seedFlags();

  for (const type of DOCUMENT_TYPES) {
    await upsert(DocumentType, { countryCode: type.countryCode, slug: type.slug }, type);
  }
  logger.info(`Document types seeded: ${DOCUMENT_TYPES.length}`);
};

const run = async () => {
  // Only the Verify Identity catalog — adding a country should not re-apply every
  // other catalog with $set, which would revert whatever an admin changed there.
  if (process.argv.includes('--countries')) {
    await connectDatabase();
    await seedCountries();
    await disconnectDatabase();
    return;
  }

  if (process.argv.includes('--help-articles')) {
    await connectDatabase();
    await seedHelpArticles();
    await disconnectDatabase();
    return;
  }

  await connectDatabase();

  for (const [index, label] of INDUSTRIES.entries()) {
    await upsert(Industry, { slug: slugify(label) }, { slug: slugify(label), label, sortOrder: index + 1 });
  }
  logger.info(`Industries seeded: ${INDUSTRIES.length}`);

  for (const label of SKILLS) {
    await upsert(Skill, { slug: slugify(label) }, { slug: slugify(label), label, isCustom: false });
  }
  logger.info(`Skills seeded: ${SKILLS.length}`);

  await seedCountries();

  let interestCount = 0;
  for (const category of INTEREST_CATEGORIES) {
    const saved = await upsert(
      InterestCategory,
      { slug: category.slug },
      {
        slug: category.slug,
        label: category.label,
        sortOrder: category.sortOrder,
        ...(CATEGORY_COLORS[category.slug] ? { color: CATEGORY_COLORS[category.slug] } : {}),
      }
    );

    for (const [index, label] of category.interests.entries()) {
      await upsert(
        Interest,
        { slug: slugify(label) },
        { slug: slugify(label), label, category: saved._id, sortOrder: index + 1 }
      );
      interestCount += 1;
    }
  }
  logger.info(`Interest categories seeded: ${INTEREST_CATEGORIES.length}, interests: ${interestCount}`);

  await seedHelpArticles();

  await disconnectDatabase();
  logger.info('Seed complete');
};

run().catch(async (error) => {
  logger.error('Seed failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
