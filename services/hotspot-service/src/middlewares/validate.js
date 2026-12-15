import { ApiError } from '../utils/ApiError.js';

/**
 * Validates req.body against a zod schema and replaces it with the parsed value,
 * so controllers only ever see trimmed, typed, known fields.
 */
export const validate = (schema) => (req, res, next) => {
  const result = schema.safeParse(req.body);

  if (!result.success) {
    const details = Object.fromEntries(
      result.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message])
    );

    /**
     * The first issue becomes the message, rather than a flat "Validation
     * failed".
     *
     * Every schema in this service words its own errors for the person who will
     * read them — "A paid hotspot needs a total cost above zero", not
     * "custom". Burying those in `details` and showing a generic sentence at the
     * top meant a client toasting `message` displayed nothing useful, and the
     * good sentence went unread.
     *
     * `details` still carries the full field-by-field map for a form that wants
     * to mark individual inputs.
     */
    const [first] = result.error.issues;
    const field = first.path.join('.');
    const message = field ? `${field}: ${first.message}` : first.message;

    return next(new ApiError(400, message, details, 'VALIDATION_FAILED'));
  }

  req.body = result.data;
  return next();
};
