import { Connection } from '../models/connection.model.js';

/**
 * How many connections somebody shares with each of a set of other accounts —
 * the "12 mutuals" line on a connection row, a join-request card and a
 * suggestion.
 *
 * One aggregation over the connection graph rather than a query per person: take
 * my accepted connections, find *their* accepted connections, and count how often
 * each third party appears. A list of twenty rows is one query, not twenty.
 *
 * Lives in utils because three callers now need it — the suggestions ranker, the
 * connections list, and the batch endpoint hotspot-service reads for its request
 * cards. It began as a private helper inside the ranker, which is why the
 * connections list shipped without the figure the design asks for.
 *
 * `accepted` is passed in rather than looked up, because callers that already
 * have the set (the ranker does, to exclude existing links) should not pay for it
 * twice.
 */
export const countMutuals = async (accepted, { only } = {}) => {
  if (!accepted.size) return new Map();

  const ids = [...accepted];

  const rows = await Connection.aggregate([
    { $match: { status: 'accepted', $or: [{ userA: { $in: ids } }, { userB: { $in: ids } }] } },
    {
      $project: {
        // Whichever end is not one of my connections is the third party.
        candidate: { $cond: [{ $in: ['$userA', ids] }, '$userB', '$userA'] },
      },
    },
    // Narrowed here when the caller knows exactly who it is asking about. The
    // ranker does not — it is discovering candidates — so the filter is optional
    // rather than required.
    ...(only?.length ? [{ $match: { candidate: { $in: only } } }] : []),
    { $group: { _id: '$candidate', mutuals: { $sum: 1 } } },
  ]);

  return new Map(rows.map((row) => [String(row._id), row.mutuals]));
};

/**
 * Everyone accepted-connected to this person.
 *
 * The set `countMutuals` needs, as its own function so a caller that only wants
 * mutual counts does not have to know how connections are stored.
 */
export const acceptedConnectionIds = async (userId) => {
  const rows = await Connection.find({
    status: 'accepted',
    $or: [{ userA: userId }, { userB: userId }],
  })
    .select('userA userB')
    .lean();

  return new Set(rows.map((row) => (String(row.userA) === String(userId) ? row.userB : row.userA)));
};
