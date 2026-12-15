import { BusinessVerification } from '../models/businessVerification.model.js';

/**
 * Business-card check requests (BE-6), shared by the owner routes and the card
 * edit path. Kept apart from both controllers so neither imports the other.
 */

/** The newest request for a card, whatever its status. */
export const latestRequest = (cardId) => BusinessVerification.findOne({ cardId }).sort({ createdAt: -1 });

/**
 * Files a new request and puts the card in review. An older request still
 * waiting is superseded — the reviewer only ever sees the current details.
 * The card's current approval (if any) is left alone: it keeps showing until it
 * expires or the name stops matching.
 *
 * Saves `card`.
 */
export const fileRequest = async (card, { businessName, phone, link, reason }) => {
  const previous = await latestRequest(card._id);
  await BusinessVerification.updateMany(
    { cardId: card._id, status: 'pending' },
    { $set: { status: 'superseded' } }
  );
  const request = await BusinessVerification.create({
    cardId: card._id,
    userId: card.userId,
    businessName,
    phone,
    link,
    reason,
    recheckReminder: previous?.recheckReminder ?? true,
  });

  card.businessCheck = { ...(card.businessCheck?.toObject?.() ?? {}), status: 'pending' };
  await card.save();
  return request;
};

/**
 * A Business card's name changed. An approval was for the old name, so the
 * badge is already off (see `businessVerified`); if the card had been checked
 * or was in review, file the new name for review with the same phone and page —
 * the app tells the owner "A new name needs a fresh check".
 *
 * Call after the card is saved with its new name.
 */
export const recheckAfterRename = async (card) => {
  const status = card.businessCheck?.status;
  if (card.kind !== 'business' || !['approved', 'pending', 'needs_changes'].includes(status)) return null;
  const previous = await latestRequest(card._id);
  if (!previous || !card.work?.company) return null;
  return fileRequest(card, {
    businessName: card.work.company,
    phone: previous.phone,
    link: previous.link,
    reason: 'rename',
  });
};
