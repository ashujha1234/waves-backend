import http from 'node:http';

import app from './app.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { assertRequiredEnv, env } from './config/env.js';
import { startUploadSweeper } from './services/attachments.js';
import { startCallSweeper } from './services/calls.js';
import { startHotspotSweeper } from './services/hotspotChat.js';
import { startScheduler } from './services/scheduled.js';
import { startSupportSweeper } from './services/support.js';
import { attachSocket, closeSocket } from './socket/index.js';
import { logger } from './utils/logger.js';
import { ensureStorageDirs } from './utils/storage.js';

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
    // Slice 6b: uploads no message claimed within a day are removed hourly.
    startUploadSweeper();
    // Slice 7: sends scheduled messages when they are due.
    startScheduler();
    // Slice 8: hotspot groups go read-only 24 h after the event.
    startHotspotSweeper();
    // Slice 9: ring timeouts, silent phones, "Remind me".
    startCallSweeper();
    startSupportSweeper();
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

  // A plain http server rather than app.listen, because socket.io attaches to
  // the server, not to the express app.
  server = http.createServer(app);
  attachSocket(server);

  server.listen(env.port, () => {
    logger.info(`chat-service listening on http://localhost:${env.port} [${env.nodeEnv}]`);
    logger.info(`Docs:   http://localhost:${env.port}/docs`);
    logger.info(`Health: http://localhost:${env.port}${env.apiPrefix}/health`);
    logger.info(`Reads profiles, blocks and privacy from ${env.userService.url}`);
  });
};

const shutdown = async (signal) => {
  logger.warn(`${signal} received, shutting down`);

  // Closes every socket and the http server under it.
  await closeSocket();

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
