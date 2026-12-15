import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Turns coordinates into "Mumbai, India" — the "Auto-detected" chip beside the
 * Location field on Edit Profile.
 *
 * Needs a third party, so the provider is a URL template configured per
 * deployment rather than a vendor chosen in code. `{lat}`, `{lng}` and `{key}`
 * are substituted; anything else in the template is passed through, which is what
 * lets one setting cover providers with quite different query shapes.
 *
 * With nothing configured this reports `configured: false` rather than guessing.
 * A wrong city silently written onto somebody's profile is worse than an empty
 * field, and there is no fallback that is better than saying so.
 *
 * The response is normalised down to city and country and nothing else. A
 * reverse-geocode result typically carries a street address, and the profile
 * stores a city — passing the rest through would put a precise home address one
 * careless assignment away from a public field.
 */
const CANDIDATE_CITY_KEYS = ['city', 'town', 'village', 'suburb', 'county', 'state_district', 'state'];

const pickCity = (address) => {
  for (const key of CANDIDATE_CITY_KEYS) {
    if (address?.[key]) return String(address[key]);
  }
  return null;
};

export const reverseGeocode = async (lat, lng) => {
  if (!env.geocoding.reverseUrl) {
    return { configured: false, city: null, country: null, countryName: null };
  }

  const url = env.geocoding.reverseUrl
    .replaceAll('{lat}', encodeURIComponent(String(lat)))
    .replaceAll('{lng}', encodeURIComponent(String(lng)))
    .replaceAll('{key}', encodeURIComponent(env.geocoding.apiKey ?? ''));

  try {
    const response = await fetch(url, {
      headers: {
        // Nominatim and several others reject requests without one, and a
        // truthful agent string is the polite way to use a shared service.
        'user-agent': 'chum-user-service/1.0',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(env.geocoding.timeoutMs),
    });

    if (!response.ok) {
      logger.warn(`Reverse geocode returned ${response.status}`);
      return { configured: true, city: null, country: null, countryName: null };
    }

    const body = await response.json();
    // Tolerates the two common shapes — a top-level `address` object, or the
    // first entry of a `results` array — without pretending to support every
    // provider. Anything unrecognised comes back empty rather than mangled.
    const address = body?.address ?? body?.results?.[0]?.components ?? {};

    return {
      configured: true,
      city: pickCity(address),
      country: (address.country_code ?? address.countryCode ?? null)?.toUpperCase() ?? null,
      countryName: address.country ?? null,
    };
  } catch (error) {
    logger.warn('Reverse geocode failed:', error.message);
    return { configured: true, city: null, country: null, countryName: null };
  }
};
