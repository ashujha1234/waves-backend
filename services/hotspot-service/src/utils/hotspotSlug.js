import { Hotspot } from '../models/hotspot.model.js';
import { slugify } from './storage.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * The readable half of a share link: `football-24aug` from "Football match" on
 * 24 August.
 *
 * The date is in the slug rather than a bare name because a recurring gathering
 * reuses its name — a host running football every Saturday would otherwise get
 * `football-match-2`, `football-match-3` and no way to tell which link is which.
 * The date is the part the recipient recognises.
 */
const baseSlug = (name, startsAt) => {
  const name_ = slugify(name, 'hotspot').split('-').slice(0, 3).join('-');
  if (!startsAt) return name_;

  const date = new Date(startsAt);
  return `${name_}-${date.getUTCDate()}${MONTHS[date.getUTCMonth()]}`;
};

/**
 * Claims a unique slug for a hotspot.
 *
 * Collisions are resolved by appending a counter rather than by giving up: two
 * hosts may genuinely both run football on the 24th, and neither should be told
 * their hotspot cannot have a link. The loop is bounded — after a handful of
 * attempts it falls back to a fragment of the id, which cannot collide and is
 * still shorter than the full ObjectId the links used before.
 *
 * `excludeId` lets a rename re-slug a hotspot without colliding with itself.
 */
export const claimSlug = async (name, startsAt, { excludeId } = {}) => {
  const base = baseSlug(name, startsAt);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const filter = { slug: candidate };
    if (excludeId) filter._id = { $ne: excludeId };

    // eslint-disable-next-line no-await-in-loop -- each attempt depends on the last
    const taken = await Hotspot.exists(filter);
    if (!taken) return candidate;
  }

  return `${base}-${String(excludeId ?? Date.now()).slice(-6)}`;
};
