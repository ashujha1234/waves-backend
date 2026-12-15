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
    return next(new ApiError(400, 'Validation failed', details, 'VALIDATION_FAILED'));
  }

  req.body = result.data;
  return next();
};
