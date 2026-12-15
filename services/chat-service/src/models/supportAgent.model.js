import mongoose from 'mongoose';

/**
 * Someone who answers Chat with support — an account with role admin that has
 * opened the Support inbox at least once. `available` is the Available / Away
 * switch in the inbox; with nobody available (or outside support hours) users
 * see "Away" and their messages wait as a ticket.
 */
const supportAgentSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    available: { type: Boolean, default: false },
  },
  { timestamps: true }
);

export const SupportAgent = mongoose.model('SupportAgent', supportAgentSchema);
