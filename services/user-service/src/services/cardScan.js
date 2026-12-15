import { CARD_SCAN_NOTIFY_EVERY_MS, CardScan } from '../models/cardScan.model.js';
import { CardStatDay, STAT_DAY_KEEP_MS, dayKey } from '../models/cardStatDay.model.js';
import { Profile } from '../models/profile.model.js';
import { logger } from '../utils/logger.js';
import { buildPublicUrl } from '../utils/storage.js';
import { notify } from './notification.client.js';

const CAMERA = new Set(['qr', 'checkin']);

/**
 * Card activity by day (BE-11). A viewer is one view a day, and one scan a day
 * if they used the camera; each is claimed atomically on their scan row
 * (`viewDay` / `scanDay`), so parallel opens count once. The day's source is
 * how they first reached it that day.
 */
const countDay = async ({ slug, ref }, viewerId, via, now) => {
  const day = dayKey(now);
  const viewed = await CardScan.updateOne({ slug, viewerId, viewDay: { $ne: day } }, { $set: { viewDay: day } });
  const scanned = CAMERA.has(via)
    ? await CardScan.updateOne({ slug, viewerId, scanDay: { $ne: day } }, { $set: { scanDay: day } })
    : { modifiedCount: 0 };
  const inc = {};
  if (viewed.modifiedCount === 1) {
    inc.views = 1;
    inc[`via.${via}`] = 1;
  }
  if (scanned.modifiedCount === 1) inc.scans = 1;
  if (!Object.keys(inc).length) return;

  const filter = { slug, day };
  const update = {
    $inc: inc,
    $setOnInsert: {
      cardId: ref.cardId ?? null,
      teamMemberId: ref.teamMemberId ?? null,
      ownerId: ref.ownerId,
      expiresAt: new Date(now.getTime() + STAT_DAY_KEEP_MS),
    },
  };
  await CardStatDay.updateOne(filter, update, { upsert: true }).catch((error) => {
    if (error?.code !== 11000) throw error;
    return CardStatDay.updateOne(filter, { $inc: inc });
  });
};

/**
 * Notes that `viewerId` opened a card (BE-10) and, at most once a day per
 * viewer per card, tells the person on it: `card_scanned`, with the viewer as
 * actor. Rows for the same card group while unread ("Priya and 2 others
 * scanned your Cricket card"). The owner's Settings → Notifications → "Card
 * scanned" switch is applied by notification-service.
 *
 * Not told: opening it again from your own Received list (`saved`), and a
 * hotspot host scanning an attendee at check-in (`checkin`) — the attendee is
 * standing there being checked in. Both still count.
 *
 * Never throws: a counter must not be the reason a card fails to open.
 *
 * @param {{ slug: string, ref: { cardId, teamMemberId, ownerId }, title?: string }} target
 */
export const recordCardScan = async (target, viewerId, via = 'link') => {
  try {
    const { slug, ref } = target;
    if (!viewerId || !ref?.ownerId || ref.ownerId === viewerId) return;
    const now = new Date();

    await CardScan.updateOne(
      { slug, viewerId },
      {
        $inc: { count: 1, scans: CAMERA.has(via) ? 1 : 0 },
        $set: { lastAt: now, via },
        $setOnInsert: {
          firstAt: now,
          cardId: ref.cardId ?? null,
          teamMemberId: ref.teamMemberId ?? null,
          ownerId: ref.ownerId,
          notifiedAt: null,
        },
      },
      { upsert: true }
    ).catch(async (error) => {
      // Two opens at the same instant: the other one created the row.
      if (error?.code !== 11000) throw error;
      await CardScan.updateOne({ slug, viewerId }, { $inc: { count: 1, scans: CAMERA.has(via) ? 1 : 0 }, $set: { lastAt: now, via } });
    });

    await countDay(target, viewerId, via, now);

    if (via === 'saved' || via === 'checkin') return;

    // Claim today's notice atomically, so two opens at once send one.
    const cutoff = new Date(now.getTime() - CARD_SCAN_NOTIFY_EVERY_MS);
    const claimed = await CardScan.updateOne(
      { slug, viewerId, $or: [{ notifiedAt: null }, { notifiedAt: { $lt: cutoff } }] },
      { $set: { notifiedAt: now } }
    );
    if (claimed.modifiedCount !== 1) return;

    const viewer = await Profile.findOne({ userId: viewerId }).select('userId displayName fullName username avatarKey').lean();
    const name = viewer?.displayName || viewer?.fullName || 'Someone';
    // "your Cricket card"; the default title says nothing, so plain "your card".
    const what = target.title && target.title !== 'My card' ? `your ${target.title} card` : 'your card';
    const verb = CAMERA.has(via) ? 'scanned' : 'opened';
    notify({
      userId: ref.ownerId,
      type: 'card_scanned',
      actor: {
        userId: viewerId,
        displayName: viewer?.displayName || viewer?.fullName || null,
        username: viewer?.username ?? null,
        avatarUrl: buildPublicUrl(viewer?.avatarKey),
      },
      subject: {
        kind: 'card',
        id: String(ref.cardId ?? ref.teamMemberId),
        preview: `${name} ${verb} ${what}`.slice(0, 160),
      },
      // Opens the viewer's profile (the app's /users/<userId> route) — the next step is usually Connect.
      deepLink: `/users/${viewerId}`,
      groupKey: `card_scanned:${slug}`,
      meta: { via, cardTitle: target.title ?? null, team: Boolean(ref.teamMemberId) },
    });
  } catch (error) {
    logger.warn('card scan not recorded', target?.slug, error?.message);
  }
};
