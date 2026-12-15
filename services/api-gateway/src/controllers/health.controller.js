import { env } from '../config/env.js';
import { SERVICE_REGISTRY } from '../config/services.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const DOWNSTREAM_TIMEOUT_MS = 3000;

const probe = async (service) => {
  const started = process.hrtime.bigint();
  try {
    const response = await fetch(`${service.target}${service.healthPath}`, {
      signal: AbortSignal.timeout(DOWNSTREAM_TIMEOUT_MS),
    });
    const latencyMs = Number(process.hrtime.bigint() - started) / 1e6;

    return {
      name: service.name,
      status: response.ok ? 'up' : 'degraded',
      httpStatus: response.status,
      latencyMs: Math.round(latencyMs),
    };
  } catch (error) {
    return {
      name: service.name,
      status: 'down',
      error: error.name === 'TimeoutError' ? 'timeout' : error.message,
    };
  }
};

export const getHealth = asyncHandler(async (req, res) => {
  const services = await Promise.all(SERVICE_REGISTRY.map(probe));
  const allUp = services.every((service) => service.status === 'up');

  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'ok' : 'degraded',
    service: 'api-gateway',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    environment: env.nodeEnv,
    services,
  });
});

export const getLiveness = (req, res) => {
  res.status(200).json({
    status: 'alive',
    service: 'api-gateway',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
};

export const getReadiness = asyncHandler(async (req, res) => {
  const services = await Promise.all(SERVICE_REGISTRY.map(probe));
  const allUp = services.every((service) => service.status === 'up');

  res.status(allUp ? 200 : 503).json({
    status: allUp ? 'ready' : 'not_ready',
    checks: Object.fromEntries(services.map((service) => [service.name, service.status])),
    timestamp: new Date().toISOString(),
  });
});
