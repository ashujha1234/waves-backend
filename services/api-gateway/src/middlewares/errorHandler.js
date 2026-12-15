import { isProduction } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * The fallback `code` for an error the gateway raises itself (404 route, bad
 * JSON). Same table as every service, so a client sees one contract: every
 * error body carries a top-level `code`.
 */
const STATUS_CODES = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'UNPROCESSABLE',
  429: 'RATE_LIMITED',
  502: 'UPSTREAM_UNAVAILABLE',
  503: 'SERVICE_UNAVAILABLE',
  504: 'UPSTREAM_TIMEOUT',
};

const codeForStatus = (status) =>
  STATUS_CODES[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED');

// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, next) => {
  const statusCode = err.statusCode || 500;

  if (statusCode >= 500) {
    logger.error(`${req.method} ${req.originalUrl} -`, err.stack || err.message);
  }

  let code = err instanceof ApiError && typeof err.code === 'string' ? err.code : undefined;
  if (!code && err?.type === 'entity.parse.failed') code = 'INVALID_JSON';
  code = code ?? (typeof err.details?.code === 'string' ? err.details.code : undefined);
  code = code ?? codeForStatus(statusCode);

  res.status(statusCode).json({
    success: false,
    code,
    message:
      statusCode >= 500 && isProduction ? 'Internal server error' : err.message || 'Gateway error',
    ...(err.details ? { details: err.details } : {}),
    ...(isProduction ? {} : { stack: err.stack }),
  });
};
