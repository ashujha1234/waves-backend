/**
 * The "8 Hotspots" in the profile stats bar, and "Verified host · 12 hotspots"
 * under the host's name on a detail screen — one filter so the two never differ.
 *
 * Counts hotspots this person has actually run or is running: `published` (live,
 * upcoming, or past and not yet marked completed) and `completed`. Drafts and
 * cancellations are not counted. Host-deleted ones (`archivedAt`) never count.
 *
 * Hidden ones (`hiddenAt`, Settings → Hidden hotspots) count only when the reader
 * is the host: hiding takes a hotspot off the public profile, so another person's
 * view of the number must not include it.
 */
export const hostedCountFilter = (hostUserId, { includeHidden = false } = {}) => ({
  hostUserId,
  status: { $in: ['published', 'completed'] },
  archivedAt: null,
  ...(includeHidden ? {} : { hiddenAt: null }),
});

/** Past or cancelled — the only hotspots that may be hidden. Mirrors `Hotspot.phase()`. */
export const isFinished = (hotspot) => ['past', 'cancelled'].includes(hotspot.phase());
