import app from './app.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { assertRequiredEnv, env } from './config/env.js';
import { logger } from './utils/logger.js';

let server;

const start = async () => {
  try {
    assertRequiredEnv();
  } catch (error) {
    logger.error(error.message);
    process.exit(1);
  }

  try {
    await connectDatabase();
  } catch (error) {
    logger.error('Failed to connect to MongoDB:', error.message);
    process.exit(1);
  }

  server = app.listen(env.port, () => {
    logger.info(`notification-service listening on http://localhost:${env.port} [${env.nodeEnv}]`);
    logger.info(`Docs:   http://localhost:${env.port}/docs`);
    logger.info(`Health: http://localhost:${env.port}${env.apiPrefix}/health`);
    logger.info('Notifications are written by other services via /internal — never by a client');
  });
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
