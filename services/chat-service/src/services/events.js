import { emitToUsers } from '../socket/index.js';

/**
 * `conversation.updated` — "this row changed, fetch it again".
 *
 * Deliberately thin: `{ conversationId, reason }`, no row. A row is drawn per
 * viewer (their unread, their mute, the other person's dot as *they* may see
 * it), and the server holds no viewer's token when it emits, so the app calls
 * `GET /conversations/{conversationId}` and replaces the row it has.
 *
 * Reasons the app may see, by slice: `created`, `request_accepted` (5),
 * `message` (2), `read` (2), `archived` / `muted` / `pinned` (5),
 * `members` / `settings` (4), `cancelled` (8). An unknown reason means the same
 * thing: re-fetch.
 */
export const conversationUpdated = (userIds, conversationId, reason) =>
  emitToUsers(userIds, 'conversation.updated', { conversationId: String(conversationId), reason });
