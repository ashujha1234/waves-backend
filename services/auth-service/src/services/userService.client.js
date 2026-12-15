import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Outbound calls to user-service. Two today: onboarding status on sign-in
 * (below) and the username lookup for the change-password rules (getUsername).
 * Both forward the caller's own token and both fail soft.
 *
 * The onboarding call:
 *
 * It exists so a sign-in response can say whether the profile wizard is
 * finished, which saves the client a round trip on the screen where it matters
 * most — right after sign-in, deciding whether to show the app or resume
 * onboarding.
 *
 * It is deliberately the *weakest* dependency in the system:
 *
 *   - **A failure never fails the sign-in.** auth-service is the one service
 *     that must keep working when everything else is down. If user-service is
 *     unreachable the response carries `profile: null` and the client falls back
 *     to calling GET /users/me/onboarding itself.
 *   - **The caller's own freshly-minted token is forwarded**, not a service
 *     credential, so this call can never read more than the user could.
 *
 * GET /users/me/onboarding creates the profile row if it does not exist yet.
 * That is the same behaviour the client would trigger by calling it directly one
 * moment later, so nothing new happens here — it just happens a beat earlier.
 */
export const getOnboardingStatus = async (accessToken) => {
  try {
    const response = await fetch(`${env.userService.url}${env.apiPrefix}/users/me/onboarding`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(env.userService.timeoutMs),
    });

    if (!response.ok) {
      logger.warn(`user-service returned ${response.status} for onboarding status`);
      return null;
    }

    const body = await response.json();
    const view = body.data;
    if (!view) return null;

    // A finished wizard needs nothing but the flag. Only an unfinished one has
    // to say what is still missing, which is exactly what the client needs to
    // resume at the right step.
    if (view.isComplete) {
      return { isComplete: true, completenessScore: view.completenessScore ?? 100 };
    }

    return {
      isComplete: false,
      currentStep: view.currentStep,
      completedSteps: view.completedSteps ?? [],
      skippedSteps: view.skippedSteps ?? [],
      completenessScore: view.completenessScore ?? 0,
      missing: view.missing ?? [],
      totalSteps: view.totalSteps ?? 5,
    };
  } catch (error) {
    logger.warn('Onboarding status lookup failed, signing in without it:', error.message);
    return null;
  }
};

/**
 * The account's username, for "Not your email or username" on Change password.
 *
 * Usernames live in user-service (the profile), not here, so this is a read of
 * GET /users/me with the caller's own bearer token — it can never see more than
 * the user could. **Fail soft by design:** the rule is a nicety layered on top
 * of the length / number-or-symbol / not-reused checks, none of which need
 * another service. Blocking a password change because user-service is down
 * would be the worse trade, so a failure returns null, the caller skips the
 * username comparison, and the skip is logged.
 *
 * Returns null too when no profile exists yet or no username was chosen.
 */
export const getUsername = async (authorization) => {
  try {
    const response = await fetch(`${env.userService.url}${env.apiPrefix}/users/me`, {
      headers: { authorization },
      signal: AbortSignal.timeout(env.userService.timeoutMs),
    });

    // 404 = no profile yet, so there is no username to compare against.
    if (response.status === 404) return null;
    if (!response.ok) {
      logger.warn(`user-service returned ${response.status} for username lookup; skipping username check`);
      return null;
    }

    const body = await response.json();
    return body?.data?.username ?? null;
  } catch (error) {
    logger.warn('Username lookup failed; skipping the username password check:', error.message);
    return null;
  }
};
