import mongoose from 'mongoose';

import { isProduction } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { logger } from '../utils/logger.js';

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
  // Errors thrown as plain ApiErrors carry no code; everything a user can
  // actually trigger comes from utils/errors.js and does.
  // Only an ApiError's own code is a contract; a raw library error's string
  // code (ECONNREFUSED) falls through to INTERNAL_ERROR like every service.
  let code = err instanceof ApiError && typeof err.code === 'string' ? err.code : undefined;

  if (err instanceof mongoose.Error.ValidationError) {
    statusCode = 400;
    code = 'VALIDATION_FAILED';
    // Surface the first field message rather than a generic "Validation failed".
    // A schema message is already specific ("Password must be at least 8
    // characters"), and it is what the user needs to read.
    const fields = Object.fromEntries(
      Object.entries(err.errors).map(([field, error]) => [field, error.message])
    );
    message = Object.values(fields)[0] ?? 'Please check the highlighted fields.';
    details = { fields, action: 'retry' };
  } else if (err instanceof mongoose.Error.CastError) {
    statusCode = 400;
    code = 'INVALID_VALUE';
    message = 'Something in that request was not valid.';
    details = { field: err.path, action: 'retry' };
  } else if (err?.code === 11000) {
    statusCode = 409;
    code = 'DUPLICATE';
    message = 'That already exists.';
    details = { fields: err.keyValue, action: 'retry' };
  } else if (err?.type === 'entity.parse.failed') {
    code = 'INVALID_JSON';
  }

  // Every error body carries a top-level `code`, in every service — the same
  // status table the other services fall back to.
  code = code ?? (typeof details?.code === 'string' ? details.code : undefined);
  code = code ?? codeForStatus(statusCode);

  if (statusCode >= 500) {
    logger.error(`${req.method} ${req.originalUrl} -`, err.stack || err.message);
  }

  // A 429 without this header is a cooldown the client has to guess at.
  if (Number.isFinite(details?.retryAfterSeconds)) {
    res.set('Retry-After', String(details.retryAfterSeconds));
  }

  res.status(statusCode).json({
    success: false,
    ...(code ? { code } : {}),
    message:
      statusCode >= 500 && isProduction
        ? 'Something went wrong on our side. Please try again.'
        : message,
    ...(details ? { details } : {}),
    ...(isProduction ? {} : { stack: err.stack }),
  });
};
