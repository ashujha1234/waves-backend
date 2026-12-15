import mongoose from 'mongoose';

import { Hotspot } from '../models/hotspot.model.js';
import { ApiError } from './ApiError.js';
import { applyPagination } from './pagination.js';

/**
 * Loads a hotspot and refuses anyone who is not its host.
 *
 * Every host-only action needs the same two checks, and the failure mode of
 * getting one of them wrong is somebody editing, cancelling, or reading the
 * takings of a hotspot that is not theirs. One helper means one place to audit.
 *
 * Lives in utils rather than in a controller so the five controllers that need it
 * do not import each other — a controller importing a controller is how a cycle
 * starts.
 */
export const loadOwnHotspot = async (id, userId, { allowAdmin = false, role } = {}) => {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(400, 'Invalid hotspot id');

  const hotspot = await Hotspot.findById(id);
  if (!hotspot) throw new ApiError(404, 'Hotspot not found');

  const isHost = hotspot.hostUserId === userId;
  if (!isHost && !(allowAdmin && role === 'admin')) {
    throw new ApiError(403, 'Only the host can do this');
  }

  return hotspot;
};

/**
 * Parses a zod query schema, reporting the first problem the way `validate` does
 * for bodies: the schema's own sentence becomes the message, and the field-by-
 * field map stays in `details` for a form that wants to mark one control.
 *
 * It used to put the literal string `'Invalid query'` on `message` and bury the
 * useful sentence in `details` — so a client toasting `message` said "Invalid
 * query" while the schema had gone to the trouble of writing "Send lat, lng and
 * radiusKm together, or none of the three". Every query schema in this service
 * words its own errors; this is where they were being thrown away.
 */
export const parseQuery = (schema, query) => {
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    const details = Object.fromEntries(
      parsed.error.issues.map((issue) => [issue.path.join('.') || '_', issue.message])
    );

    const [first] = parsed.error.issues;
    const field = first.path.join('.');
    throw new ApiError(400, field ? `${field}: ${first.message}` : first.message, details);
  }

  /**
   * Clamping happens here rather than in each schema, so no endpoint can be
   * added without it. The schemas no longer carry `.min()`/`.max()` on `page` and
   * `limit` at all — see utils/pagination.js for why an over-ask clamps while a
   * malformed value still fails above.
   */
  return applyPagination(parsed.data);
};
