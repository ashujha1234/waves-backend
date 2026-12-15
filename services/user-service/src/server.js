import app from './app.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { assertRequiredEnv, env } from './config/env.js';
import { logger } from './utils/logger.js';
import { ensureStorageDirs } from './utils/storage.js';
import { purgeExpiredFiles } from './controllers/sharedFile.controller.js';

let server;

const start = async () => {
  try {
    assertRequiredEnv();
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

  server = app.listen(env.port, () => {
    logger.info(`user-service listening on http://localhost:${env.port} [${env.nodeEnv}]`);
    logger.info(`Docs:   http://localhost:${env.port}/docs`);
    logger.info(`Health: http://localhost:${env.port}${env.apiPrefix}/health`);
  });

  // QR file share: delete the bytes of shares expired more than 7 days ago.
  const sweep = () => purgeExpiredFiles().catch((error) => logger.error('File purge sweep failed:', error.message));
  setTimeout(sweep, 60_000).unref();
  setInterval(sweep, 60 * 60_000).unref();
};

const shutdown = async (signal) => {
  logger.warn(`${signal} received, shutting down`);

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
