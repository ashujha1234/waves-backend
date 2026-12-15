/**
 * Whether nobody may write in a conversation now.
 *
 * A hotspot group turns read-only when the hotspot is cancelled or removed
 * (`readOnly` is set then), and 24 hours after it ends (14 Oct decision #19).
 * The end is checked here from `hotspot.endsAt` so it bites on time even
 * before the hourly sweep in services/hotspotChat.js has set the flag.
 */
export const HOTSPOT_GRACE_MS = 24 * 3600 * 1000;

export const hotspotEndedAt = (conversation) =>
  conversation?.kind === 'hotspot' && conversation.hotspot?.endsAt
    ? new Date(new Date(conversation.hotspot.endsAt).getTime() + HOTSPOT_GRACE_MS)
    : null;

export const isReadOnly = (conversation, now = new Date()) => {
  if (!conversation) return false;
  if (conversation.readOnly) return true;
  const ended = hotspotEndedAt(conversation);
  return Boolean(ended && now >= ended);
};
