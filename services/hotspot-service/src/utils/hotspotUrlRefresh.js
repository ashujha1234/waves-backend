import { Requirement } from '../models/catalog.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { getInterestImages } from '../services/userInternal.client.js';
import { buildRequirementIconUrl } from './storage.js';

/**
 * Hotspots keep frozen copies of two image URLs: each requirement's `iconUrl`
 * and the activity's `imageUrl`. Frozen so a hotspot reads the same after the
 * catalog changes — but a URL is also a host, and when storage moves (new
 * tunnel, local disk to Azure) every copy points at a place that no longer
 * answers. These rewrite only the URLs; labels and flags stay frozen.
 *
 * Each write sets one array element or one field, matched on what was read, so
 * an edit a host makes meanwhile is never overwritten by a stale copy.
 */

const BATCH = 500;

/** Re-derives every hotspot's requirement `iconUrl` from the catalog. */
export const refreshRequirementIconUrls = async () => {
  const rows = await Requirement.find({});
  const byId = new Map(rows.map((row) => [String(row._id), row]));

  let updated = 0;
  let ops = [];
  const flush = async () => {
    if (ops.length) await Hotspot.bulkWrite(ops, { ordered: false });
    ops = [];
  };

  const cursor = Hotspot.find({ 'requirements.0': { $exists: true } })
    .select('requirements activity')
    .lean()
    .cursor();

  for await (const hotspot of cursor) {
    let changed = false;
    hotspot.requirements.forEach((item, index) => {
      const row = byId.get(String(item.id));
      if (!row) return;
      const iconUrl = buildRequirementIconUrl(row.iconKeyFor(hotspot.activity?.slug));
      if (iconUrl === item.iconUrl) return;
      changed = true;
      ops.push({
        updateOne: {
          filter: { _id: hotspot._id, [`requirements.${index}.id`]: item.id },
          update: { $set: { [`requirements.${index}.iconUrl`]: iconUrl } },
        },
      });
    });
    if (changed) updated += 1;
    if (ops.length >= BATCH) await flush();
  }
  await flush();
  return updated;
};

/**
 * Re-derives every hotspot's `activity.imageUrl` from user-service.
 *
 * Returns null when user-service could not be asked (no INTERNAL_API_KEY, or it
 * is down) — nothing is rewritten then, rather than nulling every image.
 */
export const refreshActivityImageUrls = async () => {
  const images = await getInterestImages();
  if (!images) return null;
  const byId = new Map(images.map((item) => [item.id, item.imageUrl ?? null]));

  let ops = [];
  let updated = 0;
  const flush = async () => {
    if (ops.length) await Hotspot.bulkWrite(ops, { ordered: false });
    ops = [];
  };

  const cursor = Hotspot.find({ 'activity.id': { $exists: true, $ne: null } })
    .select('activity')
    .lean()
    .cursor();

  for await (const hotspot of cursor) {
    const id = String(hotspot.activity.id);
    if (!byId.has(id)) continue;
    const imageUrl = byId.get(id);
    if (imageUrl === (hotspot.activity.imageUrl ?? null)) continue;
    ops.push({
      updateOne: {
        filter: { _id: hotspot._id, 'activity.id': hotspot.activity.id },
        update: { $set: { 'activity.imageUrl': imageUrl } },
      },
    });
    updated += 1;
    if (ops.length >= BATCH) await flush();
  }
  await flush();
  return updated;
};
