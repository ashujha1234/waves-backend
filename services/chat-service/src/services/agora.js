import agoraToken from 'agora-token';

import { env, isProduction } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

const { RtcRole, RtcTokenBuilder } = agoraToken;

/**
 * Agora RTC tokens (22 Oct decision #22).
 *
 * The app joins channel `call.channel` with the uid it was given here and this
 * token. Built with Agora's own `agora-token` package (AccessToken2, "007…").
 *
 * Three setups, from AGORA_APP_ID / AGORA_APP_CERTIFICATE:
 * - both set: a real token, valid for CALL_TOKEN_TTL_SECONDS;
 * - App ID only: `token: null` — an Agora project in testing mode
 *   (App ID authentication) joins without one. Never for production;
 * - neither: development still signals calls (ring, accept, end, history) with
 *   `appId: null`, so everything but the audio can be tested; production
 *   refuses to start a call (503 CALLS_NOT_CONFIGURED).
 */
export const agoraConfigured = () => Boolean(env.calls.agoraAppId);

export const assertCallsConfigured = () => {
  if (isProduction && (!env.calls.agoraAppId || !env.calls.agoraAppCertificate)) {
    throw new ApiError(503, 'Calls are not set up on this server', undefined, 'CALLS_NOT_CONFIGURED');
  }
};

/** What one participant needs to join: `{ appId, channel, uid, token, expiresAt }`. */
export const joinInfo = (channel, uid) => {
  const { agoraAppId: appId, agoraAppCertificate: certificate, tokenTtlSeconds: ttl } = env.calls;
  const token =
    appId && certificate
      ? RtcTokenBuilder.buildTokenWithUid(appId, certificate, channel, uid, RtcRole.PUBLISHER, ttl, ttl)
      : null;
  return {
    appId: appId || null,
    channel,
    uid,
    token,
    expiresAt: token ? new Date(Date.now() + ttl * 1000).toISOString() : null,
  };
};
