import mongoose from 'mongoose';

import { isProduction } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

/**
 * The fallback `code` for an error that names none. Every error body carries a
 * top-level `code`, in every service, so a client has one rule: branch on
 * `body.code`, never on `message` (copy, and it changes).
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
  let statusCode = err.statusCode || 500;
  let message = err.message || 'Internal server error';
  let details = err.details;
  /**
   * Only an ApiError's own code counts — a raw library error's string code
   * (ECONNREFUSED, LIMIT_FILE_SIZE) is not a contract, and Mongo's numeric
   * 11000 never qualifies.
   */
  let code = err instanceof ApiError && typeof err.code === 'string' ? err.code : undefined;

  if (err instanceof mongoose.Error.ValidationError) {
    statusCode = 400;
    code = 'VALIDATION_FAILED';
    message = 'Validation failed';
    details = Object.fromEntries(
      Object.entries(err.errors).map(([field, error]) => [field, error.message])
    );
  } else if (err instanceof mongoose.Error.CastError) {
    statusCode = 400;
    code = 'INVALID_VALUE';
    message = `Invalid value for '${err.path}'`;
  } else if (err?.code === 11000) {
    statusCode = 409;
    code = 'DUPLICATE';
    message = 'Duplicate key';
    details = err.keyValue;
  } else if (err?.type === 'entity.parse.failed') {
    code = 'INVALID_JSON';
  }

  if (statusCode >= 500) {
    logger.error(`${req.method} ${req.originalUrl} -`, err.stack || err.message);
  }

  /**
   * Most throwers name their reason in `details.code` (USERNAME_CHANGE_COOLDOWN,
   * HOTSPOT_NOT_FINISHED, …). It is lifted to the top level and also left where
   * it was, so a client already reading `details.code` keeps working.
   */
  code = code ?? (typeof details?.code === 'string' ? details.code : undefined);
  code = code ?? codeForStatus(statusCode);

  res.status(statusCode).json({
    success: false,
    code,
    message: statusCode >= 500 && isProduction ? 'Internal server error' : message,
    ...(details ? { details } : {}),
    ...(isProduction ? {} : { stack: err.stack }),
  });
};
