import { BLOCKED_SUBSTRINGS, BLOCKED_TERMS } from '../config/blockedTerms.js';

/**
 * What a free-text tag has to survive before it can become a suggestion chip
 * every host in the app sees.
 *
 * Three gates, in increasing order of what they can actually judge:
 *
 *   1. **Shape** — is this a tag at all, or a URL, a phone number, a sentence?
 *   2. **Wordlist** — the obvious abuse, caught here so it never reaches a queue.
 *   3. **Approval** (not here — see admin.controller) — everything else. A new
 *      tag stays `pending` and invisible until enough independent hosts use it or
 *      an admin approves it.
 *
 * The third gate exists because the first two cannot tell "Casual play" from
 * "asdfgh" or from an inside joke that means nothing to anyone else. Automated
 * relevance judgement is not a thing this codebase should pretend to have; what
 * it has instead is a default of *not published* and a human queue.
 */

const LEET = {
  0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g',
  '@': 'a', $: 's', '!': 'i', '|': 'i',
};

/**
 * Folds the cheap evasions onto one another so `fück`, `f4ck`, `f.u.c.k` and
 * `fuuuuck` all reduce to `fuck`.
 *
 * Repeated letters collapse to a single character, which is why the blocklist is
 * normalised through this same function rather than compared raw — `gaali` and
 * `gali` have to meet in the middle for the comparison to mean anything.
 *
 * Used for matching only. What gets stored is always the host's original text.
 */
export const normalizeForModeration = (value) =>
  String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[0-9@$!|]/g, (char) => LEET[char] ?? char)
    .replace(/[^a-z\s]/g, '')
    .replace(/(.)\1+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

const NORMALIZED_TERMS = new Set(BLOCKED_TERMS.map(normalizeForModeration).filter(Boolean));
const NORMALIZED_SUBSTRINGS = BLOCKED_SUBSTRINGS.map(normalizeForModeration).filter(Boolean);

/**
 * Additional blocked terms from the environment, so a term can be added without a
 * deploy of this file. Read lazily: the value is looked up per call rather than
 * captured at import, which keeps it testable and lets a restart pick up a change.
 */
const envTerms = () =>
  String(process.env.BLOCKED_TAG_TERMS ?? '')
    .split(',')
    .map(normalizeForModeration)
    .filter(Boolean);

/** The blocked term a value trips on, or null. Returned so the caller can log it. */
export const findBlockedTerm = (value) => {
  const normalized = normalizeForModeration(value);
  if (!normalized) return null;

  const blocked = new Set([...NORMALIZED_TERMS, ...envTerms()]);
  const words = normalized.split(' ');

  // Whole words first — this is where most of the list matches, and it cannot
  // produce a Scunthorpe-style false positive.
  const hit = words.find((word) => blocked.has(word));
  if (hit) return hit;

  // Then the run-together case, against the deliberately short substring list.
  const joined = normalized.replace(/ /g, '');
  return NORMALIZED_SUBSTRINGS.find((term) => joined.includes(term)) ?? null;
};

const URL_LIKE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|in|io|co|me|xyz|link)\b)/i;
const EMAIL_LIKE = /\S+@\S+\.\S+/;
const PHONE_LIKE = /\d[\d\s()+-]{6,}/;

/**
 * Whether a tag reads as a tag.
 *
 * Returns `null` when it is fine, or a message naming the problem. The message
 * goes back to the host verbatim, so it says what to do rather than what a rule
 * is called: someone who typed their phone number needs to know that is the
 * issue, not that they violated `PHONE_LIKE`.
 */
export const checkTagShape = (label) => {
  const value = String(label ?? '').trim();

  if (value.length < 2) return 'Tags need at least 2 characters';
  if (value.length > 40) return 'Tags can be at most 40 characters';

  const letters = value.replace(/[^a-zA-Zऀ-ॿ]/g, '');
  if (letters.length < 2) return 'Tags need at least 2 letters';

  if (URL_LIKE.test(value)) return 'Tags cannot contain links';
  if (EMAIL_LIKE.test(value)) return 'Tags cannot contain email addresses';
  if (PHONE_LIKE.test(value)) return 'Tags cannot contain phone numbers';

  // A tag is a chip on a card, not a sentence. Five words is already generous
  // next to "Beginners welcome" and "Bring a friend".
  if (value.split(/\s+/).length > 5) return 'Tags can be at most 5 words';

  return null;
};

/**
 * The whole automated gate: shape, then wordlist.
 *
 * Returns `null` when the tag may be written, or a message for a 400. Kept as one
 * entry point so every write path — create, draft, edit — applies exactly the
 * same rules; a second caller reimplementing "shape then wordlist" is how one of
 * them ends up missing a gate.
 */
export const checkTag = (label) => {
  const shape = checkTagShape(label);
  if (shape) return shape;

  return findBlockedTerm(label) ? 'That tag contains language we do not allow' : null;
};
