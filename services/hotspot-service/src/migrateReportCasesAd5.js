import { connectDatabase, disconnectDatabase } from './config/db.js';
import { HotspotReport } from './models/hotspotReport.model.js';
import { logger } from './utils/logger.js';
import { ensureCaseFields } from './utils/reportCase.js';

/**
 * AD-5 one-off: gives reports filed before case handling a case number
 * (R-4401…), a starting severity from the reason, and a "Report filed" line.
 * Idempotent — fills only what is missing. `npm run migrate:report-cases-ad5`.
 */
const run = async () => {
  await connectDatabase();
  // Adds the caseRef index only; never drops an index.
  await HotspotReport.createIndexes();
  const rows = await HotspotReport.find({ $or: [{ caseRef: { $exists: false } }, { severity: null }, { activity: { $size: 0 } }] })
    .sort({ createdAt: 1 })
    .lean();
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    await ensureCaseFields(row);
  }
  logger.info(`AD-5: ${rows.length} report(s) given case fields`);
  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('AD-5 migration failed:', error);
  await disconnectDatabase().catch(() => {});
  process.exit(1);
});
