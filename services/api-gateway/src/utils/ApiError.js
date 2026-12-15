export class ApiError extends Error {
  /**
   * `code` is the machine-readable reason clients branch on. Leave it out and
   * the error handler falls back to `details.code`, then to one derived from
   * the status (NOT_FOUND, CONFLICT, …), so every error body carries one.
   */
  constructor(statusCode, message, details = undefined, code = undefined) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.details = details;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);
  }
}
