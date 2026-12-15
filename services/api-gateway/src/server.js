import app from './app.js';
import { env } from './config/env.js';
import { mountSocketUpgrades } from './middlewares/proxy.js';
import { logger } from './utils/logger.js';

let server;

const shutdown = async (signal) => {
  logger.warn(`${signal} received, shutting down`);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(0);
};

['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => shutdown(signal)));

process.on('unhandledRejection', (reason) => logger.error('Unhandled rejection:', reason));
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  process.exit(1);
});

// The gateway has no database, so it starts even when downstream services are
// still booting — /health reports which ones are not answering yet.
server = app.listen(env.port, () => {
  logger.info(`Gateway listening on http://localhost:${env.port} [${env.nodeEnv}]`);
  logger.info(`Docs:   http://localhost:${env.port}/docs`);
  logger.info(`Health: http://localhost:${env.port}${env.apiPrefix}/health`);
});
// Every proxy mount (one per service path, ~40) subscribes once to the server's
// 'close' event to shut its proxy down — expected, not a leak, so lift Node's
// default warning threshold of 10.
server.setMaxListeners(100);
mountSocketUpgrades(server);
