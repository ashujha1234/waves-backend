import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * The hotspot half of GET /search, read from hotspot-service's own listing with
 * the caller's token — so its visibility rules (connections-only, private) apply
 * exactly as they do on the Home feed. A service credential here would let search
 * show hotspots the discovery feed hides.
 *
 * With lat/lng the call carries them without a radius: hotspot-service then
 * measures `distanceKm` (the "1.2 km" on the result row) and orders the matches
 * nearest first, but filters nothing out. A search is a lookup by name, so a
 * hotspot in another city must still be found (it used to vanish behind a
 * 500 km radius).
 *
 * Returns `null` on any failure rather than throwing, so a hotspot-service
 * outage leaves the People section of search working instead of failing both.
 */
export const searchHotspots = async (token, { query, lat, lng, page = 1, limit }) => {
  const params = new URLSearchParams({ search: query, page: String(page), limit: String(limit) });
  if (lat !== undefined && lng !== undefined) {
    params.set('lat', String(lat));
    params.set('lng', String(lng));
  }

  try {
    const response = await fetch(`${env.hotspotService.url}${env.apiPrefix}/hotspots?${params}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(env.hotspotService.timeoutMs),
    });

    if (!response.ok) {
      logger.warn(`hotspot-service returned ${response.status} for a search`);
      return null;
    }

    const body = await response.json();
    return { items: body.data ?? [], total: body.meta?.total ?? null };
  } catch (error) {
    logger.warn('Could not search hotspots:', error.message);
    return null;
  }
};
