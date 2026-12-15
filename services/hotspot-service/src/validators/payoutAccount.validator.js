import { z } from 'zod';

import { env } from '../config/env.js';
import { findState } from '../utils/indianStates.js';

/**
 * The host payout form — Razorpay Route's mandatory fields for an individual,
 * and nothing else (see models/hostPayoutAccount.model.js).
 *
 * Each rule is Razorpay's own, checked here so a typo is a 400 on the field
 * rather than a 502 from the provider three calls into onboarding, after an
 * account has already been half-created.
 */

/** "Rahul Sharma" as on PAN. Razorpay's floor is 4 characters. */
const legalName = z
  .string()
  .trim()
  .min(4, 'Enter your full name as on PAN (at least 4 characters)')
  .max(200, 'Name is too long');

/**
 * "+91 98765 43210" or "098765 43210" is accepted and sent as 9876543210. The
 * country code is dropped because the stakeholder call allows only 8–11 digits
 * ("The primary must be between 8 and 11 digits"), and every host is Indian.
 */
const phone = z
  .string()
  .transform((value) => value.replace(/\D/g, '').replace(/^(91(?=\d{10}$)|0(?=\d{10}$))/, ''))
  .refine((value) => value.length >= 8 && value.length <= 11, 'Enter a valid phone number');

/** An individual's PAN: fourth character P. */
const pan = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/, 'Enter a valid personal PAN, like ABCPE1234F');

const address = z.object({
  street1: z.string().trim().min(1, 'Enter your address').max(100, 'Keep the first line under 100 characters'),
  // Razorpay refuses the account without it ("The street2 field is required"), docs notwithstanding.
  street2: z.string().trim().min(1, 'Enter the second address line — area or landmark').max(100, 'Keep the second line under 100 characters'),
  city: z.string().trim().min(2, 'Enter your city').max(50),
  // The State Picker sends the code ("DL"); a full name is accepted too. Stored as the code.
  state: z
    .string()
    .trim()
    .refine((value) => findState(value), 'Choose your state from the list')
    .transform((value) => findState(value).code),
  postalCode: z.string().trim().regex(/^\d{6}$/, 'Enter a 6-digit PIN code'),
});

const beneficiaryName = z.string().trim().min(3, 'Enter the account holder name').max(120);

const bank = z.object({
  method: z.literal('bank'),
  accountNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{5,20}$/, 'Account number is 5–20 letters or digits'),
  ifsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC, like HDFC0001234'),
  beneficiaryName,
});

const upi = z.object({
  method: z.literal('upi'),
  vpa: z
    .string()
    .trim()
    .regex(/^[\w.-]{2,256}@[A-Za-z]{2,64}$/, 'Enter a UPI ID like name@okhdfcbank'),
  beneficiaryName,
});

const settlement = z
  .discriminatedUnion('method', [bank, upi], {
    errorMap: () => ({ message: 'Choose bank or upi as the payout method' }),
  })
  .refine(
    (value) => value.method !== 'upi' || env.payments.razorpay.upiSettlementEnabled,
    'UPI payouts are not available yet — add a bank account'
  );

/** POST — the whole form, one Submit. `email` defaults to the account's. */
export const createPayoutAccountSchema = z.object({
  legalName,
  email: z.string().trim().email('Enter a valid email').optional(),
  phone,
  pan,
  address,
  settlement,
  /** Second or third account only — the "Make this my default account" toggle. The first is always the default. */
  makeDefault: z.boolean().optional(),
  tncAccepted: z.literal(true, {
    errorMap: () => ({ message: 'Accept the terms to receive payouts' }),
  }),
});

/** PATCH — fix what Razorpay asked for, or change where payouts go. */
export const updatePayoutAccountSchema = z
  .object({
    legalName: legalName.optional(),
    phone: phone.optional(),
    pan: pan.optional(),
    address: address.optional(),
    settlement: settlement.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Nothing to update');

/** Admin attach — the `acc_…` support found in the Razorpay dashboard. */
export const attachProviderAccountSchema = z.object({
  accountId: z
    .string()
    .trim()
    .regex(/^acc_[A-Za-z0-9]{6,30}$/, "Enter the Razorpay linked account id — it starts with acc_"),
});
