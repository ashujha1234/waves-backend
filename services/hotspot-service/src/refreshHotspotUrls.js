import { connectDatabase, disconnectDatabase } from './config/db.js';
import { logger } from './utils/logger.js';
import { refreshActivityImageUrls, refreshRequirementIconUrls } from './utils/hotspotUrlRefresh.js';

/**
 * Rewrites the image URLs hotspots keep frozen copies of — each requirement's
 * icon and the activity's image — so they point at where storage is now.
 *
 *   npm run refresh:hotspot-urls
 *
 * Run it after anything that changes a public file URL without changing the
 * file's key: switching STORAGE_DRIVER to azure, a new AZURE_PUBLIC_URL / CDN,
 * or a new PUBLIC_BASE_URL host. Uploads nothing; safe to run
 * any number of times.
 *
 * Requirement icons come from this service's own catalog. Activity images come
 * from user-service over its internal route, so this service needs
 * INTERNAL_API_KEY and USER_SERVICE_URL set and user-service already running on
 * the new storage settings — run it after restarting user-service, not before,
 * or it copies the old URLs back.
 */
const run = async () => {
  await connectDatabase();

  const requirements = await refreshRequirementIconUrls();
  logger.info(`Requirement icon URLs refreshed on ${requirements} hotspot(s)`);

  const activities = await refreshActivityImageUrls();
  if (activities === null) {
    logger.warn(
      'Activity image URLs NOT refreshed: user-service internal route unreachable ' +
        '(check INTERNAL_API_KEY, USER_SERVICE_URL, and that user-service is running).'
    );
    process.exitCode = 1;
  } else {
    logger.info(`Activity image URLs refreshed on ${activities} hotspot(s)`);
  }

  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('Hotspot URL refresh failed:', error.message);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
