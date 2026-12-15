import { Participant } from '../models/participant.model.js';
import { getConnectionIds } from '../services/userService.client.js';

import { ApiError } from './ApiError.js';

/**
 * The Visibility setting, enforced.
 *
 * Two functions because there are two shapes of the same question, and both are
 * needed: `visibilityClause` narrows a list, `assertCanView` guards a single
 * read. Filtering the feed alone would make the setting cosmetic — the share
 * link is the leak — and guarding the detail alone would leave connections-only
 * hotspots showing up in strangers' feeds as rows that 404 when tapped.
 *
 * Lives in a util rather than in hotspot.controller because the join, request and
 * slug-lookup paths all need it too, and a second copy of a visibility rule is
 * the kind of thing that gets fixed in one place and not the other.
 */

/**
 * The clause every discovery query carries: public hotspots, connections-only
 * ones hosted by somebody the caller is connected to, and the caller's own.
 *
 * Expressed as a Mongo `$or` rather than filtered in JavaScript afterwards,
 * because post-filtering a paginated query returns short pages — ask for twenty,
 * get fourteen, and the client cannot tell that from the end of the list.
 *
 * `getConnectionIds` degrades to `[]` when user-service is unreachable, which
 * means connections-only hotspots simply stop appearing. That is the correct
 * direction to fail: a visibility rule that opens up when a dependency is down is
 * not a visibility rule.
 */
export const visibilityClause = async (req) => {
  const connectionIds = await getConnectionIds(req.accessToken);

  return {
    // AD-4: unlisted from the admin console = out of every discovery list.
    'moderation.unlistedAt': null,
    $or: [
      { visibility: 'public' },
      // Covers hotspots created before the field existed. They were made when
      // everything was public, and that is what they were shown as.
      { visibility: { $exists: false } },
      { visibility: 'connections_only', hostUserId: { $in: [...connectionIds, req.user.id] } },
      // `private` has no branch here, deliberately — it must never appear in a
      // feed or recommendation for anyone, host included. The host finds it
      // through `GET /hotspots/me/hosting`, which does not use this clause.
    ],
  };
};

/**
 * Whether this caller may open this one hotspot. Throws, or returns quietly.
 *
 * Participants pass regardless of whether the connection still stands: somebody
 * who was approved, paid, and then got disconnected from the host must still be
 * able to open the thing they are attending and reach their entry pass. Revoking
 * a paid-for seat because a connection lapsed would be taking money for nothing.
 *
 * `private` is stricter than `connections_only` — there is no connection
 * exception. Invite-only means exactly that: the host, and whoever already
 * holds a seat, and nobody else, connection or not.
 */
export const assertCanView = async (req, hotspot) => {
  if (hotspot.visibility !== 'connections_only' && hotspot.visibility !== 'private') return;
  if (hotspot.hostUserId === req.user.id) return;

  const onIt = await Participant.exists({ hotspot: hotspot._id, userId: req.user.id });
  if (onIt) return;

  if (hotspot.visibility === 'private') {
    throw new ApiError(404, 'Hotspot not found');
  }

  const connectionIds = await getConnectionIds(req.accessToken);
  if (connectionIds.includes(hotspot.hostUserId)) return;

  /**
   * 404, not 403.
   *
   * A 403 confirms the hotspot exists, which is exactly what a connections-only
   * host is asking us not to tell people. Same reasoning as the join-request
   * lookups: whether a thing exists is itself information.
   */
  throw new ApiError(404, 'Hotspot not found');
};
