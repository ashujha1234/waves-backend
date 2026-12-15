export class ApiError extends Error {
  /**
   * `code` is the stable identifier a client switches on. `message` is the
   * sentence a user reads, and is free to change — wording improvements and
   * translations must not break callers, which is exactly what happens when a
   * client matches on message text.
   *
   * See utils/errors.js for the catalogue; throwing a bare ApiError still works
   * and simply carries no code.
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
