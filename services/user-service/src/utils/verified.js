import { KycDocument } from '../models/kycDocument.model.js';

/**
 * Which of these accounts have a verified identity document — the ✓ badge next
 * to a name on a post or comment.
 *
 * It is not a field on the profile. Verification lives in the KYC collection and
 * is set by a reviewer, so deriving it here means the badge cannot drift from
 * the actual review decision, and a client cannot claim it by writing to its own
 * profile.
 */
export const loadVerifiedUserIds = async (userIds) => {
  const unique = [...new Set(userIds)].filter(Boolean);
  if (!unique.length) return new Set();

  const verified = await KycDocument.find({
    userId: { $in: unique },
    status: 'verified',
  }).distinct('userId');

  return new Set(verified);
};
