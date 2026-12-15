import { Hotspot } from '../models/hotspot.model.js';
import { Participant } from '../models/participant.model.js';
import { notify } from '../services/notification.client.js';
import { logger } from './logger.js';

/**
 * "Cricket match starts in 2 hours" (D4, 26 Oct 2026).
 *
 * The inbox design, the notifications permission screen and the "Starting soon
 * reminder" switch all promise this, and nothing sent it. Every tick looks for
 * published hotspots starting within `leadMinutes` that have not been reminded,
 * claims each one with an atomic update (so two instances never both send), and
 * tells everyone going plus the host. One reminder per hotspot, ever — moving
 * the start time does not send a second.
 *
 * Who it goes to: participants with status `going` (confirmed seats). A
 * `reserved` seat is still waiting on payment and already gets hold reminders.
 * The recipient's "Starting soon reminder" switch is honoured by
 * notification-service, which drops the row when it is off.
 */

const DISPLAY_TZ = process.env.DISPLAY_TIMEZONE || 'Asia/Kolkata';

/** "Sat 8:00 PM" in the display timezone — what the inbox row prints. */
export const formatWhen = (date, timeZone = DISPLAY_TZ) =>
  new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(date);

const startsIn = (date, now) => {
  const minutes = Math.max(1, Math.round((date.getTime() - now.getTime()) / 60000));
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `in ${hours} hour${hours === 1 ? '' : 's'}`;
};

export const sendStartingSoonReminders = async ({ leadMinutes, now = new Date(), limit = 200 }) => {
  const until = new Date(now.getTime() + leadMinutes * 60000);
  const due = await Hotspot.find({
    status: 'published',
    startsAt: { $gt: now, $lte: until },
    startingSoonNotifiedAt: null,
  })
    .select('_id name startsAt hostUserId location')
    .limit(limit)
    .lean();

  let hotspots = 0;
  let people = 0;
  for (const hotspot of due) {
    // Claim it first: whoever flips the flag sends; everyone else skips.
    const claimed = await Hotspot.updateOne(
      { _id: hotspot._id, startingSoonNotifiedAt: null },
      { $set: { startingSoonNotifiedAt: now } }
    );
    if (!claimed.modifiedCount) continue;

    const going = await Participant.find({ hotspot: hotspot._id, status: 'going' }).select('userId').lean();
    const meta = {
      startsAt: hotspot.startsAt.toISOString(),
      when: formatWhen(hotspot.startsAt),
      startsIn: startsIn(hotspot.startsAt, now),
      venue: hotspot.location?.name ?? null,
    };
    const subject = { kind: 'hotspot', id: String(hotspot._id), preview: hotspot.name };

    const recipients = new Set(going.map((p) => String(p.userId)));
    recipients.delete(String(hotspot.hostUserId));
    for (const userId of recipients) {
      notify({
        userId,
        type: 'hotspot_starting_soon',
        subject,
        deepLink: `/hotspots/${hotspot._id}/pass`,
        groupKey: `hotspot_starting_soon:${hotspot._id}`,
        meta,
      });
    }
    // The host gets it too, pointing at the check-in side.
    notify({
      userId: String(hotspot.hostUserId),
      type: 'hotspot_starting_soon',
      subject,
      deepLink: `/hotspots/${hotspot._id}`,
      groupKey: `hotspot_starting_soon:${hotspot._id}`,
      meta,
    });

    hotspots += 1;
    people += recipients.size + 1;
  }
  return { hotspots, people };
};

export const startStartingSoonReminders = ({ intervalSeconds, leadMinutes }) => {
  if (!intervalSeconds) {
    logger.info('Starting-soon reminders disabled (STARTING_SOON_INTERVAL_SECONDS=0)');
    return () => {};
  }

  const tick = async () => {
    try {
      const { hotspots, people } = await sendStartingSoonReminders({ leadMinutes });
      if (hotspots) logger.info(`Starting-soon reminders: ${hotspots} hotspot(s), ${people} people`);
    } catch (error) {
      // A failed tick must not kill the timer; the next one retries.
      logger.warn('Starting-soon reminder tick failed:', error.message);
    }
  };

  const handle = setInterval(tick, intervalSeconds * 1000);
  handle.unref?.();
  logger.info(`Starting-soon reminders every ${intervalSeconds}s, ${leadMinutes} min ahead`);
  return () => clearInterval(handle);
};
