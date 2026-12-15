import { env } from '../config/env.js';

/**
 * The two files that let a tapped share link open the app (slice 10).
 *
 * Android (App Links) and iOS (Universal Links) each fetch a file from the
 * link's host and only hand the paths below to the app when it names the app's
 * signing key / team. Without them a link always opens the web page — which
 * still works, it just has an extra "Open in Chum" tap.
 *
 * Both are always valid JSON, even with nothing configured: an empty list makes
 * the OS fall back to the browser, where a malformed file can make Android give
 * up on verifying the host for a while.
 *
 * Deep linking (9 Dec 2026): /invite/* added (the "Invite Friends" link), and
 * /f/* left out — the app has no screen that opens a server file, so a shared
 * file stays on its web page with the Download button. The Android manifest's
 * intent filter lists the same paths; keep the two in step.
 */

export const APP_PATHS = ['/p/*', '/h/*', '/u/*', '/g/*', '/c/*', '/invite/*'];

/** GET /.well-known/assetlinks.json */
export const assetLinks = (req, res) => {
  const { androidPackage, androidFingerprints } = env.appLinks;
  res.set('Cache-Control', 'public, max-age=3600');
  res.status(200).json(
    androidFingerprints.length
      ? [
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: androidPackage,
              sha256_cert_fingerprints: androidFingerprints,
            },
          },
        ]
      : []
  );
};

/**
 * GET /.well-known/apple-app-site-association — no extension, served as JSON.
 * Carries both formats: `appIDs` + `components` (iOS 13+) and the older
 * `appID` + `paths`, which iOS 12 and below read.
 */
export const appleAppSiteAssociation = (req, res) => {
  const { appleTeamId, iosBundleId } = env.appLinks;
  const appId = `${appleTeamId}.${iosBundleId}`;
  res.set('Cache-Control', 'public, max-age=3600');
  res
    .status(200)
    .type('application/json')
    .send(
      JSON.stringify({
        applinks: {
          apps: [],
          details: appleTeamId
            ? [
                {
                  appIDs: [appId],
                  components: APP_PATHS.map((path) => ({ '/': path })),
                  appID: appId,
                  paths: APP_PATHS,
                },
              ]
            : [],
        },
      })
    );
};
