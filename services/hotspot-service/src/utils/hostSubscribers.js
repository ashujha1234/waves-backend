import { HostSubscription } from '../models/hostSubscription.model.js';
import { notify } from '../services/notification.client.js';
import { getConnectionIds } from '../services/userService.client.js';

import { logger } from './logger.js';

/**
 * "Notify me for future dates" — telling a host's subscribers about a new hotspot.
 *
 * Called with the **host's** token at the moment a hotspot goes live (create,
 * publish a draft, duplicate), because visibility is a question about the host's
 * connections and only the host's token can ask it:
 *
 *   - `public` → every subscriber.
 *   - `connections_only` → only subscribers who are connected to the host. The
 *     others could not open it, and a notification that 404s when tapped is worse
 *     than none.
 *   - `private` → nobody. Invite-only means the host chooses who hears of it.
 *
 * Fire and forget, like every notification here: publishing must not fail because
 * the fan-out did.
 */
export const notifyHostSubscribers = async (hotspot, { accessToken, hostProfile } = {}) => {
  try {
    if (hotspot.status !== 'published' || hotspot.visibility === 'private') return 0;

    const subs = await HostSubscription.find({ hostUserId: hotspot.hostUserId }).select('userId').lean();
    let recipients = subs.map((s) => s.userId).filter((id) => id !== hotspot.hostUserId);
    if (!recipients.length) return 0;

    if (hotspot.visibility === 'connections_only') {
      const connected = new Set(await getConnectionIds(accessToken));
      recipients = recipients.filter((id) => connected.has(id));
    }

    for (const userId of recipients) {
      notify({
        userId,
        type: 'hotspot_host_new_hotspot',
        // "Rahul Mehta posted a new hotspot" — the name is copied, like every actor.
        actor: {
          userId: hotspot.hostUserId,
          displayName: hostProfile?.displayName ?? null,
          username: hostProfile?.username ?? null,
          avatarUrl: hostProfile?.avatarUrl ?? null,
        },
        subject: { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name },
        deepLink: `/hotspots/${hotspot._id}`,
      });
    }

    return recipients.length;
  } catch (error) {
    logger.warn(`Host subscriber fan-out failed for hotspot ${hotspot?._id}: ${error.message}`);
    return 0;
  }
};
