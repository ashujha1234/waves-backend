import { Card } from '../models/card.model.js';
import { ACTIVE_TEAM_STATUSES, TeamMember } from '../models/teamMember.model.js';
import { notify } from './notification.client.js';

/**
 * Ends every team card of a Business card (BE-7): the business closed, or its
 * card was deleted. Invites still waiting are closed too, and the invite QR
 * stops working. Members who had joined get a notice ("… get a notice").
 */
export const closeTeam = async (card, { why = 'closed' } = {}) => {
  const rows = await TeamMember.find({ businessCardId: card._id, status: { $in: ACTIVE_TEAM_STATUSES } });
  if (rows.length) {
    await TeamMember.updateMany(
      { _id: { $in: rows.map((row) => row._id) } },
      { $set: { status: 'closed', endedAt: new Date() } }
    );
  }
  await Card.updateOne({ _id: card._id }, { $set: { teamInvite: null } });

  const company = card.work?.company || 'The business';
  for (const row of rows) {
    if (row.status !== 'joined' || !row.memberUserId) continue;
    notify({
      userId: row.memberUserId,
      type: 'card_team_removed',
      subject: {
        kind: 'card',
        id: String(row._id),
        preview:
          why === 'deleted'
            ? `${company} stopped its team cards. Your own cards aren't affected.`
            : `${company} has closed. Your team card no longer shows it. Your own cards aren't affected.`,
      },
      deepLink: '/cards',
    });
  }
  return rows.length;
};
