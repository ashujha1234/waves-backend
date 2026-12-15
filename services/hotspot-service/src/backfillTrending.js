import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Hotspot } from './models/hotspot.model.js';
import { SavedHotspot } from './models/savedHotspot.model.js';
import { logger } from './utils/logger.js';
import { rescoreOnly } from './utils/trending.js';

/**
 * One-off: gives hotspots created before trending existed a real `savedCount`
 * and score.
 *
 * `savedCount` is a counter that was introduced after the rows it counts, so it
 * has to be derived once from the SavedHotspot collection. Everything after this
 * is maintained incrementally on save and unsave.
 *
 * Idempotent — it recomputes from the source rows rather than adding to what is
 * there, so running it twice is harmless. Run with `npm run backfill:trending`.
 */
const run = async () => {
  await connectDatabase();

  const counts = await SavedHotspot.aggregate([
    { $group: { _id: '$hotspot', total: { $sum: 1 } } },
  ]);

  const byId = new Map(counts.map((row) => [String(row._id), row.total]));
  const hotspots = await Hotspot.find({}).select('_id').lean();

  let updated = 0;
  for (const { _id } of hotspots) {
    await Hotspot.updateOne(
      { _id },
      { $set: { savedCount: byId.get(String(_id)) ?? 0 } }
    );
    // Second pass as a pipeline update, so the score is computed server-side
    // from the counts that were just written.
    await Hotspot.updateOne({ _id }, rescoreOnly());
    updated += 1;
  }

  logger.info(`Backfilled ${updated} hotspots (${byId.size} had saves)`);

  await disconnectDatabase();
  process.exit(0);
};

run().catch(async (error) => {
  logger.error('Backfill failed:', error.message);
  await mongoose.connection.close().catch(() => {});
  process.exit(1);
});
