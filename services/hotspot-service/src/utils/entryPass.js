import crypto from 'node:crypto';

import { env } from '../config/env.js';
import { Participant } from '../models/participant.model.js';

/**
 * The attendee's ticket: a QR, and the short code it encodes.
 *
 * Why this is not the member's Chum card, which the scanner used to read: a card
 * identifies a person for good, so a screenshot of one admitted its owner to
 * every hotspot they had ever been approved for, forever. A pass authorises one
 * person at one hotspot and dies when it is used. That is the whole difference,
 * and it is the reason this file exists rather than a `cardUrl` on the response.
 *
 * **The code is no longer shown to anyone.** It was printed on the pass as a
 * fallback the host could type when the camera would not focus in the dark at a
 * five-a-side pitch; the design has since dropped it, and screen 76 is the QR
 * alone. The code still exists — it is what the QR encodes and what the scan
 * endpoint matches on — but nothing renders it.
 *
 * It stays short anyway. Four digits and two letters is 2.6M combinations inside
 * a single hotspot, which is not a secret and does not need to be: the scan
 * endpoint is host-only and scoped to one hotspot, so guessing blind means
 * standing at the gate with the host watching.
 *
 * What the change does cost is the dead-phone case. With no readable code there
 * is nothing to read aloud, so the fallback when a screen is cracked or a battery
 * is flat is **Mark manually** by name on screen 68 — see the check-in endpoint
 * that takes a userId rather than a code. Worth knowing before anyone treats that
 * endpoint as merely an admin convenience.
 */

const PREFIX = 'CHM';
const DIGITS = 4;

/**
 * Letters, minus the ones that are the same shape as a digit.
 *
 * I/O/L against 1/0 is the classic mis-read. Nobody dictates this code any more —
 * the printed form is gone — so the alphabet is now only doing work when a code
 * reaches a human by some other route: a support ticket, a log line, a screenshot
 * of a QR that will not decode. Cheap insurance, kept rather than widened, since
 * changing the alphabet would not invalidate existing passes but would buy
 * nothing.
 */
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Strips separators and case so every shape of the same code is one code.
 *
 * In practice the scanner is handed one thing: the raw QR URL. The separated and
 * hand-typed forms are still accepted because it costs nothing and means a code
 * arriving from a support ticket or a log still resolves — but the pass no longer
 * prints a form for anyone to type, so that is recovery, not a supported flow.
 * All shapes normalise to `CHM4821RM`, which is what is stored.
 */
export const normalisePassCode = (input) => {
  if (!input) return null;
  const text = String(input);
  // A QR payload is a URL; the code is its last path segment.
  const tail = text.includes('/') ? text.split(/[?#]/)[0].split('/').filter(Boolean).pop() : text;
  const cleaned = (tail ?? '').replace(/[^0-9a-z]/gi, '').toUpperCase();
  return cleaned.length ? cleaned : null;
};

/**
 * There is no `formatPassCode` any more.
 *
 * It turned `CHM4821RM` into `CHM · 4821 · RM` for the pass to print, and the
 * design has dropped the printed code — screen 76 is the QR and nothing else. A
 * formatter with no surface to format for is a function that only exists to be
 * called by mistake, so it is gone rather than deprecated.
 *
 * `normalisePassCode` stays and still accepts the separated form. That is not a
 * leftover: it costs nothing, and it means a code recovered from a support
 * ticket or a log still resolves.
 */

/**
 * Two letters that mean something to the person holding the pass.
 *
 * The host's initials. This was self-checking when the code was printed — "CHM ·
 * 4821 · RM" beside "Show this to Rahul Mehta" — and now that nothing renders the
 * code it earns its place differently: a code in a log or a support ticket still
 * says which host's event it belongs to without a lookup. Falls back to random
 * letters when there is no usable name, because the code must still be issuable.
 */
const hostInitials = (hostName) => {
  const letters = String(hostName ?? '')
    .toUpperCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^A-Z]/g, '')[0])
    .filter(Boolean);

  const first = letters[0] ?? LETTERS[crypto.randomInt(LETTERS.length)];
  const second = letters[1] ?? LETTERS[crypto.randomInt(LETTERS.length)];
  return `${first}${second}`;
};

/**
 * `crypto.randomInt`, not `Math.random`.
 *
 * Not because the code is a secret — see the header — but because `Math.random`
 * is seeded per process and two workers minting passes in the same millisecond
 * are measurably likely to collide, which turns into a retry loop nobody
 * anticipated.
 */
const mintCode = (hostName) => {
  let digits = '';
  for (let i = 0; i < DIGITS; i += 1) digits += crypto.randomInt(10);
  return `${PREFIX}${digits}${hostInitials(hostName)}`;
};

/**
 * Issues a pass for a confirmed seat, or hands back the one already issued.
 *
 * Lazy on purpose. Three paths confirm a seat — a captured payment, an approval
 * on a free hotspot, and a host marking somebody paid by hand — and hooking all
 * three meant three places to forget. Minting on first read instead makes the
 * pass a function of the seat rather than of the path taken to it, so a seat
 * confirmed by a route added next month still has a pass.
 *
 * **Only `going` gets one.** A pass for a held-but-unpaid seat is a pass that
 * gets somebody turned away at the gate, and re-issuing one for a spent pass
 * would undo the single-use guarantee that is the point of the thing.
 */
export const ensureEntryPass = async (hotspot, participant, { hostName } = {}) => {
  if (participant.status !== 'going') return null;
  if (participant.entryPass?.code) return participant;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = mintCode(hostName);
    try {
      /**
       * Filtered on the code still being absent, so two concurrent reads of the
       * pass screen cannot mint two codes and have the second overwrite the first
       * — the QR already on somebody's screen would stop working mid-queue.
       */
      const updated = await Participant.findOneAndUpdate(
        { _id: participant._id, status: 'going', 'entryPass.code': null },
        { $set: { 'entryPass.code': code, 'entryPass.issuedAt': new Date() } },
        { new: true }
      );

      // Somebody else won the race. Their code is the real one.
      if (!updated) return Participant.findById(participant._id);
      return updated;
    } catch (error) {
      // Collision inside this hotspot. Two and a half million combinations means
      // this is rare, and a fresh draw is the whole remedy.
      if (error.code !== 11000) throw error;
    }
  }

  // Five collisions in a row is not bad luck, it is a hotspot with an
  // implausible number of attendees or a broken index. Say so rather than
  // returning a passless success the client will render as a blank card.
  throw new Error(`Could not mint a unique entry pass for hotspot ${hotspot._id}`);
};

/**
 * What state the pass is in, which is not the same question as "does it exist".
 *
 * Four answers because the screen shows four different things: the QR, a spent
 * stamp, "pay to get your pass", and nothing at all. Folding `used` into
 * `active` and letting the host's scanner reject it would mean the attendee finds
 * out at the gate.
 */
export const passStatus = (participant) => {
  if (!participant) return 'none';
  if (participant.status === 'reserved') return 'awaiting_payment';
  if (participant.status !== 'going') return 'void';
  /**
   * `checkedInAt` is the authority on whether the pass is spent, not
   * `entryPass.usedAt`.
   *
   * The two record one fact between them, and reading the wrong one is what made
   * a pass unrecoverable after an undone check-in — see the refusal in
   * `scanCheckIn`. `usedAt` survives as an audit note of *how* somebody was
   * admitted (scanned, versus marked in by name), which is genuinely separate
   * information and safe to keep as long as nothing gates on it.
   */
  if (participant.checkedInAt) return 'used';
  return participant.entryPass?.code ? 'active' : 'pending';
};

/**
 * The QR payload.
 *
 * A URL rather than the bare code, so that one day a phone camera which is not
 * the Chum app can land somewhere that explains itself rather than showing nine
 * characters of gibberish.
 *
 * **That day has not arrived: nothing serves `/h/...`.** Not this service, and
 * not the gateway — its `rootPaths` carry `/hotspot-uploads` and nothing else.
 * An outside camera opening this URL today gets a 404, and with
 * `PUBLIC_BASE_URL` still `http://localhost:3000` it gets nothing at all.
 *
 * The shape is kept because it costs nothing and leaves the door open, but do not
 * read this comment as a feature that works. The flow that *does* work is
 * entirely internal: the host's app reads the string and posts it to the scan
 * endpoint, which takes the last path segment and ignores the rest — so the base
 * URL is irrelevant to check-in. See `normalisePassCode`.
 */
export const passPayload = (hotspot, code) =>
  `${env.storage.publicBaseUrl}/h/${hotspot._id}/pass/${code}`;
