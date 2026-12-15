import mongoose from 'mongoose';

/**
 * Where a host gets paid — one of their Razorpay Route linked accounts.
 *
 * **A host may have several** (up to `PAYOUT_ACCOUNTS_MAX`, ruled 2026-09-27),
 * one marked `isDefault`, and each hotspot picks the one it pays into
 * (`Hotspot.payoutAccountId`). A Route linked account holds exactly one bank,
 * so "another bank" means another linked account — Razorpay's own advice for
 * one beneficiary with two destinations. Each goes through KYC on its own.
 *
 * Razorpay refuses a second linked account with the same email ("Merchant email
 * already exists for account") but accepts the same PAN (checked in test mode
 * 2026-09-27). So `email` is the host's, for receipts, and `providerEmail` is
 * what Razorpay was given — a `+2` alias of it from the second account on.
 *
 * **All hosts are individuals** (ruled 2026-09-25): the form asks only what an
 * individual has — name as on PAN, PAN, address, one bank account.
 *
 * **No full PAN and no full account number are kept.** Razorpay holds the real
 * values; this row keeps the last four, which is all the payout screens print.
 *
 * Onboarding is four Razorpay calls (account → stakeholder → request product →
 * configure product). `step` records how far a submit got, so a retry resumes
 * rather than creating a second account for the same submission.
 *
 * A removed account keeps its row (`removedAt`): Razorpay cannot delete a
 * linked account, payments already made still point at it, and its email alias
 * and reference id must never be reused.
 */
export const PAYOUT_ACCOUNT_STEPS = ['account', 'stakeholder', 'product', 'configured'];

/**
 * Our reading of Razorpay's two statuses, as one word the app switches on.
 *
 *   incomplete           — a submit stopped part-way; resubmit to resume.
 *   under_review         — Razorpay is verifying (`created` / `under_review`).
 *   needs_clarification  — Razorpay wants a field fixed; see `requirements`.
 *   activated            — payouts go here.
 *   rejected / suspended — nothing goes here; the host adds another or contacts support.
 */
export const PAYOUT_ACCOUNT_STATUSES = [
  'incomplete',
  'under_review',
  'needs_clarification',
  'activated',
  'rejected',
  'suspended',
];

const addressSchema = new mongoose.Schema(
  {
    street1: { type: String, trim: true },
    street2: { type: String, trim: true, default: null },
    city: { type: String, trim: true },
    /** State code from the picker ("DL"). Rows before the picker may hold a name. */
    state: { type: String, trim: true },
    postalCode: { type: String, trim: true },
    country: { type: String, default: 'IN' },
  },
  { _id: false }
);

const settlementSchema = new mongoose.Schema(
  {
    method: { type: String, enum: ['bank', 'upi'], default: 'bank' },
    beneficiaryName: { type: String, trim: true, default: null },
    accountLast4: { type: String, default: null },
    ifsc: { type: String, uppercase: true, trim: true, default: null },
    /** From the IFSC lookup — "HDFC Bank", "Rohini Sector 9", "New Delhi". Null if the lookup was down. */
    bankName: { type: String, default: null },
    branch: { type: String, default: null },
    city: { type: String, default: null },
    vpa: { type: String, trim: true, default: null },
  },
  { _id: false }
);

const hostPayoutAccountSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    /** 1 for the host's first account, 2 for the second… across removed ones too. Drives the email alias and reference id. */
    seq: { type: Number, default: 1 },
    isDefault: { type: Boolean, default: false },
    removedAt: { type: Date, default: null },

    provider: { type: String, enum: ['razorpay'], default: 'razorpay' },
    /**
     * Razorpay's `reference_id` — at most 20 characters ("The code may not be
     * greater than 20 characters"), unique per linked account. First account:
     * the userId's last 20; later ones: its last 17 + `r` + two-digit seq.
     * On test keys only, one Razorpay already holds is swapped for the userId's
     * last 15 + `t` + 4 random characters (and `providerEmail` gets a `+t…` alias
     * when the email is the clash) — leftovers of earlier test runs, never live.
     */
    referenceId: { type: String, default: null },

    /** `acc_...`, `sth_...`, `acc_prd_...` — null until that step has run. */
    accountId: { type: String, default: null, index: true },
    stakeholderId: { type: String, default: null },
    productId: { type: String, default: null },
    step: { type: String, enum: [...PAYOUT_ACCOUNT_STEPS, null], default: null },

    status: { type: String, enum: PAYOUT_ACCOUNT_STATUSES, default: 'incomplete' },
    /** When `status` last changed — the time printed on a failed timeline step. */
    statusChangedAt: { type: Date, default: null },
    /** Razorpay's own words, verbatim, for support. */
    accountStatus: { type: String, default: null },
    activationStatus: { type: String, default: null },
    /** What Razorpay wants fixed — `[{ fieldReference, reasonCode, description, status, resolutionUrl }]`. */
    requirements: { type: [mongoose.Schema.Types.Mixed], default: [] },
    /** The provider's sentence and field from the last failed call, when a submit stopped part-way. */
    lastError: { type: String, default: null },
    lastErrorField: { type: String, default: null },
    lastErrorStep: { type: String, default: null },
    /**
     * Set when the host cannot finish on their own and support has to step in.
     * Today one reason: `provider_ref_conflict` — Razorpay says our reference_id
     * is already in use, which in live mode means an earlier create succeeded and
     * its response was lost. Support finds that `acc_…` and attaches it
     * (POST /admin/payout-accounts/:id/attach); retrying would only fail again.
     */
    supportReason: { type: String, enum: ['provider_ref_conflict', null], default: null },
    supportFlaggedAt: { type: Date, default: null },

    legalName: { type: String, trim: true },
    /** The host's email — payout receipts. */
    email: { type: String, trim: true, lowercase: true },
    /** The email Razorpay holds for this linked account — `email`, or its `+<seq>` alias. */
    providerEmail: { type: String, trim: true, lowercase: true, default: null },
    phone: { type: String, trim: true },
    panLast4: { type: String, default: null },
    address: { type: addressSchema, default: null },

    /** Where payouts go now. Exactly one of bank / upi. */
    settlement: { type: settlementSchema, default: () => ({}) },
    /**
     * A new bank the host asked for on an already activated account. Payouts keep
     * going to `settlement` until Razorpay's active configuration shows this one,
     * then it moves across and this goes back to null.
     */
    pendingSettlement: { type: settlementSchema, default: null },
    pendingSettlementAt: { type: Date, default: null },

    tncAcceptedAt: { type: Date, default: null },
    /** When the four calls first all succeeded — "Details submitted · 5:13 PM". */
    submittedAt: { type: Date, default: null },
    activatedAt: { type: Date, default: null },
    /** When GET last asked Razorpay — throttles the status refresh. */
    syncedAt: { type: Date, default: null },

    /**
     * AD-7 (console only, never in app JSON). adminPause: payouts to this host
     * paused by an admin; set on every live account of the host, and every
     * unreleased payment on their hotspots is held (utils/reportHold.js) until
     * resumed. fixRequest: an admin asked the host to fix their details.
     */
    adminPause: {
      at: { type: Date, default: null },
      by: { type: String, default: null },
      reason: { type: String, trim: true, maxlength: 300, default: null },
    },
    fixRequest: {
      at: { type: Date, default: null },
      by: { type: String, default: null },
      message: { type: String, trim: true, maxlength: 1000, default: null },
    },
  },
  { timestamps: true }
);

hostPayoutAccountSchema.index({ userId: 1, removedAt: 1 });
hostPayoutAccountSchema.index({ supportReason: 1 }, { partialFilterExpression: { supportReason: { $type: 'string' } } });

export const HostPayoutAccount = mongoose.model('HostPayoutAccount', hostPayoutAccountSchema);
