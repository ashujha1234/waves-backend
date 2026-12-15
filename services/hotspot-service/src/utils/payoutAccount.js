import { env } from '../config/env.js';
import { HostPayoutAccount } from '../models/hostPayoutAccount.model.js';
import { Hotspot } from '../models/hotspot.model.js';
import { Payment } from '../models/payment.model.js';
import { gatewayFor } from '../services/gateways/index.js';
import { notify } from '../services/notification.client.js';

import { ApiError } from './ApiError.js';
import { lookupIfsc, tryLookupIfsc } from './ifsc.js';
import { findState } from './indianStates.js';
import { logger } from './logger.js';
import { payoutDelayHours } from './consoleSettings.js';

/**
 * Host onboarding to Razorpay Route, and where a payment's host share goes.
 *
 * A host may hold several payout accounts (`PAYOUT_ACCOUNTS_MAX`, ruled
 * 2026-09-27) — each its own Route linked account with its own KYC, one marked
 * default. A hotspot pays into the account it picked (`Hotspot.payoutAccountId`),
 * or the default when it picked none.
 *
 * The money rule (ruled 2026-09-25): the host's share is transferred into the
 * linked account at capture, but held there (`on_hold_until`) until
 * `PAYOUT_DELAY_HOURS` after the hotspot ends — see `createIntent` in
 * services/gateways/razorpay.js. A hotspot whose account is not activated still
 * sells seats; its share stays with the platform and is settled by hand.
 */

const last4 = (value) => (value ? String(value).slice(-4) : null);
const live = { removedAt: null };

/**
 * Razorpay's two statuses — account `status` and Route product
 * `activation_status` — as the one word the app switches on.
 */
const toStatus = ({ step, accountStatus, activationStatus, requirements }) => {
  if (accountStatus === 'suspended') return 'suspended';
  if (step !== 'configured') return 'incomplete';
  if (activationStatus === 'activated') return 'activated';
  // Straight after the bank is set, Razorpay answers needs_clarification with no
  // requirements while the ₹1 check runs; the requirements arrive on a later
  // read. Until they do, nothing has actually failed — it is still verifying.
  if (activationStatus === 'needs_clarification') {
    return (requirements ?? []).length ? 'needs_clarification' : 'under_review';
  }
  if (activationStatus === 'rejected') return 'rejected';
  return 'under_review';
};

const setStatus = (row, status) => {
  if (row.status !== status) {
    row.status = status;
    row.statusChangedAt = new Date();
  }
  if (status === 'activated' && !row.activatedAt) row.activatedAt = new Date();
};

const toRequirements = (product) =>
  (product?.requirements ?? []).map((r) => ({
    fieldReference: r.field_reference ?? null,
    reasonCode: r.reason_code ?? null,
    /** Razorpay's sentence — "Entered bank details are incorrect, please share signatory personal account details". */
    description: r.description ?? null,
    status: r.status ?? null,
    resolutionUrl: r.resolution_url ?? null,
  }));

/**
 * Which setup screen a Razorpay field belongs to — "Fix and resubmit" opens it.
 *   details — name, email, phone, PAN
 *   address — any address line
 *   bank    — account number, IFSC, holder name
 */
const screenFor = (field) => {
  const f = String(field ?? '').toLowerCase();
  if (!f) return null;
  if (f.startsWith('settlement') || /account_number|ifsc|beneficiary|vpa/.test(f)) return 'bank';
  if (/address|street|city|state|postal|pincode/.test(f)) return 'address';
  return 'details';
};

const ISSUE_TITLES = {
  bank: "Bank details don't match",
  address: 'Address needs a fix',
  details: 'Personal details need a fix',
  pan: "PAN couldn't be verified",
  name: 'Name mismatch',
};

const titleFor = (fields) => {
  if (fields.some((f) => /pan/.test(f))) return ISSUE_TITLES.pan;
  if (fields.some((f) => /legal_business_name|contact_name|^name$/.test(f))) return ISSUE_TITLES.name;
  const screen = screenFor(fields[0]);
  return ISSUE_TITLES[screen] ?? 'Something needs a fix';
};

/**
 * What the Verification Failed / Setup not finished screens print. Null when
 * nothing is wrong. `fixStep` is the setup screen to open; `canResubmit` false
 * on a rejected or suspended account, which cannot be edited.
 */
export const issueFor = (row) => {
  if (row.status === 'rejected' || row.status === 'suspended') {
    return {
      kind: row.status,
      title: row.status === 'rejected' ? "This account can't be used" : 'This account is suspended',
      message: row.requirements?.[0]?.description ?? null,
      fixStep: null,
      fields: [],
      canResubmit: false,
    };
  }
  if (row.status === 'needs_clarification') {
    const open = (row.requirements ?? []).filter((r) => r.status !== 'resolved');
    const fields = open.map((r) => r.fieldReference).filter(Boolean);
    return {
      kind: 'needs_fix',
      title: titleFor(fields),
      message: open.find((r) => r.description)?.description ?? null,
      fixStep: screenFor(fields[0]) ?? 'details',
      fields,
      canResubmit: true,
    };
  }
  // On test keys a retry picks a fresh reference_id itself, so the host just continues.
  if (row.supportReason && !row.accountId && !isTestMode()) {
    return {
      kind: 'needs_support',
      title: "We're finishing your setup",
      message: 'Our team is completing this account for you — nothing to do now. We will notify you when you can continue.',
      fixStep: null,
      fields: [],
      canResubmit: false,
    };
  }
  if (row.status === 'incomplete' && row.lastError) {
    const fields = row.lastErrorField ? [row.lastErrorField] : [];
    const byStep = { stakeholder: 'details', settlement: 'bank', product: null, account: 'details' };
    return {
      kind: 'incomplete',
      title: "Setup isn't finished",
      message: row.lastError,
      fixStep: screenFor(row.lastErrorField) ?? byStep[row.lastErrorStep] ?? null,
      fields,
      canResubmit: true,
    };
  }
  return null;
};

/**
 * The four-step "Verification in progress" timeline. Each step is
 * `done | in_progress | next | failed` with the time it happened when known.
 * Razorpay reports one review status plus requirements, so the split between
 * "PAN and address check" and "₹1 test transfer" is read from which fields a
 * requirement names: a settlement field means KYC passed and the bank failed.
 */
export const timelineFor = (row) => {
  const step = (key, label, state, at = null) => ({ key, label, state, at });
  const submittedAt = row.submittedAt ?? null;
  const bankIssue = (row.requirements ?? []).length > 0
    && row.requirements.every((r) => screenFor(r.fieldReference) === 'bank');

  switch (row.status) {
    case 'incomplete':
      return [
        row.supportReason
          ? step('submitted', 'Details submitted', 'in_progress', row.supportFlaggedAt)
          : step('submitted', 'Details submitted', 'failed', row.statusChangedAt),
        step('kyc_check', 'PAN and address check', 'next'),
        step('bank_check', '₹1 test transfer', 'next'),
        step('payouts_on', 'Payouts switched on', 'next'),
      ];
    case 'under_review':
      return [
        step('submitted', 'Details submitted', 'done', submittedAt),
        step('kyc_check', 'PAN and address check', 'in_progress', submittedAt),
        step('bank_check', '₹1 test transfer', 'next'),
        step('payouts_on', 'Payouts switched on', 'next'),
      ];
    case 'needs_clarification':
      return bankIssue
        ? [
            step('submitted', 'Details submitted', 'done', submittedAt),
            step('kyc_check', 'PAN and address check', 'done'),
            step('bank_check', '₹1 test transfer', 'failed', row.statusChangedAt),
            step('payouts_on', 'Payouts switched on', 'next'),
          ]
        : [
            step('submitted', 'Details submitted', 'done', submittedAt),
            step('kyc_check', 'PAN and address check', 'failed', row.statusChangedAt),
            step('bank_check', '₹1 test transfer', 'next'),
            step('payouts_on', 'Payouts switched on', 'next'),
          ];
    case 'activated':
      return [
        step('submitted', 'Details submitted', 'done', submittedAt),
        step('kyc_check', 'PAN and address check', 'done'),
        step('bank_check', '₹1 test transfer', 'done'),
        step('payouts_on', 'Payouts switched on', 'done', row.activatedAt),
      ];
    case 'rejected':
      return [
        step('submitted', 'Details submitted', 'done', submittedAt),
        step('kyc_check', 'PAN and address check', 'failed', row.statusChangedAt),
        step('bank_check', '₹1 test transfer', 'next'),
        step('payouts_on', 'Payouts switched on', 'next'),
      ];
    default: // suspended
      return [
        step('submitted', 'Details submitted', 'done', submittedAt),
        step('kyc_check', 'PAN and address check', 'done'),
        step('bank_check', '₹1 test transfer', 'done'),
        step('payouts_on', 'Payouts switched on', 'failed', row.statusChangedAt),
      ];
  }
};

const settlementJson = (s) =>
  s
    ? {
        method: s.method ?? 'bank',
        beneficiaryName: s.beneficiaryName ?? null,
        accountLast4: s.accountLast4 ?? null,
        ifsc: s.ifsc ?? null,
        bankName: s.bankName ?? null,
        branch: s.branch ?? null,
        city: s.city ?? null,
        vpa: s.vpa ?? null,
      }
    : null;

const addressJson = (a) => {
  if (!a) return null;
  const state = findState(a.state);
  return {
    street1: a.street1 ?? null,
    street2: a.street2 ?? null,
    city: a.city ?? null,
    state: state?.code ?? a.state ?? null,
    stateName: state?.name ?? a.state ?? null,
    postalCode: a.postalCode ?? null,
    country: a.country ?? 'IN',
  };
};

/** One account as every payout-account endpoint answers. Never a full PAN or account number — none is stored. */
export const payoutAccountJson = (row) => ({
  id: String(row._id),
  status: row.status,
  canReceivePayouts: row.status === 'activated',
  isDefault: Boolean(row.isDefault),
  provider: row.provider,
  accountId: row.accountId,
  step: row.step,
  legalName: row.legalName,
  email: row.email,
  phone: row.phone,
  panLast4: row.panLast4,
  address: addressJson(row.address),
  settlement: settlementJson(row.settlement),
  pendingSettlement: row.pendingSettlement?.accountLast4 || row.pendingSettlement?.vpa
    ? { ...settlementJson(row.pendingSettlement), requestedAt: row.pendingSettlementAt ?? null }
    : null,
  timeline: timelineFor(row),
  issue: issueFor(row),
  requirements: row.requirements ?? [],
  lastError: row.lastError ?? null,
  submittedAt: row.submittedAt ?? null,
  activatedAt: row.activatedAt ?? null,
  payoutDelayHours: payoutDelayHours(),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** The legacy single-account shape: `status: not_started` for nobody. */
export const legacyPayoutAccountJson = (row) =>
  row ? payoutAccountJson(row) : { status: 'not_started', canReceivePayouts: false, provider: 'razorpay' };

/** What the Payout accounts list and Create Hotspot picker read. */
export const payoutAccountListJson = async (userId) => {
  const rows = await readPayoutAccounts(userId);
  const max = env.payments.razorpay.payoutAccountsMax;
  const required = env.payments.razorpay.requireActivePayoutForPaid;
  return {
    accounts: rows.map(payoutAccountJson),
    defaultId: rows.find((r) => r.isDefault) ? String(rows.find((r) => r.isDefault)._id) : null,
    /**
     * The paid-publish gate. When `required`, a paid hotspot publishes only into
     * an activated account: `canPublishPaid` says one exists; the picker should
     * offer only `status: activated` accounts (or the default, when it is one).
     */
    paidPublishing: {
      required,
      canPublishPaid: !required || rows.some((r) => r.status === 'activated'),
    },
    count: rows.length,
    max,
    canAddMore: rows.length < max,
    payoutDelayHours: payoutDelayHours(),
  };
};

const settlementFields = (settlement, branch) => ({
  method: settlement.method,
  beneficiaryName: settlement.beneficiaryName,
  accountLast4: settlement.method === 'bank' ? last4(settlement.accountNumber) : null,
  ifsc: settlement.method === 'bank' ? settlement.ifsc : null,
  bankName: branch?.bank ?? null,
  branch: branch?.branch ?? null,
  city: branch?.city ?? null,
  vpa: settlement.method === 'upi' ? settlement.vpa : null,
});

/**
 * The IFSC must exist before a bank reaches Razorpay — an unknown one is a 400
 * on the field, not a failed ₹1 test hours later. An outage of the lookup does
 * not block: Razorpay checks the bank anyway.
 */
const branchFor = async (settlement) => {
  if (settlement?.method !== 'bank') return null;
  const { branch, checked } = await tryLookupIfsc(settlement.ifsc);
  if (checked && !branch) {
    throw new ApiError(400, "settlement.ifsc: We couldn't find this IFSC — check it", {
      'settlement.ifsc': "We couldn't find this IFSC — check it",
      reason: 'ifsc_not_found',
    });
  }
  return branch;
};

/**
 * Tells the host when an account crosses into something they must act on or
 * can stop worrying about. Silent for every other transition.
 */
const announce = (row, before) => {
  if (row.status === before) return;
  const type =
    row.status === 'activated'
      ? 'payout_account_activated'
      : row.status === 'needs_clarification'
        ? 'payout_account_needs_clarification'
        : null;
  if (!type) return;
  notify({
    userId: row.userId,
    type,
    subject: { kind: 'payout_account', id: String(row._id) },
    deepLink: `/host/payout-accounts/${row._id}`,
  });
};

/**
 * An account that has just activated becomes the default when the current
 * default cannot receive money (not activated, or none) — so default-following
 * hotspots start paying the host as soon as they can. An active default is
 * never displaced. Call before `row.save()`.
 */
const promoteDefault = async (row) => {
  if (row.status !== 'activated' || row.isDefault || row.removedAt) return;
  const current = await HostPayoutAccount.findOne({ userId: row.userId, ...live, isDefault: true }).select('status').lean();
  if (current?.status === 'activated') return;
  await HostPayoutAccount.updateMany({ userId: row.userId, _id: { $ne: row._id } }, { $set: { isDefault: false } });
  row.isDefault = true;
  logger.info(`Payout account ${row._id} (user ${row.userId}) activated — now the default`);
};

/** A new bank on an activated account takes over once Razorpay's active configuration shows it. */
const promotePendingSettlement = (row, product) => {
  if (!row.pendingSettlement) return;
  const active = product?.active_configuration?.settlements;
  if (!active?.account_number) return;
  const pending = row.pendingSettlement;
  if (last4(active.account_number) === pending.accountLast4 && String(active.ifsc_code ?? '').toUpperCase() === pending.ifsc) {
    row.settlement = pending;
    row.pendingSettlement = null;
    row.pendingSettlementAt = null;
  }
};

/**
 * Re-reads the account and its Route product from Razorpay and stores the
 * outcome. The event that triggered it is never trusted for the status itself —
 * this is what makes webhooks arriving out of order harmless.
 */
export const syncPayoutAccount = async (row) => {
  if (!row?.accountId) return row;
  const { linkedAccount } = gatewayFor('razorpay');
  const before = row.status;

  const account = await linkedAccount.fetch(row.accountId);
  const product = row.productId ? await linkedAccount.fetchProduct(row.accountId, row.productId) : null;

  row.accountStatus = account.status ?? row.accountStatus;
  if (product) {
    row.activationStatus = product.activation_status ?? row.activationStatus;
    row.requirements = toRequirements(product);
    promotePendingSettlement(row, product);
  }
  setStatus(row, toStatus(row));
  await promoteDefault(row);
  row.syncedAt = new Date();
  await row.save();

  announce(row, before);
  return row;
};

/**
 * Razorpay refusing our reference_id on the create call ("This code is already
 * in use, please try another."). Each row's reference_id is unique to it, so in
 * live mode this means a create for this very row already went through and its
 * response never reached us. Retrying cannot succeed, and a new reference_id
 * would make a second linked account for the same host.
 */
const isRefConflict = (error) =>
  error.details?.field === 'reference_id' || /code is already in use/i.test(String(error.message));

/** "Merchant email already exists for account" — one linked account per email. */
const isEmailConflict = (error) => /email already exists/i.test(String(error.message));

const isTestMode = () => String(env.payments.razorpay.keyId ?? '').startsWith('rzp_test_');

/**
 * The create call. On test keys only, a reference_id or email that Razorpay
 * already holds is retried with a fresh one (up to 3 times): test-mode
 * conflicts come from leftovers of earlier runs or reset databases, not from
 * a lost reply, so a second linked account there costs nothing. On live keys
 * the error goes straight up — see `isRefConflict` for why.
 */
const createLinkedAccount = async (row, host) => {
  const { linkedAccount } = gatewayFor('razorpay');
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await linkedAccount.create({ ...host, referenceId: row.referenceId, email: row.providerEmail });
    } catch (error) {
      const ref = isRefConflict(error);
      const mail = isEmailConflict(error);
      if (!isTestMode() || attempt > 3 || (!ref && !mail)) throw error;
      const tag = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      if (ref) row.referenceId = `${String(row.userId).slice(-15)}t${tag}`;
      if (mail) {
        const at = row.providerEmail.lastIndexOf('@');
        row.providerEmail = `${row.providerEmail.slice(0, at)}+t${tag}${row.providerEmail.slice(at)}`;
      }
      await row.save();
      logger.warn(
        `Test mode: Razorpay refused ${ref ? 'reference_id' : 'email'} for payout account ${row._id} — retrying with ${row.referenceId} / ${row.providerEmail}`
      );
    }
  }
};

/**
 * Runs whichever of the four onboarding calls have not succeeded yet.
 *
 * Each id is saved the moment Razorpay issues it, so a failure on call three
 * leaves calls one and two recorded and the next Submit carries on from three.
 * The failure is saved on the row (`lastError`) and rethrown with the step it
 * stopped at, so the form can say which part to fix.
 */
const runOnboarding = async (row, input) => {
  const { linkedAccount } = gatewayFor('razorpay');
  const host = { ...input, userId: row.userId, referenceId: row.referenceId, email: row.providerEmail };
  let current = 'account';

  try {
    if (!row.accountId) {
      const account = await createLinkedAccount(row, host);
      Object.assign(host, { referenceId: row.referenceId, email: row.providerEmail });
      row.accountId = account.id;
      row.accountStatus = account.status ?? null;
      row.step = 'account';
      row.supportReason = null;
      row.supportFlaggedAt = null;
      await row.save();
    }

    current = 'stakeholder';
    if (!row.stakeholderId) {
      const stakeholder = await linkedAccount.createStakeholder(row.accountId, host);
      row.stakeholderId = stakeholder.id;
      row.step = 'stakeholder';
      await row.save();
    }

    current = 'product';
    if (!row.productId) {
      const product = await linkedAccount.requestProduct(row.accountId);
      row.productId = product.id;
      row.step = 'product';
      await row.save();
    }

    current = 'settlement';
    const product = await linkedAccount.configureProduct(row.accountId, row.productId, input.settlement);
    row.step = 'configured';
    row.activationStatus = product.activation_status ?? null;
    row.requirements = toRequirements(product);
    row.lastError = null;
    row.lastErrorField = null;
    row.lastErrorStep = null;
    row.submittedAt ??= new Date();
  } catch (error) {
    row.lastError = error.message;
    row.lastErrorField = error.details?.field ?? null;
    row.lastErrorStep = current;
    setStatus(row, toStatus(row));
    const refConflict = current === 'account' && isRefConflict(error);
    if (refConflict) {
      row.supportReason = 'provider_ref_conflict';
      row.supportFlaggedAt ??= new Date();
    }
    await row.save();
    if (refConflict) {
      logger.error(
        `Payout account ${row._id} (user ${row.userId}) needs support: Razorpay reference_id ${row.referenceId} is already in use — attach its acc_ id via POST /admin/payout-accounts/${row._id}/attach`
      );
      throw new ApiError(409, issueFor(row).message, {
        reason: 'needs_support',
        payoutAccountId: String(row._id),
      });
    }
    logger.warn(`Payout onboarding for ${row.userId} (#${row.seq}) stopped at ${current}: ${error.message}`);
    throw new ApiError(error.statusCode ?? 502, error.message, {
      ...(error.details ?? {}),
      step: current,
      fixStep: screenFor(error.details?.field) ?? { stakeholder: 'details', settlement: 'bank' }[current] ?? null,
      payoutAccountId: String(row._id),
    });
  }

  const before = row.status;
  setStatus(row, toStatus(row));
  await promoteDefault(row);
  row.syncedAt = new Date();
  await row.save();
  announce(row, before);
  return row;
};

/** Writes the form onto a row — used by a first Submit and a resubmit alike. */
const applyForm = async (row, input, { tokenEmail }) => {
  const email = input.email ?? row.email ?? tokenEmail;
  if (!email) throw new ApiError(400, 'email: Enter the email for payout updates', { email: 'Enter the email for payout updates' });
  const branch = await branchFor(input.settlement);

  row.set({
    legalName: input.legalName,
    email,
    phone: input.phone,
    panLast4: last4(input.pan),
    address: input.address,
    settlement: settlementFields(input.settlement, branch),
    tncAcceptedAt: new Date(),
  });
  return email;
};

/**
 * The email Razorpay is given. The first account uses the host's; every later
 * one a `+<seq>` alias, because Razorpay allows one linked account per email —
 * unless the host typed an email none of their accounts has used yet.
 */
const providerEmailFor = async (userId, seq, email) => {
  if (seq === 1) return email;
  const used = await HostPayoutAccount.exists({ userId, providerEmail: email.toLowerCase() });
  if (!used) return email;
  const at = email.lastIndexOf('@');
  return `${email.slice(0, at)}+${seq}${email.slice(at)}`;
};

const referenceIdFor = (userId, seq) =>
  seq === 1 ? String(userId).slice(-20) : `${String(userId).slice(-17)}r${String(seq).padStart(2, '0')}`;

/**
 * POST — a new payout account. Refused when the host is at the limit, or when
 * another account's setup is unfinished (finish or remove that one first — a
 * trail of half-created Razorpay accounts helps nobody).
 *
 * An unfinished account that never reached Razorpay (no `accountId`) does not
 * block: there is no Razorpay object to trail, and its retry can be stuck for
 * good (Razorpay refusing its reference_id) — while, as the default, it cannot
 * be removed either, so the host would have no way out. If that account is the
 * default, the new one takes the default over.
 */
export const createPayoutAccount = async (userId, input, { tokenEmail } = {}) => {
  const rows = await HostPayoutAccount.find({ userId, ...live });
  const unfinished = rows.find((r) => r.step !== 'configured' && r.accountId);
  if (unfinished) {
    throw new ApiError(409, 'Finish setting up your other payout account first — or remove it', {
      reason: 'incomplete_exists',
      payoutAccountId: String(unfinished._id),
    });
  }
  const max = env.payments.razorpay.payoutAccountsMax;
  if (rows.length >= max) {
    throw new ApiError(409, `You can have up to ${max} payout accounts — remove one to add another`, {
      reason: 'limit_reached',
      max,
    });
  }

  const everMade = await HostPayoutAccount.countDocuments({ userId });
  const seq = everMade + 1;
  // A new account is never active yet, so it takes the default only from a
  // default that cannot receive money either — and then only when asked, or
  // when that default never reached Razorpay. An active default is kept; the
  // new account becomes default by itself once it activates (promoteDefault).
  const currentDefault = rows.find((r) => r.isDefault);
  const activeElsewhere = currentDefault ? currentDefault.status === 'activated' : rows.some((r) => r.status === 'activated');
  const row = new HostPayoutAccount({
    userId,
    seq,
    referenceId: referenceIdFor(userId, seq),
    isDefault:
      rows.length === 0 ||
      (!activeElsewhere && (Boolean(input.makeDefault) || !currentDefault?.accountId)),
  });
  const email = await applyForm(row, input, { tokenEmail });
  row.providerEmail = await providerEmailFor(userId, seq, email);
  row.statusChangedAt = new Date();
  await row.save();
  if (row.isDefault && rows.length) {
    await HostPayoutAccount.updateMany({ userId, _id: { $ne: row._id } }, { $set: { isDefault: false } });
  }

  return runOnboarding(row, input);
};

const findOwn = async (userId, id) => {
  const row = /^[a-f\d]{24}$/i.test(String(id)) ? await HostPayoutAccount.findOne({ _id: id, userId, ...live }) : null;
  if (!row) throw new ApiError(404, 'Payout account not found');
  return row;
};

/** POST /:id/resubmit — the whole form again for a Submit that stopped part-way; resumes where it stopped. */
export const resubmitPayoutAccount = async (userId, id, input, { tokenEmail } = {}) => {
  const row = await findOwn(userId, id);
  if (row.step === 'configured') {
    throw new ApiError(409, 'This payout account is already set up — use PATCH to change your details or bank', {
      reason: 'already_configured',
      status: row.status,
    });
  }
  // On test keys a flagged row may retry: the create call there picks a fresh reference_id itself.
  if (row.supportReason && !row.accountId && !isTestMode()) {
    throw new ApiError(409, issueFor(row).message, { reason: 'needs_support', payoutAccountId: String(row._id) });
  }
  await applyForm(row, input, { tokenEmail });
  await row.save();
  return runOnboarding(row, input);
};

/**
 * PATCH — the "needs clarification" fix, or a new bank.
 *
 * Only the Razorpay objects the change touches are updated. A new bank on an
 * activated account goes on as Razorpay's requested configuration and waits in
 * `pendingSettlement`: payouts keep going to the verified one until the new one
 * is verified, so a host is never left with nowhere to be paid mid-change.
 */
export const updatePayoutAccount = async (userId, id, input) => {
  const row = await findOwn(userId, id);
  if (row.step !== 'configured') {
    throw new ApiError(409, 'Your payout setup is not finished — submit the whole form again to resume', {
      reason: 'incomplete',
      step: row.step,
    });
  }
  if (row.status === 'suspended' || row.status === 'rejected') {
    throw new ApiError(409, 'This payout account cannot be changed — add a different account or contact support', {
      reason: row.status,
      status: row.status,
    });
  }

  const branch = input.settlement ? await branchFor(input.settlement) : null;
  const { linkedAccount } = gatewayFor('razorpay');
  const host = {
    legalName: input.legalName,
    phone: input.phone,
    address: input.address,
    pan: input.pan,
    email: row.providerEmail ?? row.email,
  };

  if (input.legalName || input.phone || input.address) {
    await linkedAccount.update(row.accountId, host);
  }
  if (row.stakeholderId && (input.pan || input.legalName || input.address)) {
    await linkedAccount.updateStakeholder(row.accountId, row.stakeholderId, {
      ...host,
      legalName: input.legalName ?? row.legalName,
    });
  }
  if (input.settlement) {
    await linkedAccount.configureProduct(row.accountId, row.productId, input.settlement);
    const next = settlementFields(input.settlement, branch);
    if (row.status === 'activated') {
      row.pendingSettlement = next;
      row.pendingSettlementAt = new Date();
    } else {
      row.settlement = next;
    }
  }

  row.set({
    ...(input.legalName ? { legalName: input.legalName } : {}),
    ...(input.phone ? { phone: input.phone } : {}),
    ...(input.pan ? { panLast4: last4(input.pan) } : {}),
    ...(input.address ? { address: input.address } : {}),
    lastError: null,
  });
  await row.save();

  return syncPayoutAccount(row);
};

/**
 * POST /:id/default — payouts for hotspots that picked no account go here.
 * Only an activated account (ruled 2026-10-01): a default that cannot receive
 * transfers sends every default-following hotspot's money to the platform.
 */
export const setDefaultPayoutAccount = async (userId, id) => {
  const row = await findOwn(userId, id);
  if (row.status !== 'activated') {
    throw new ApiError(409, 'Only an active payout account can be the default — this one is not verified yet', {
      reason: 'not_active',
      status: row.status,
    });
  }
  await HostPayoutAccount.updateMany({ userId, _id: { $ne: row._id } }, { $set: { isDefault: false } });
  row.isDefault = true;
  await row.save();
  return row;
};

/**
 * What still depends on an account — why "Remove" may be refused.
 *
 *   upcoming — a paid hotspot not yet ended that picked this account
 *              (or the default, when this is it): new seats would pay into it.
 *   onHold   — captured payments whose share sits in this linked account until
 *              `payoutHoldUntil`: a refund must reverse it from here.
 */
export const payoutAccountUsage = async (row) => {
  const now = new Date();
  const hotspotFilter = {
    hostUserId: row.userId,
    'pricing.mode': 'paid',
    status: 'published',
    endsAt: { $gt: now },
    $or: [
      { payoutAccountId: String(row._id) },
      ...(row.isDefault ? [{ payoutAccountId: null }, { payoutAccountId: { $exists: false } }] : []),
    ],
  };
  const [upcoming, held] = await Promise.all([
    Hotspot.find(hotspotFilter).select('_id name startsAt endsAt payoutAccountId').lean(),
    row.accountId
      ? Payment.aggregate([
          { $match: { payoutAccountId: row.accountId, status: 'captured', $or: [{ payoutHoldUntil: { $gt: now } }, { 'reportHold.active': true }] } },
          { $group: { _id: '$hotspot', amountMinor: { $sum: '$amountMinor' }, seats: { $sum: 1 }, releaseAt: { $max: '$payoutHoldUntil' } } },
        ])
      : [],
  ]);

  const seatCounts = upcoming.length
    ? await Payment.aggregate([
        { $match: { hotspot: { $in: upcoming.map((h) => h._id) }, status: 'captured' } },
        { $group: { _id: '$hotspot', seats: { $sum: 1 } } },
      ])
    : [];
  const seatsBy = new Map(seatCounts.map((s) => [String(s._id), s.seats]));

  const heldIds = held.map((h) => h._id);
  const heldNames = heldIds.length
    ? new Map((await Hotspot.find({ _id: { $in: heldIds } }).select('_id name endsAt').lean()).map((h) => [String(h._id), h]))
    : new Map();

  const byId = new Map();
  for (const h of upcoming) {
    byId.set(String(h._id), {
      hotspotId: String(h._id),
      name: h.name,
      startsAt: h.startsAt ?? null,
      endsAt: h.endsAt ?? null,
      upcoming: true,
      paidSeats: seatsBy.get(String(h._id)) ?? 0,
      onHold: 0,
      releaseAt: null,
      canMove: true,
      usesDefault: !h.payoutAccountId,
    });
  }
  for (const h of held) {
    const id = String(h._id);
    const entry = byId.get(id) ?? {
      hotspotId: id,
      name: heldNames.get(id)?.name ?? null,
      startsAt: null,
      endsAt: heldNames.get(id)?.endsAt ?? null,
      upcoming: false,
      paidSeats: h.seats,
      onHold: 0,
      releaseAt: null,
      canMove: false,
      usesDefault: false,
    };
    entry.onHold = h.amountMinor / 100;
    entry.releaseAt = h.releaseAt;
    byId.set(id, entry);
  }
  return [...byId.values()];
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Whether Remove is allowed, and why not (ruled 2026-10-01): an account linked
 * to a hotspot that has not ended yet cannot be removed — no move flow, the host
 * removes it once those hotspots are over. Ended hotspots never block, money
 * still on hold included: a hold releases, and a refund reverses, against the
 * `acc_…` stored on each payment, whatever happens to this row.
 *
 *   in_use      — a published paid hotspot not yet ended pays into it (picked
 *                 it, or picked none while this is the default)
 *   last_active — it is activated and no other account is: add and verify another first
 *   is_default  — the host has other accounts; one of them must be the default first
 */
export const removalCheck = async (row) => {
  const upcomingHotspots = await Hotspot.countDocuments({
    hostUserId: row.userId,
    'pricing.mode': 'paid',
    status: 'published',
    endsAt: { $gt: new Date() },
    $or: [
      { payoutAccountId: String(row._id) },
      ...(row.isDefault ? [{ payoutAccountId: null }, { payoutAccountId: { $exists: false } }] : []),
    ],
  });
  if (upcomingHotspots) {
    return {
      canRemove: false,
      reason: 'in_use',
      message: `This account is linked to ${plural(upcomingHotspots, 'hotspot')} that ${upcomingHotspots === 1 ? "hasn't" : "haven't"} ended yet — you can remove it once ${upcomingHotspots === 1 ? 'it ends' : 'they end'}`,
      upcomingHotspots,
    };
  }
  // Ruled 2026-10-01: the host's last active account goes only once another one is active.
  if (row.status === 'activated') {
    const otherActive = await HostPayoutAccount.countDocuments({
      userId: row.userId,
      ...live,
      status: 'activated',
      _id: { $ne: row._id },
    });
    if (!otherActive) {
      return {
        canRemove: false,
        reason: 'last_active',
        message: 'This is your only active payout account — add and verify another one before removing it',
        upcomingHotspots: 0,
      };
    }
  }
  const others = row.isDefault
    ? await HostPayoutAccount.countDocuments({ userId: row.userId, ...live, _id: { $ne: row._id } })
    : 0;
  if (others > 0) {
    return {
      canRemove: false,
      reason: 'is_default',
      message: 'This is your default payout account — make another account the default first',
      upcomingHotspots: 0,
    };
  }
  return { canRemove: true, reason: null, message: null, upcomingHotspots: 0 };
};

/**
 * DELETE — takes the account off the host's list. Refused (409) per
 * `removalCheck`. Razorpay cannot delete a linked account, so it stays there,
 * unused.
 */
export const removePayoutAccount = async (userId, id) => {
  const row = await findOwn(userId, id);
  const check = await removalCheck(row);
  if (!check.canRemove) {
    throw new ApiError(409, check.message, {
      reason: check.reason,
      ...(check.reason === 'in_use' ? { upcomingHotspots: check.upcomingHotspots } : {}),
    });
  }

  row.removedAt = new Date();
  row.isDefault = false;
  await row.save();
  return row;
};

/** Admin — the accounts waiting on support, oldest first. */
export const listPayoutAccountsNeedingSupport = async () => {
  const rows = await HostPayoutAccount.find({ supportReason: { $ne: null }, ...live }).sort({ supportFlaggedAt: 1 }).lean();
  return rows.map((row) => ({
    id: String(row._id),
    userId: row.userId,
    reason: row.supportReason,
    flaggedAt: row.supportFlaggedAt,
    legalName: row.legalName,
    email: row.email,
    /** What to search for in the Razorpay dashboard (Route → Linked accounts). */
    providerEmail: row.providerEmail ?? row.email,
    referenceId: row.referenceId,
    lastError: row.lastError,
    createdAt: row.createdAt,
  }));
};

/**
 * Admin — links the Razorpay account a lost create response left behind, so
 * the host's next Continue setup resumes from the stakeholder call instead of
 * creating again. Razorpay must answer with this row's own reference_id: that
 * is what proves the account is this submission and not someone else's.
 */
export const attachProviderAccount = async (id, accountId) => {
  const row = /^[a-f\d]{24}$/i.test(String(id)) ? await HostPayoutAccount.findOne({ _id: id, ...live }) : null;
  if (!row) throw new ApiError(404, 'Payout account not found');
  if (row.accountId) {
    throw new ApiError(409, `This payout account already has ${row.accountId}`, { reason: 'already_attached', accountId: row.accountId });
  }
  const taken = await HostPayoutAccount.findOne({ accountId }).select('_id userId').lean();
  if (taken) {
    throw new ApiError(409, `${accountId} is already linked to payout account ${taken._id}`, {
      reason: 'attached_elsewhere',
      payoutAccountId: String(taken._id),
      userId: taken.userId,
    });
  }

  const { linkedAccount } = gatewayFor('razorpay');
  const account = await linkedAccount.fetch(accountId);
  if (account.reference_id !== row.referenceId) {
    throw new ApiError(409, "That Razorpay account's reference_id is not this payout account's", {
      reason: 'reference_mismatch',
      expected: row.referenceId,
      found: account.reference_id ?? null,
    });
  }

  const before = row.status;
  row.set({
    accountId,
    accountStatus: account.status ?? null,
    step: 'account',
    supportReason: null,
    supportFlaggedAt: null,
    lastError: 'Continue setup — send your details again to finish',
    lastErrorField: null,
    lastErrorStep: 'stakeholder',
  });
  setStatus(row, toStatus(row));
  await row.save();
  logger.info(`Payout account ${row._id} (user ${row.userId}) attached to ${accountId} by support (was ${before})`);

  notify({
    userId: row.userId,
    type: 'payout_account_setup_resumed',
    subject: { kind: 'payout_account', id: String(row._id) },
    deepLink: `/host/payout-accounts/${row._id}`,
  });
  return row;
};

/**
 * One account, refreshed from Razorpay at most once a minute while it is still
 * moving. An activated account with no bank change pending is not re-read on
 * every open; the webhook moves it if Razorpay suspends it.
 */
const refresh = async (row) => {
  // Accounts set up before the IFSC lookup existed get their bank name on first read.
  if (row.settlement?.ifsc && !row.settlement.bankName) {
    const { branch } = await tryLookupIfsc(row.settlement.ifsc);
    if (branch) {
      row.settlement.bankName = branch.bank;
      row.settlement.branch = branch.branch;
      row.settlement.city = branch.city;
      await row.save();
    }
  }
  const settled = (row.status === 'activated' && !row.pendingSettlement) || row.status === 'rejected';
  const fresh = row.syncedAt && Date.now() - row.syncedAt.getTime() < env.payments.razorpay.accountSyncSeconds * 1000;
  if (!row.accountId || settled || fresh) return row;
  try {
    return await syncPayoutAccount(row);
  } catch (error) {
    // Razorpay down must not blank the screen; the stored status is still true.
    logger.warn(`Payout account refresh failed for ${row.userId}: ${error.message}`);
    return row;
  }
};

/** Every live account, default first, then oldest first. */
export const readPayoutAccounts = async (userId) => {
  const rows = await HostPayoutAccount.find({ userId, ...live }).sort({ isDefault: -1, createdAt: 1 });
  return Promise.all(rows.map(refresh));
};

export const readPayoutAccount = async (userId, id) => refresh(await findOwn(userId, id));

/** The legacy single-account GET: the default account, else the newest. */
export const readDefaultPayoutAccount = async (userId) => {
  const rows = await readPayoutAccounts(userId);
  return rows.find((r) => r.isDefault) ?? rows.at(-1) ?? null;
};

/** The legacy single-account POST: resumes an unfinished account, else creates one. */
export const submitLegacyPayoutAccount = async (userId, input, opts) => {
  const unfinished = await HostPayoutAccount.findOne({ userId, ...live, step: { $ne: 'configured' } });
  if (unfinished) return resubmitPayoutAccount(userId, unfinished._id, input, opts);
  const any = await HostPayoutAccount.exists({ userId, ...live });
  if (any) {
    throw new ApiError(409, 'Your payout account is already set up — use PATCH to change it, or POST /hotspots/me/payout-accounts to add another', {
      reason: 'already_configured',
    });
  }
  return createPayoutAccount(userId, input, opts);
};

/** A Route webhook for this account — re-read it. Unknown accounts are ignored. */
export const onPayoutAccountEvent = async (accountId) => {
  if (!accountId) return;
  const row = await HostPayoutAccount.findOne({ accountId });
  if (!row) {
    logger.warn(`Route webhook for unknown linked account ${accountId}`);
    return;
  }
  await syncPayoutAccount(row);
};

/**
 * Checks a `payoutAccountId` sent on a hotspot: the host's own, not removed,
 * not rejected or suspended. Verifying accounts are allowed — the hotspot's
 * share waits until the account is activated.
 */
export const assertUsablePayoutAccount = async (userId, id) => {
  if (id === null || id === undefined) return null;
  const row = /^[a-f\d]{24}$/i.test(String(id)) ? await HostPayoutAccount.findOne({ _id: id, userId, ...live }) : null;
  if (!row) {
    throw new ApiError(400, "payoutAccountId: That payout account isn't yours or was removed", {
      payoutAccountId: "That payout account isn't yours or was removed",
    });
  }
  if (row.status === 'rejected' || row.status === 'suspended') {
    throw new ApiError(400, "payoutAccountId: This payout account can't receive payouts", {
      payoutAccountId: "This payout account can't receive payouts",
      reason: row.status,
    });
  }
  return String(row._id);
};

/**
 * Where a new payment's host share goes: the Razorpay account of the payout
 * account the hotspot picked — or, when it picked none, the host's default —
 * provided it is activated. Anything else is null and the platform keeps the
 * share to settle by hand, because Razorpay refuses a transfer to an account
 * that is not live, and a refused transfer fails the whole order. A hotspot
 * that picked a still-verifying account is not silently paid into another one.
 */
export const payoutAccountIdFor = async (hostUserId, chosenId = null) => {
  if (chosenId) {
    const row = await HostPayoutAccount.findOne({ _id: chosenId, userId: hostUserId, ...live }).select('accountId status').lean();
    return row?.status === 'activated' ? row.accountId : null;
  }
  // No choice: the default. A host with no default flagged (rows from before
  // multi-account) falls back to their oldest activated account.
  const row =
    (await HostPayoutAccount.findOne({ userId: hostUserId, ...live, isDefault: true }).select('accountId status').lean()) ??
    (await HostPayoutAccount.findOne({ userId: hostUserId, ...live, status: 'activated' }).sort({ createdAt: 1 }).select('accountId status').lean());
  return row?.status === 'activated' ? row.accountId : null;
};

/**
 * The paid-publish gate (`REQUIRE_ACTIVE_PAYOUT_FOR_PAID`): a paid hotspot may
 * go live only when the account it will pay into — the one it picked, or the
 * default — is activated. Drafts are never checked; the host saves one and
 * publishes once verified. No-op while the setting is off.
 */
export const assertCanPublishPaid = async (userId, chosenId = null) => {
  if (!env.payments.razorpay.requireActivePayoutForPaid) return;
  if (await payoutAccountIdFor(userId, chosenId)) return;
  const row = chosenId
    ? await HostPayoutAccount.findOne({ _id: chosenId, userId, ...live }).select('status').lean()
    : await HostPayoutAccount.findOne({ userId, ...live, isDefault: true }).select('status').lean();
  throw new ApiError(
    422,
    row
      ? "Paid hotspots go live once your payout account is verified — save this as a draft and publish when it's done"
      : 'Add a payout account and get it verified to publish paid hotspots — save this as a draft for now',
    { reason: 'payout_not_active', payoutAccountId: chosenId ?? (row ? String(row._id) : null), status: row?.status ?? null }
  );
};

/** For the IFSC lookup endpoint: 404 when the IFSC does not exist. */
export const ifscJson = async (ifsc) => {
  const branch = await lookupIfsc(ifsc);
  if (!branch) throw new ApiError(404, "We couldn't find this IFSC — check it", { reason: 'ifsc_not_found' });
  return branch;
};
