/**
 * The four buttons along the foot of a host's hotspot card, and the rows of the
 * manage sheet behind them.
 *
 * The set changes with the hotspot's phase, and that is the whole reason this is
 * on the response rather than in the client: "Payments · Invite · Check-in · Chat"
 * on a live hotspot becomes "Repeat · Recap · Insights · Delete" once it is over,
 * and a client switching on `phase` to pick four buttons is a client that will
 * offer Check-in on a hotspot that finished last week.
 *
 * Two rules are not derivable from the phase alone, which is the other reason:
 *
 *   - **Payments only exists on a paid hotspot.** A free one has nothing to
 *     collect, so the slot is given to Attendees instead. Rendering a Payments
 *     button that opens a screen answering 409 is worse than not offering it.
 *   - **Check-in only makes sense while it is happening.** Offered on a live
 *     hotspot and nowhere else — not on an upcoming one, where there is nobody to
 *     scan, and not on a finished one, where the answer is already recorded.
 */

/**
 * Every action a host can take, with the endpoint or screen it leads to.
 *
 * `screen` rather than `endpoint` for the three that are navigation rather than a
 * call — Recap and Insights open a screen that makes its own request, and
 * Duplicate opens a form. Saying which is which stops a client trying to POST to
 * a route that does not exist.
 */
const ACTION = {
  payments: { kind: 'payments', label: 'Payments', endpoint: 'GET /hotspots/{id}/payments' },
  attendees: { kind: 'attendees', label: 'Attendees', endpoint: 'GET /hotspots/{id}/attendees' },
  invite: { kind: 'invite', label: 'Invite', endpoint: 'GET /hotspots/{id}/invite/candidates' },
  checkIn: { kind: 'check_in', label: 'Check-in', endpoint: 'POST /hotspots/{id}/check-in/scan' },
  /**
   * The hotspot's group chat, which lives in chat-service: the host and every
   * seated guest are members. The app opens its hotspot group chat screen, which
   * calls this endpoint itself. A cancelled hotspot's chat opens read-only.
   */
  chat: {
    kind: 'chat',
    label: 'Chat',
    screen: 'hotspot_group_chat',
    endpoint: 'GET /chat/hotspots/{id}',
  },
  duplicate: { kind: 'duplicate', label: 'Duplicate', endpoint: 'POST /hotspots/{id}/duplicate' },
  cancel: {
    kind: 'cancel',
    label: 'Cancel',
    /**
     * The preview, not the cancellation.
     *
     * The button opens a screen — headcount, refund breakdown, an editable
     * apology — and only the confirm on that screen calls `POST
     * /hotspots/{id}/cancel`. Pointing this at the destructive call is how a
     * single tap cancels a hotspot for sixteen people with no confirmation.
     */
    endpoint: 'GET /hotspots/{id}/cancel/preview',
    confirmEndpoint: 'POST /hotspots/{id}/cancel',
    destructive: true,
  },
  /**
   * Telling the attendees of a cancelled hotspot something after the fact.
   *
   * The same broadcast the manage sheet offers, surfaced on the cancelled card
   * because the apology sent at cancellation time is not always the last word —
   * a refund that failed, or a re-run, is worth a follow-up.
   */
  message: {
    kind: 'message',
    label: 'Message',
    endpoint: 'POST /hotspots/{id}/attendees/message',
  },
  /**
   * Where the money got to, which on a cancelled hotspot is the question.
   *
   * Points at the payments list rather than a dedicated screen: it already
   * carries the paid/pending/refunded split, and a refunded row is exactly what
   * "₹196 refunded per person" is summarising.
   */
  refunds: {
    kind: 'refunds',
    label: 'Refunds',
    endpoint: 'GET /hotspots/{id}/payments?status=refunded',
  },
  /**
   * Chum's Help & support chat (chat-service). A screen rather than an endpoint:
   * the app opens its support chat, which starts or resumes the conversation
   * itself. Offered on the cancelled card because a host whose refunds failed
   * needs somewhere to go.
   */
  support: {
    kind: 'support',
    label: 'Support',
    screen: 'support_chat',
  },
  repeat: { kind: 'repeat', label: 'Repeat', endpoint: 'POST /hotspots/{id}/duplicate' },
  recap: { kind: 'recap', label: 'Recap', screen: 'hotspot_recap', endpoint: 'GET /hotspots/{id}/recap' },
  insights: { kind: 'insights', label: 'Insights', endpoint: 'GET /hotspots/{id}/insights' },
  del: {
    kind: 'delete',
    label: 'Delete',
    endpoint: 'DELETE /hotspots/{id}/permanent',
    destructive: true,
  },
  publish: { kind: 'publish', label: 'Publish', endpoint: 'POST /hotspots/{id}/publish' },
  edit: { kind: 'edit', label: 'Continue editing', screen: 'create_hotspot' },
};

const withId = (action, id) => ({
  ...action,
  ...(action.endpoint ? { endpoint: action.endpoint.replace('{id}', id) } : {}),
});

/**
 * The four buttons for one card, in the order the design draws them.
 *
 * Returns exactly what that phase supports rather than padding to four — a draft
 * has three real actions and inventing a fourth to fill the row would be a button
 * that does nothing.
 */
export const hostCardActions = (hotspot) => {
  const id = String(hotspot._id ?? hotspot.id);
  const isPaid = hotspot.pricing?.mode === 'paid';
  const money = isPaid ? ACTION.payments : ACTION.attendees;

  const set = {
    live: [money, ACTION.invite, ACTION.checkIn, ACTION.chat],
    upcoming: [money, ACTION.invite, ACTION.duplicate, ACTION.cancel],
    past: [ACTION.repeat, ACTION.recap, ACTION.insights, ACTION.del],
    /**
     * "Message · Refunds · Support · Chat", which is what the cancelled card
     * draws — and every one of them is about the aftermath rather than the
     * event. Repeat and Insights are gone from the row deliberately: a host
     * looking at a hotspot they just called off is dealing with sixteen people
     * and their money, not reading a funnel chart. Both are still reachable from
     * the manage sheet.
     */
    cancelled: [ACTION.message, ACTION.refunds, ACTION.support, ACTION.chat],
    draft: [ACTION.edit, ACTION.publish, ACTION.del],
  }[hotspot.phase()] ?? [];

  return set.map((action) => withId(action, id));
};
