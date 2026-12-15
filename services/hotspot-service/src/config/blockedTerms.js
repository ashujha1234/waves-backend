/**
 * Words a tag may not contain.
 *
 * "+ Add tag" is free text that becomes a **global** suggestion chip once enough
 * hosts use it, so an unfiltered field here is a way to put anything in front of
 * every user of the app. This list is the cheap first gate; the approval queue in
 * admin.controller is the one that catches what a wordlist never will.
 *
 * Matching happens on a normalised form — lowercased, accents stripped, leetspeak
 * folded (`@`→`a`, `3`→`e`), repeated letters collapsed — so `fück`, `f4ck` and
 * `fuuuck` all reduce to the same token. That normalisation is applied to these
 * entries too, so write them plainly; there is no need to list every spelling.
 *
 * English and romanised Hindi both, because the app is used in both and a filter
 * that only knows English is a filter that only inconveniences English speakers.
 *
 * Extend at deploy time with `BLOCKED_TAG_TERMS` (comma separated) rather than
 * editing this file for a one-off.
 */
export const BLOCKED_TERMS = [
  // English
  'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bullshit', 'bitch',
  'bastard', 'cunt', 'dick', 'cock', 'pussy', 'asshole', 'ass', 'arse',
  'whore', 'slut', 'rape', 'rapist', 'nigger', 'nigga', 'faggot', 'fag',
  'retard', 'retarded', 'porn', 'porno', 'pornography', 'nude', 'nudes',
  'sex', 'sexy', 'xxx', 'escort', 'hooker', 'prostitute',

  // Romanised Hindi / Hinglish
  'chutiya', 'chutiye', 'madarchod', 'behenchod', 'bhenchod', 'bhosdike',
  'bhosdi', 'gaand', 'gandu', 'lund', 'lauda', 'randi', 'harami', 'kamina',
  'kutta', 'kutiya', 'saala', 'saali', 'chod', 'chodu', 'jhaat', 'tatti',

  // Slurs and hate
  'terrorist', 'jihadi', 'kafir', 'chamar', 'bhangi',
];

/**
 * The subset safe to match **inside** a word, for run-together evasion like
 * `fuckthis` that no token-level check would catch.
 *
 * Deliberately short and only long, unambiguous strings. `ass` belongs in the
 * list above and emphatically not in this one — as a substring it fires on
 * "class", "passing" and "assist", and a filter that rejects "All levels" for
 * containing a hidden slur is worse than no filter at all.
 */
export const BLOCKED_SUBSTRINGS = [
  'fuck', 'motherfuck', 'bhosdi', 'madarchod', 'behenchod', 'bhenchod',
  'chutiya', 'nigger', 'faggot', 'pornograph',
];
