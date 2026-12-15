/**
 * India's 28 states and 8 union territories, for the payout address.
 *
 * The State Picker shows the name with its code ("Delhi · DL") and the app sends
 * the code. The code is what we store and return; Razorpay is sent the name in
 * capitals ("MAHARASHTRA"), the form every live-tested account was created with.
 *
 * Codes are the vehicle-registration / GST abbreviations the picker prints.
 */
export const INDIAN_STATES = [
  { code: 'AN', name: 'Andaman and Nicobar Islands' },
  { code: 'AP', name: 'Andhra Pradesh' },
  { code: 'AR', name: 'Arunachal Pradesh' },
  { code: 'AS', name: 'Assam' },
  { code: 'BR', name: 'Bihar' },
  { code: 'CH', name: 'Chandigarh' },
  { code: 'CG', name: 'Chhattisgarh' },
  { code: 'DH', name: 'Dadra and Nagar Haveli and Daman and Diu' },
  { code: 'DL', name: 'Delhi' },
  { code: 'GA', name: 'Goa' },
  { code: 'GJ', name: 'Gujarat' },
  { code: 'HR', name: 'Haryana' },
  { code: 'HP', name: 'Himachal Pradesh' },
  { code: 'JK', name: 'Jammu and Kashmir' },
  { code: 'JH', name: 'Jharkhand' },
  { code: 'KA', name: 'Karnataka' },
  { code: 'KL', name: 'Kerala' },
  { code: 'LA', name: 'Ladakh' },
  { code: 'LD', name: 'Lakshadweep' },
  { code: 'MP', name: 'Madhya Pradesh' },
  { code: 'MH', name: 'Maharashtra' },
  { code: 'MN', name: 'Manipur' },
  { code: 'ML', name: 'Meghalaya' },
  { code: 'MZ', name: 'Mizoram' },
  { code: 'NL', name: 'Nagaland' },
  { code: 'OD', name: 'Odisha' },
  { code: 'PY', name: 'Puducherry' },
  { code: 'PB', name: 'Punjab' },
  { code: 'RJ', name: 'Rajasthan' },
  { code: 'SK', name: 'Sikkim' },
  { code: 'TN', name: 'Tamil Nadu' },
  { code: 'TS', name: 'Telangana' },
  { code: 'TR', name: 'Tripura' },
  { code: 'UP', name: 'Uttar Pradesh' },
  { code: 'UK', name: 'Uttarakhand' },
  { code: 'WB', name: 'West Bengal' },
];

const byCode = new Map(INDIAN_STATES.map((s) => [s.code, s]));
const squash = (value) => String(value ?? '').toLowerCase().replace(/[^a-z]/g, '');
const byName = new Map(INDIAN_STATES.map((s) => [squash(s.name), s]));

/**
 * "DL", "dl", "Delhi" or "DELHI" → `{ code: 'DL', name: 'Delhi' }`; anything else → null.
 * Names are accepted so rows saved before the picker existed still resolve.
 */
export const findState = (value) => byCode.get(String(value ?? '').trim().toUpperCase()) ?? byName.get(squash(value)) ?? null;
