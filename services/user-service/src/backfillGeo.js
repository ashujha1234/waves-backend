import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Profile } from './models/profile.model.js';
import { logger } from './utils/logger.js';

/**
 * One-off: builds `location.point` for profiles saved before the field existed.
 *
 * The pre-save hook keeps it in sync from here on, but a hook only fires on save
 * — every profile already in the database has lat/lng and no GeoJSON, so no
 * proximity query would find them.
 *
 * Idempotent: it derives the point from the coordinates rather than adding to
 * anything, so running it twice changes nothing. Run with `npm run backfill:geo`.
 */
const run = async () => {
  await connectDatabase();

  const profiles = await Profile.find({
    'location.coordinates.lat': { $ne: null },
    'location.coordinates.lng': { $ne: null },
  }).select('userId location');

  let updated = 0;
  for (const profile of profiles) {
    const { lat, lng } = profile.location.coordinates;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    await Profile.updateOne(
      { _id: profile._id },
      { $set: { 'location.point': { type: 'Point', coordinates: [lng, lat] } } }
    );
    updated += 1;
  }

  const withPoint = await Profile.countDocuments({ 'location.point': { $exists: true } });
  const total = await Profile.countDocuments({});

  logger.info(`Backfilled ${updated} profiles. ${withPoint}/${total} now have coordinates.`);

  await disconnectDatabase();
  process.exit(0);
};

run().catch(async (error) => {
  logger.error('Backfill failed:', error.message);
  await mongoose.connection.close().catch(() => {});
  process.exit(1);
});
