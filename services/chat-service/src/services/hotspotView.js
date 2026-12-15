import { HOTSPOT_GRACE_MS, isReadOnly } from '../utils/readOnly.js';

/** The hotspot facts a hotspot group's header and inbox row draw (slice 8). */
export const hotspotView = (conversation) => {
  const h = conversation.hotspot ?? {};
  const readOnly = isReadOnly(conversation);
  return {
    id: conversation.hotspotId,
    name: h.name ?? conversation.title,
    hostUserId: h.hostUserId ?? null,
    status: h.status ?? null,
    startsAt: h.startsAt ?? null,
    endsAt: h.endsAt ?? null,
    place: h.place ?? null,
    city: h.city ?? null,
    coverUrl: h.coverUrl ?? null,
    cancelled: h.status === 'cancelled',
    cancelMessage: h.cancelMessage ?? null,
    // Read-only and why: cancelled / archived / ended. null while open.
    readOnly,
    readOnlyReason: readOnly ? h.readOnlyReason ?? (h.status === 'cancelled' ? 'cancelled' : 'ended') : null,
    // When it turns read-only by itself (24 h after the end).
    readOnlyAt: h.endsAt ? new Date(new Date(h.endsAt).getTime() + HOTSPOT_GRACE_MS) : null,
  };
};
