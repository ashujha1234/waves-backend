/**
 * The lock-screen words for a bell notification (D3, 26 Oct 2026).
 *
 * Built here, from the same snapshot the inbox row is drawn from — actor name,
 * subject preview, group count, meta — so a push never says something the row
 * would not. Anything unknown falls back to the subject preview, then to a
 * plain "New notification", so a new type never pushes an empty alert.
 */

const nameOf = (actor) => actor?.displayName || actor?.username || 'Someone';

const who = (actor, groupCount) =>
  groupCount > 1 ? `${nameOf(actor)} and ${groupCount - 1} other${groupCount > 2 ? 's' : ''}` : nameOf(actor);

const quote = (text) => (text ? `"${String(text).slice(0, 80)}"` : '');

const money = (meta) =>
  meta?.amount != null ? `${meta.currency === 'INR' || !meta.currency ? '₹' : `${meta.currency} `}${meta.amount}` : '';

/** { title, body } for a notification about to be shown or just grouped. */
/** "3 new messages · <newest>" once a chat row has grouped more than one message. */
const newest = (preview, eventCount) => (eventCount > 1 ? `${eventCount} new messages · ${preview}` : preview);

export const pushText = ({ type, actor, subject, meta, groupCount = 1, eventCount = 1 }) => {
  const preview = subject?.preview ?? '';
  const w = who(actor, groupCount);

  switch (type) {
    case 'post_liked':
      return { title: `${w} liked your post`, body: quote(preview) };
    case 'post_commented':
      return { title: `${nameOf(actor)} commented on your post`, body: quote(preview) };
    case 'comment_replied':
      return { title: `${nameOf(actor)} replied to your comment`, body: quote(preview) };
    case 'comment_liked':
      return { title: `${w} liked your comment`, body: quote(preview) };
    case 'post_tagged':
      return { title: `${nameOf(actor)} tagged you in a post`, body: quote(preview) };
    case 'story_liked':
      return { title: `${w} liked your story`, body: '' };
    case 'connection_request':
      return { title: `${nameOf(actor)} wants to connect`, body: 'Tap to accept or decline' };
    case 'connection_accepted':
      return { title: `${nameOf(actor)} accepted your request`, body: "You're now connected" };
    case 'hotspot_join_request':
      return { title: `${w} requested to join`, body: preview };
    case 'hotspot_request_approved':
      return { title: 'Your request was approved', body: [preview, meta?.when].filter(Boolean).join(' · ') };
    case 'hotspot_request_declined':
      return { title: 'Your request was declined', body: preview };
    case 'hotspot_starting_soon':
      return { title: `${preview || 'Your hotspot'} starts ${meta?.startsIn ?? 'soon'}`, body: meta?.venue ?? '' };
    case 'hotspot_cancelled':
      return { title: `${preview || 'A hotspot'} was cancelled`, body: meta?.message || 'Tap for refund details' };
    case 'hotspot_request_unapproved':
      return { title: 'Your approval was withdrawn', body: preview };
    case 'hotspot_invite':
      return { title: `${nameOf(actor)} invited you`, body: preview };
    case 'hotspot_payment_received':
      return { title: `Payment received${money(meta) ? ` · ${money(meta)}` : ''}`, body: `From ${nameOf(actor)}${preview ? ` for ${preview}` : ''}` };
    case 'chat_new_message':
      return { title: meta?.groupName || nameOf(actor), body: newest(preview, eventCount) };
    case 'chat_group_activity':
      return { title: meta?.groupName || 'Group activity', body: newest(preview, eventCount) };
    case 'chat_message_request':
      return { title: `${nameOf(actor)} sent you a message request`, body: preview };
    case 'chat_group_invite':
      return { title: `${nameOf(actor)} invited you to ${meta?.groupName || 'a group'}`, body: 'Tap to accept or decline' };
    case 'chat_group_join_request':
      return { title: `${w} ${groupCount > 1 ? 'want' : 'wants'} to join ${meta?.groupName || 'your group'}`, body: 'Tap to review' };
    case 'chat_group_request_decided':
      return meta?.status === 'approved'
        ? { title: `You joined ${meta?.groupName || 'the group'}`, body: `${nameOf(actor)} approved your request` }
        : { title: 'Your join request was declined', body: meta?.groupName ?? preview };
    default:
      return { title: preview || 'New notification', body: actor?.displayName ? `From ${actor.displayName}` : '' };
  }
};
