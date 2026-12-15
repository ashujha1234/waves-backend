import { Requirement } from '../models/catalog.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { buildPublicUrl } from './storage.js';

/**
 * Whether anything still points at a requirement icon file.
 *
 * One file can be a row's fallback icon, an activity pairing's own icon and the
 * frozen `iconUrl` on hotspots created while it was current — all at once. A file
 * is only safe to delete when none of the three reference it, or a tile 404s.
 */
export const isRequirementIconInUse = async (key) => {
  if (!key) return false;
  if (await Requirement.exists({ iconKey: key })) return true;
  if (await Requirement.exists({ 'activities.iconKey': key })) return true;
  return Boolean(await Hotspot.exists({ 'requirements.iconUrl': buildPublicUrl(key) }));
};
