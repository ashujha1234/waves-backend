import { asyncHandler } from '../utils/asyncHandler.js';
import { INDIAN_STATES } from '../utils/indianStates.js';
import {
  attachProviderAccount,
  createPayoutAccount,
  ifscJson,
  legacyPayoutAccountJson,
  listPayoutAccountsNeedingSupport,
  payoutAccountJson,
  payoutAccountListJson,
  payoutAccountUsage,
  readDefaultPayoutAccount,
  readPayoutAccount,
  removalCheck,
  removePayoutAccount,
  resubmitPayoutAccount,
  setDefaultPayoutAccount,
  submitLegacyPayoutAccount,
  updatePayoutAccount,
} from '../utils/payoutAccount.js';



const submittedMessage = (row) =>
  row.status === 'activated' ? 'Payout account is active' : 'Payout details submitted — Razorpay is verifying them';

/** Payout accounts list, and the Create Hotspot picker. */
export const listMyPayoutAccounts = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await payoutAccountListJson(req.user.id) });
});

/** One account — Account detail, Verification in progress / failed. Adds what still uses it. */
export const getMyPayoutAccountById = asyncHandler(async (req, res) => {
  const row = await readPayoutAccount(req.user.id, req.params.accountId);
  const [usage, removal] = await Promise.all([payoutAccountUsage(row), removalCheck(row)]);
  res.status(200).json({
    success: true,
    data: {
      ...payoutAccountJson(row),
      usage: { hotspots: usage, count: usage.length },
      canRemove: removal.canRemove,
      removeBlockedReason: removal.message,
    },
  });
});

/** Add payout account — one form, one Submit, four Razorpay calls. */
export const createMyPayoutAccount = asyncHandler(async (req, res) => {
  const row = await createPayoutAccount(req.user.id, req.body, { tokenEmail: req.user.email });
  res.status(201).json({ success: true, message: submittedMessage(row), data: payoutAccountJson(row) });
});

/** Setup not finished → Continue setup: the whole form again, resumes where it stopped. */
export const resubmitMyPayoutAccount = asyncHandler(async (req, res) => {
  const row = await resubmitPayoutAccount(req.user.id, req.params.accountId, req.body, { tokenEmail: req.user.email });
  res.status(200).json({ success: true, message: submittedMessage(row), data: payoutAccountJson(row) });
});

/** Fix and resubmit, or Change bank. */
export const updateMyPayoutAccountById = asyncHandler(async (req, res) => {
  const row = await updatePayoutAccount(req.user.id, req.params.accountId, req.body);
  res.status(200).json({ success: true, message: 'Payout details updated', data: payoutAccountJson(row) });
});

export const setMyDefaultPayoutAccount = asyncHandler(async (req, res) => {
  const row = await setDefaultPayoutAccount(req.user.id, req.params.accountId);
  res.status(200).json({ success: true, message: 'Default payout account changed', data: payoutAccountJson(row) });
});

/** Remove payout account — 409 with the hotspots that still depend on it. */
export const removeMyPayoutAccount = asyncHandler(async (req, res) => {
  await removePayoutAccount(req.user.id, req.params.accountId);
  res.status(200).json({
    success: true,
    message: 'Payout account removed',
    data: await payoutAccountListJson(req.user.id),
  });
});

/** Bank account screen — IFSC → bank + branch. */
export const lookupPayoutIfsc = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: await ifscJson(req.params.ifsc) });
});

/** State Picker. */
export const listPayoutStates = asyncHandler(async (req, res) => {
  res.status(200).json({ success: true, data: { states: INDIAN_STATES } });
});

/* Legacy single-account endpoints — /hotspots/me/payout-account (singular). */

export const getMyPayoutAccount = asyncHandler(async (req, res) => {
  const row = await readDefaultPayoutAccount(req.user.id);
  res.status(200).json({ success: true, data: legacyPayoutAccountJson(row) });
});

export const createMyPayoutAccountLegacy = asyncHandler(async (req, res) => {
  const row = await submitLegacyPayoutAccount(req.user.id, req.body, { tokenEmail: req.user.email });
  res.status(201).json({ success: true, message: submittedMessage(row), data: payoutAccountJson(row) });
});

export const updateMyPayoutAccount = asyncHandler(async (req, res) => {
  const row = await readDefaultPayoutAccount(req.user.id);
  const updated = await updatePayoutAccount(req.user.id, row?._id, req.body);
  res.status(200).json({ success: true, message: 'Payout details updated', data: payoutAccountJson(updated) });
});

/* Admin — payout accounts support has to finish. */

export const listPayoutAccountsNeedingSupportAdmin = asyncHandler(async (req, res) => {
  const accounts = await listPayoutAccountsNeedingSupport();
  res.status(200).json({ success: true, data: { accounts, count: accounts.length } });
});

export const attachProviderAccountAdmin = asyncHandler(async (req, res) => {
  const row = await attachProviderAccount(req.params.id, req.body.accountId);
  res.status(200).json({
    success: true,
    message: 'Razorpay account attached — the host can Continue setup',
    data: { ...payoutAccountJson(row), userId: row.userId },
  });
});
