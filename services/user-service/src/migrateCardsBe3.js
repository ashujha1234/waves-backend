import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Card, PRIMARY_INDEX } from './models/card.model.js';
import { logger } from './utils/logger.js';

/**
 * One-off (BE-3, 3 Dec 2026): swaps the plain { userId, isPrimary } index on
 * cards for the unique partial `one_primary_per_user` index, so the database
 * itself refuses a second primary card for one user.
 *
 * The unique index cannot be built while any user already has two primary
 * cards, so this first lists such users. If there are any, it stops and writes
 * nothing — fix them (keep the newest live one) and run again.
 *
 * Dry run by default. `--write` applies:  npm run migrate:cards-be3 -- --write
 * Idempotent: a second run finds the new index in place and the old one gone.
 */
const WRITE = process.argv.includes('--write');
const OLD_INDEX = 'userId_1_isPrimary_1';

const run = async () => {
  await connectDatabase();
  const col = Card.collection;

  const names = (await col.indexes()).map((index) => index.name);
  const hasOld = names.includes(OLD_INDEX);
  const hasNew = names.includes(PRIMARY_INDEX);
  const clashes = await col
    .aggregate([
      { $match: { isPrimary: true } },
      { $group: { _id: '$userId', cards: { $push: '$_id' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();

  logger.info(
    `[cards BE-3] ${WRITE ? 'WRITE' : 'DRY RUN'} — old index: ${hasOld ? 'present' : 'gone'}, ` +
      `new index: ${hasNew ? 'present' : 'missing'}, users with 2+ primary cards: ${clashes.length}`
  );
  for (const clash of clashes) logger.warn(`[cards BE-3] user ${clash._id} has primary cards ${clash.cards.join(', ')}`);

  if (WRITE) {
    if (clashes.length > 0) throw new Error('users with 2+ primary cards — fix them first; nothing written');
    if (!hasNew) {
      await col.createIndex(
        { userId: 1 },
        { name: PRIMARY_INDEX, unique: true, partialFilterExpression: { isPrimary: true } }
      );
    }
    if (hasOld) await col.dropIndex(OLD_INDEX);
    logger.info('[cards BE-3] done');
  }

  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('[cards BE-3] migration failed:', error.message);
  await mongoose.connection.close().catch(() => {});
  process.exit(1);
});
