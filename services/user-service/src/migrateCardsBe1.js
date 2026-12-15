import mongoose from 'mongoose';

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { Card, LEGACY_CARD_KINDS } from './models/card.model.js';
import { logger } from './utils/logger.js';

/**
 * One-off (BE-1, 3 Dec 2026): brings cards saved before Card Studio up to the new
 * model.
 *
 * - `kind` personal / social → `general` (professional stays professional)
 * - no `status` → `published`, with `publishedAt` = `createdAt`
 * - rows with `isPrivate: true` → `visibility: 'hidden'`; other rows get `public`
 * - users with live cards but no primary → their newest live card becomes primary
 *
 * Reads work without it (the API maps old kinds and old private rows on the way
 * out); this makes the stored data match so queries and admin views agree.
 *
 * Dry run by default — prints what it would change and writes nothing. Pass
 * `--write` to apply:  npm run migrate:cards-be1 -- --write
 * Idempotent: a second run finds nothing to change.
 */
const WRITE = process.argv.includes('--write');

const run = async () => {
  await connectDatabase();
  const col = Card.collection;

  const legacyKind = await col.countDocuments({ kind: { $in: LEGACY_CARD_KINDS } });
  const noStatus = await col.countDocuments({ status: { $exists: false } });
  const oldRows = await col.countDocuments({ fields: { $elemMatch: { visibility: { $exists: false } } } });

  const live = { isActive: true, status: { $ne: 'draft' } };
  const usersWithLive = await col.distinct('userId', live);
  const usersWithPrimary = new Set(await col.distinct('userId', { ...live, isPrimary: true }));
  const needPrimary = usersWithLive.filter((id) => !usersWithPrimary.has(id));

  logger.info(
    `[cards BE-1] ${WRITE ? 'WRITE' : 'DRY RUN'} — legacy kind: ${legacyKind}, no status: ${noStatus}, ` +
      `cards with old rows: ${oldRows}, users needing a primary: ${needPrimary.length}`
  );

  if (WRITE) {
    await col.updateMany({ kind: { $in: LEGACY_CARD_KINDS } }, { $set: { kind: 'general' } });
    await col.updateMany({ status: { $exists: false } }, [
      { $set: { status: 'published', publishedAt: { $ifNull: ['$publishedAt', '$createdAt'] } } },
    ]);
    await col.updateMany({ fields: { $elemMatch: { visibility: { $exists: false } } } }, [
      {
        $set: {
          fields: {
            $map: {
              input: '$fields',
              as: 'f',
              in: {
                $mergeObjects: [
                  '$$f',
                  {
                    visibility: { $ifNull: ['$$f.visibility', { $cond: ['$$f.isPrivate', 'hidden', 'public'] }] },
                  },
                ],
              },
            },
          },
        },
      },
    ]);
    for (const userId of needPrimary) {
      const next = await col.find({ userId, ...live }).sort({ publishedAt: -1, createdAt: -1 }).limit(1).next();
      if (next) await col.updateOne({ _id: next._id }, { $set: { isPrimary: true } });
    }
    logger.info('[cards BE-1] done');
  }

  await disconnectDatabase();
};

run().catch(async (error) => {
  logger.error('[cards BE-1] migration failed:', error.message);
  await mongoose.connection.close().catch(() => {});
  process.exit(1);
});
