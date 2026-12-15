import { getPrivacy, getRelationship } from '../services/userInternal.client.js';

/**
 * Whether the viewer can message a hotspot's host, for the chat icon on the
 * host card of the detail screen — so the app can show "Send connection
 * request" instead of letting the tap fail with 403 MESSAGES_RESTRICTED.
 *
 * Same rule chat-service enforces on POST /conversations/direct
 * (services/directChat.js): blocked either way, or the host's `messagesFrom` is
 * `nobody`, or it is `connections` and the two are not connected — no message.
 *
 *   {
 *     canMessage: false,
 *     messagesFrom: 'connections',          // everyone | connections | nobody
 *     connectionState: 'none',              // none | requested | awaiting_your_approval | connected
 *     connectionRequestId: null,            // set only when awaiting_your_approval
 *     asRequest: false,                     // true: message lands in the host's Requests
 *   }
 *
 * `null` when the viewer is the host, or when user-service could not answer —
 * the client then keeps the plain icon and chat-service still has the last word.
 */
export const hostMessagingFor = async (viewerId, hostUserId) => {
  if (!viewerId || !hostUserId || viewerId === hostUserId) return null;

  const [privacy, relationship] = await Promise.all([
    getPrivacy(hostUserId).catch(() => null),
    getRelationship(viewerId, hostUserId).catch(() => null),
  ]);
  if (!privacy || !relationship) return null;

  const messagesFrom = privacy.messagesFrom ?? 'everyone';
  const blocked = Boolean(relationship.blocked);
  const connected = !blocked && Boolean(relationship.connected);
  const canMessage =
    !blocked && (messagesFrom === 'everyone' || (messagesFrom === 'connections' && connected));

  return {
    canMessage,
    messagesFrom,
    connectionState: blocked ? 'none' : (relationship.connectionState ?? (connected ? 'connected' : 'none')),
    connectionRequestId: blocked ? null : (relationship.connectionRequestId ?? null),
    asRequest: canMessage && !connected,
  };
};
