import app from './app.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { assertRequiredEnv, env } from './config/env.js';
import { startHoldSweeper } from './utils/holds.js';
import { logger } from './utils/logger.js';
import { startRefundRetrier } from './utils/refunds.js';
import { startReportHoldSweeper } from './utils/reportHold.js';
import { startStartingSoonReminders } from './utils/startingSoon.js';
import { ensureStorageDirs } from './utils/storage.js';

let server;
let stopSweeper = () => {};
let stopRefundRetrier = () => {};
let stopReportHolds = () => {};
let stopStartingSoon = () => {};

const start = async () => {
  try {
    assertRequiredEnv({ warn: (message) => logger.warn(message) });
  } catch (error) {
    logger.error(error.message);
    process.exit(1);
  }

  try {
    await ensureStorageDirs();
  } catch (error) {
    logger.error('Failed to prepare upload directories:', error.message);
    process.exit(1);
  }

  try {
    await connectDatabase();
  } catch (error) {
    logger.error('Failed to connect to MongoDB:', error.message);
    process.exit(1);
  }

  // Started after the database is up, because its first tick may fire before
  // the first request does.
  // HOTSPOT_TIMERS_ENABLED=false on every instance but one — see config/env.js.
  if (env.timersEnabled) {
    stopSweeper = startHoldSweeper({
      intervalSeconds: env.sweeper.intervalSeconds,
      reminderHours: env.hotspot.holdReminderHours,
    });
    stopRefundRetrier = startRefundRetrier(env.refundRetry);
    stopReportHolds = startReportHoldSweeper(env.reportHold);
    stopStartingSoon = startStartingSoonReminders(env.startingSoon);
  } else {
    logger.info('Background timers off on this instance (HOTSPOT_TIMERS_ENABLED=false)');
  }

  server = app.listen(env.port, () => {
    logger.info(`hotspot-service listening on http://localhost:${env.port} [${env.nodeEnv}]`);
    logger.info(`Docs:   http://localhost:${env.port}/docs`);
    logger.info(`Health: http://localhost:${env.port}${env.apiPrefix}/health`);
    logger.info(`Reads catalogs and profiles from ${env.userService.url}`);
  });
};

const shutdown = async (signal) => {
  logger.warn(`${signal} received, shutting down`);

  stopSweeper();
  stopRefundRetrier();
  stopReportHolds();
  stopStartingSoon();

  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }

  try {
    await disconnectDatabase();
  } catch (error) {
    logger.error('Error closing MongoDB connection:', error.message);
  }

  process.exit(0);
};

['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => shutdown(signal)));

process.on('unhandledRejection', (reason) => logger.error('Unhandled rejection:', reason));
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  process.exit(1);
});

start();
