import { getDatabaseState, pingDatabase } from '../config/db.js';
import { env } from '../config/env.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const SERVICE = 'notification-service';

export const getHealth = asyncHandler(async (req, res) => {
  const reachable = await pingDatabase();

  res.status(reachable ? 200 : 503).json({
    status: reachable ? 'ok' : 'degraded',
    service: SERVICE,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    environment: env.nodeEnv,
    database: { state: getDatabaseState(), reachable },
  });
});

export const getLiveness = (req, res) => {
  res.status(200).json({
    status: 'alive',
    service: SERVICE,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
};

export const getReadiness = asyncHandler(async (req, res) => {
  const reachable = await pingDatabase();

  res.status(reachable ? 200 : 503).json({
    status: reachable ? 'ready' : 'not_ready',
    service: SERVICE,
    checks: { database: reachable ? 'up' : 'down' },
    timestamp: new Date().toISOString(),
  });
});
