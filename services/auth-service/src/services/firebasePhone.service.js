import jwt from 'jsonwebtoken';

import { env } from '../config/env.js';
import { phoneTokenInvalid, phoneVerificationUnavailable } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

/**
 * Proves a phone number with Firebase Phone Auth.
 *
 * The app does the SMS part with the Firebase SDK (`verifyPhoneNumber` →
 * code → `signInWithCredential`) and sends us the resulting Firebase ID token.
 * Google sends the SMS, so this service needs no SMS provider and no key —
 * only FIREBASE_PROJECT_ID. The token is checked against Google's public
 * signing certificates, the way the Firebase Admin SDK does it, without
 * pulling the whole SDK in for one call.
 *
 * Returns the number in E.164 ("+919876543210").
 */

const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

// A phone token older than this is refused: the number should have been
// proven just now, not reused from an old app session.
const MAX_AUTH_AGE_SECONDS = 10 * 60;

let certCache = { certs: null, expiresAt: 0 };

const fetchCerts = async () => {
  if (certCache.certs && Date.now() < certCache.expiresAt) return certCache.certs;

  const response = await fetch(CERTS_URL);
  if (!response.ok) throw new Error(`Firebase certs answered ${response.status}`);
  const certs = await response.json();

  // Google says how long the set is good for; keep it that long.
  const maxAge = /max-age=(\d+)/.exec(response.headers.get('cache-control') || '');
  certCache = { certs, expiresAt: Date.now() + (maxAge ? Number(maxAge[1]) : 3600) * 1000 };
  return certs;
};

export const verifyFirebasePhoneToken = async (idToken) => {
  // Development only (PHONE_DEV_BYPASS=true): "dev:+919999900001".
  if (env.firebase.phoneDevBypass && idToken.startsWith('dev:')) {
    const phone = idToken.slice(4).trim();
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) throw phoneTokenInvalid();
    return phone;
  }

  const { projectId } = env.firebase;
  if (!projectId) throw phoneVerificationUnavailable();

  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded?.header?.kid) throw phoneTokenInvalid();

  let certs;
  try {
    certs = await fetchCerts();
  } catch (error) {
    logger.error(`Firebase certs unavailable: ${error.message}`);
    throw phoneVerificationUnavailable();
  }

  const cert = certs[decoded.header.kid];
  if (!cert) throw phoneTokenInvalid();

  let payload;
  try {
    payload = jwt.verify(idToken, cert, {
      algorithms: ['RS256'],
      audience: projectId,
      issuer: `https://securetoken.google.com/${projectId}`,
    });
  } catch {
    throw phoneTokenInvalid();
  }

  const authAge = Math.floor(Date.now() / 1000) - Number(payload.auth_time || 0);
  if (!payload.phone_number || authAge > MAX_AUTH_AGE_SECONDS) throw phoneTokenInvalid();

  return payload.phone_number;
};
