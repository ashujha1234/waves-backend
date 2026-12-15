import { OAuth2Client } from 'google-auth-library';

import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { googleNotConfigured, googleTokenInvalid } from '../utils/errors.js';

let client;

const getClient = () => {
  if (!client) client = new OAuth2Client(env.google.clientId);
  return client;
};

/**
 * Verifies a Google ID token end to end: signature against Google's public keys,
 * expiry, issuer, and that the token was minted for *our* client id.
 *
 * The audience check is the important one. Without it any valid Google token
 * from any app would be accepted, letting anyone sign in as anyone.
 */
export const verifyGoogleIdToken = async (idToken) => {
  if (!env.google.clientId) {
    throw googleNotConfigured();
  }

  let ticket;
  try {
    ticket = await getClient().verifyIdToken({ idToken, audience: env.google.clientId });
  } catch {
    throw googleTokenInvalid();
  }

  const payload = ticket.getPayload();

  if (!payload?.email) {
    throw googleTokenInvalid();
  }

  if (!payload.email_verified) {
    // Google says the address is unverified, so it proves nothing about
    // ownership — treated the same as a bad token rather than explained, since
    // there is nothing the user can do about it here.
    throw googleTokenInvalid();
  }

  return {
    googleId: payload.sub,
    email: payload.email.toLowerCase(),
    name: payload.name,
  };
};
