import { Block } from '../models/block.model.js';

/**
 * Block enforcement, in one place.
 *
 * A block is stored directed (who did it) but enforced symmetrically: if either
 * of two people blocked the other, each is invisible to the other. See
 * models/block.model.js for why the symmetric version is the only one that
 * protects anybody.
 *
 * Every read path that shows one person to another asks one of these two
 * questions. `blockedIdsFor` is the batch form for lists (search, suggestions,
 * connection lists, `/users/bulk`); `isBlockedPair` is the single-pair form for
 * a profile, a card or a Connect tap.
 */

/**
 * Everyone hidden from this person: the ones they blocked **and** the ones who
 * blocked them. Also what `GET /internal/users/{userId}/blocked-ids` returns.
 */
export const blockedIdsFor = async (userId) => {
  if (!userId) return new Set();

  const rows = await Block.find({ $or: [{ blockerId: userId }, { blockedId: userId }] })
    .select('blockerId blockedId')
    .lean();

  return new Set(rows.map((row) => (row.blockerId === String(userId) ? row.blockedId : row.blockerId)));
};

/** True when either of the two has blocked the other. Self is never blocked. */
export const isBlockedPair = async (one, two) => {
  if (!one || !two || String(one) === String(two)) return false;

  return Boolean(
    await Block.exists({
      $or: [
        { blockerId: String(one), blockedId: String(two) },
        { blockerId: String(two), blockedId: String(one) },
      ],
    })
  );
};
