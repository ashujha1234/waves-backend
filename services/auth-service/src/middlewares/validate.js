import { validationFailed } from '../utils/errors.js';

/**
 * Validates req.body against a zod schema and replaces it with the parsed value,
 * so controllers only ever see trimmed, typed, known fields.
 *
 * The response carries the first field's own message as `message`, and every
 * field's message under `details.fields`. "Validation failed" is useless on a
 * screen; "Enter a valid email address" can be shown as-is, and the per-field
 * map lets the client mark the right input red.
 */
export const validate = (schema) => (req, res, next) => {
  const result = schema.safeParse(req.body);

  if (!result.success) {
    const fields = Object.fromEntries(
      result.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message])
    );

    return next(validationFailed(Object.values(fields)[0], fields));
  }

  req.body = result.data;
  return next();
};
