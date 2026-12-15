# Waves / Chum

A microservice backend for Chum: profiles, hotspots, a social feed and notifications, behind one
API gateway.

**Deploying:** see [DEPLOY-AZURE.md](DEPLOY-AZURE.md) — all seven services in one Azure App Service, deployed by GitHub Actions on every push to `main`.

## Services

| Service | Port | Owns |
| --- | --- | --- |
| `api-gateway` | 3000 | Routing, the combined docs pages. The only port a client should know. |
| `auth-service` | 4001 | Accounts, tokens. Signs the access tokens every other service verifies. |
| `user-service` | 4002 | Profiles, the onboarding wizard, the interest catalog, KYC, digital ID cards. |
| `hotspot-service` | 4003 | Hotspots, joins, saves, the requirement and tag catalogs. |
| `feed-service` | 4004 | Posts, stories, comments, likes, reports. |
| `notification-service` | 4005 | The bell. Written to by the others, fire-and-forget. |
| `chat-service` | 4006 | Conversations, messages, groups, calls, and the real-time socket at `/chat-socket`. |

Each service is an independent npm package with its own database and its own `.env`. There is no
workspace runner — that is deliberate, and `dev.mjs` exists so the lack of one is not felt.

## Running

```bash
node dev.mjs                    # every service, one terminal, prefixed output
node dev.mjs gateway user       # only the named ones
```

No separate install step: `node dev.mjs` runs `npm install` in any service missing `node_modules` (or whose lockfile changed) before starting it.

Every service reads `.env` beside its `package.json`; copy `.env.example` and fill it in.
`JWT_ACCESS_SECRET` must be **identical** across auth, user, hotspot, feed and chat — they verify tokens
locally rather than calling auth-service per request, so a mismatch fails every authenticated
request with no useful error.

## Public tunnel (VS Code dev tunnel)

To reach this machine from a phone or hand a colleague a URL, forward the gateway port from
VS Code: **Ports** panel → **Forward a Port** → `3000`, then right-click it → **Port
Visibility** → **Public**. Private (the default) answers every request with a GitHub login
redirect, which an app or a colleague cannot get past. The URL lives only while VS Code is
open on this machine.

Set the forwarded URL by hand in `PUBLIC_BASE_URL` in user, hotspot and feed `.env`, feed's
`SHARE_BASE_URL` (with `/p` on the end), and the gateway's `PUBLIC_URL`, then restart those
services. Those keys are what upload links, QR payloads, entry passes and share links are
built from — left at `localhost:3000` they come back as broken images on a real device rather
than as an obvious misconfiguration.

A public dev tunnel answers browser requests with an interstitial warning page first. API
clients should send `X-Tunnel-Skip-AntiPhishing-Page: true` on every request to skip it.

## Seeding

```bash
cd services/user-service    && npm run seed          # interest categories, industries, countries, document types
cd services/hotspot-service && npm run seed -- --prune
```

Order matters. hotspot-service maps its requirements to activities by **slug** (`football`,
`cricket`), and those slugs are Interest rows owned by user-service. Seed user-service first or the
mappings point at nothing.

`--prune` deactivates requirements not in the current seed. It is opt-in because the catalog also
holds whatever an admin created by hand, and quietly switching those off on a routine reseed is not
the seed's call to make. Skip it and the seed prints what it would have deactivated.

## Tests

```bash
cd services/hotspot-service && npm test
```

Node's built-in runner — no test framework, no extra dependency. hotspot-service is the only
service with tests so far; `tests/joinRequest.expiry.test.mjs` pins down what happens to a join
request when its payment hold runs out, because that rule spans three collections and is the kind
of thing a refactor silently reverses.

Each run creates its **own scratch database** on the cluster `MONGO_URI` points at, named
`waves_test_<timestamp>`, and drops it afterwards — the service's real database is never touched.
Set `MONGO_TEST_URI` to send tests somewhere else entirely. With neither variable set the suite
skips rather than fails, so it is safe to run before the environment is filled in.

## Docs

Two Swagger pages, deliberately separate. Both have a service dropdown.

| | |
| --- | --- |
| `http://localhost:3000/docs` | The API the app calls. |
| `http://localhost:3000/admin-docs` | Catalog CMS, KYC queue, moderation queues. Needs an admin token. |

The split is by route file: `admin.routes.js` builds the admin spec, every other route file builds
the public one. A new route file lands on the right page by where it lives, so neither page needs a
list anyone has to remember to update.

Direct service ports also serve their own pair — `http://localhost:4003/docs` and
`/admin-docs` — which is what to use when the gateway is not running.

Beyond Swagger, `docs/` holds the hand-written references:

- **`docs/known-issues.md`** — audited problem list: the payment blocker, open design decisions,
  screen gaps, and what the flow test does and does not cover.
- **`docs/screen-api-map.html`** — every screen in the Figma export with the exact calls it makes,
  on mount and on each action. This is the app team's hand-off; keep it current when an API changes.
- **`docs/data-flow-review.html`** — which service owns what, and every cross-service read and write.
- **`docs/life-of-a-hotspot.html`** — one football match end to end, every call in the order it
  happens: create, discover, request, approve, hold, pay, check in, settle.
- **`docs/approve-hold-pay.html`** — why approval holds a seat rather than granting it, the state
  machine, the hold clock, the entry pass, and the gateway choice behind it.

The last two supersede the browser-saved `docs/Approve, Hold, Pay.html` and
`docs/Life of a Hotspot.html`, which are page dumps of an earlier published version rather than
editable sources. Edit the lowercase files.

## Gateway routing

`services/api-gateway/src/config/services.js` is the single source of truth for which path reaches
which service. Mounts are sorted longest-first, so a specific path beats a general one regardless of
the order they appear in.

That matters for `/catalog` and `/admin`, which user-service owns as bare prefixes while
hotspot-service and feed-service claim longer paths beneath them. **Anything added under those two
prefixes has to be listed there too**, or it falls through to user-service and 404s — a confusing
failure, because the route does exist and the service is up.

## Admin accounts

`POST /api/v1/auth/admin` on auth-service. Log in with it, and use that `accessToken` for anything
under `/admin`.
