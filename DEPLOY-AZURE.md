# Deploying to Azure App Service

All seven services run in **one** App Service (Linux, Node 26), under PM2, in one
container. Only the gateway is reachable from outside; the services reach each
other on `127.0.0.1`, exactly as they do locally.

```
internet ──443──> App Service ──PORT (8080)──> api-gateway
                                                 ├─ 127.0.0.1:4001 auth-service
                                                 ├─ 127.0.0.1:4002 user-service
                                                 ├─ 127.0.0.1:4003 hotspot-service
                                                 ├─ 127.0.0.1:4004 feed-service
                                                 ├─ 127.0.0.1:4005 notification-service
                                                 └─ 127.0.0.1:4006 chat-service (+ /chat-socket)
```

## How the pieces fit

| File | What it does |
| --- | --- |
| `package.json` | `npm install` at the root also installs every service (`postinstall` runs `tools/installServices.mjs`). `npm start` runs `pm2-runtime start ecosystem.config.cjs`. |
| `ecosystem.config.cjs` | Pins each service's port, gives the gateway Azure's `PORT`, maps prefixed App Settings to each service (below), and gives chat-service feed-service's ffmpeg binaries. |
| `.github/workflows/main_waves-backend-8dae7280.yml` | On every push to `main`, installs on Linux, zips, deploys. |

## 1. Create the App Service

Azure Portal → **Create a resource → Web App**:

- Publish: **Code** · Runtime stack: **Node 26** · OS: **Linux**
- Plan: **B1 at least** (1.75 GB RAM). The seven services use about 700 MB together.
  Free F1 does not work: 1 GB RAM, 60 CPU-minutes a day, no Always On.

Then, in the app:

**Settings → Configuration → General settings**

- Startup command: `npm start`
- Web sockets: **On** (chat-socket)
- Always on: **On** (sweepers, scheduler, payment-hold timers stop when the app idles)
- HTTPS only: **On**

**Scale out**: keep **1 instance**. A second instance would run every sweeper and
scheduler twice (duplicate messages and reminders, double refund attempts) and split
socket.io connections between machines. Scale *up* (bigger plan) instead.

## 2. App Settings (environment variables)

There are no `.env` files on Azure. Every App Setting reaches **every** service, so:

- **Shared values**: plain name. Every service gets them.
- **Per-service values**: prefix + double underscore. `ecosystem.config.cjs` strips the
  prefix for that service only. Prefixes: `GATEWAY`, `AUTH`, `USER`, `HOTSPOT`, `FEED`,
  `NOTIFY`, `CHAT`.
- **Never set `PORT`**: Azure sets it for the gateway; the others are pinned.
- **The `*_SERVICE_URL` defaults are fine**, except `HOTSPOT__NOTIFICATION_SERVICE_URL` (see below).

What each variable means is in each service's `.env.example`.

### Shared

| Setting | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `false` (GitHub Actions already built it) |
| `JWT_ACCESS_SECRET` | long random string; same for all, which this guarantees |
| `JWT_ISSUER` | `waves-auth-service` |
| `INTERNAL_API_KEY` | long random string |
| `CORS_ORIGIN` | app / admin-dashboard origins |
| `PUBLIC_BASE_URL` | `https://<your-domain>` (upload links, QR payloads, entry passes) |
| `STORAGE_DRIVER` | `azure` |
| `AZURE_STORAGE_CONNECTION_STRING` | Storage account → Access keys |
| `AZURE_PUBLIC_CONTAINER`, `AZURE_PRIVATE_CONTAINER`, `AZURE_PUBLIC_URL` | **do not set** — container names differ per service (`user-public`, `feed-media`, `chat-media`, `hotspot-media`…) and the code defaults are right |
| `RAZORPAY_WEBHOOK_SECRET` | used by gateway and hotspot-service |

Use `STORAGE_DRIVER=azure`. The container's local disk is wiped on every restart and
deploy, so uploads stored locally would disappear. Move existing uploads with
`npm run storage:migrate`.

### Per service

| Setting | Notes |
| --- | --- |
| `AUTH__MONGO_URI` · `USER__MONGO_URI` · `HOTSPOT__MONGO_URI` · `FEED__MONGO_URI` · `NOTIFY__MONGO_URI` · `CHAT__MONGO_URI` | one database each, e.g. `…/waves_auth` |
| `GATEWAY__PUBLIC_URL` | `https://<your-domain>` (Swagger server dropdown) |
| `FEED__SHARE_BASE_URL` | `https://<your-domain>/p` |
| `AUTH__JWT_REFRESH_SECRET`, `AUTH__JWT_RESET_SECRET`, `AUTH__JWT_TWO_STEP_SECRET`, `AUTH__TWO_STEP_ENCRYPTION_KEY`, `AUTH__ADMIN_SETUP_KEY` | different random values each |
| `AUTH__SMTP_*`, `AUTH__MAIL_*`, `AUTH__FIREBASE_PROJECT_ID`, `AUTH__GOOGLE_CLIENT_ID` | mail, phone and Google sign-in |
| `USER__FILE_SIGNING_SECRET` | random string |
| `HOTSPOT__RAZORPAY_KEY_ID`, `HOTSPOT__RAZORPAY_KEY_SECRET` | live keys in production |
| `NOTIFY__FCM_SERVICE_ACCOUNT_JSON` | the Firebase service-account JSON, pasted as one line |
| `NOTIFY__APNS_*` | iOS push, optional |
| `CHAT__AGORA_APP_ID`, `CHAT__AGORA_APP_CERTIFICATE` | calls |

The `*_SERVICE_URL` settings default to `127.0.0.1`, with one exception: **hotspot-service refuses to start in production unless `HOTSPOT__NOTIFICATION_SERVICE_URL=http://127.0.0.1:4005` is set explicitly.**

Production must **not** have `AUTH__PHONE_DEV_BYPASS` or `AUTH__OTP_DEBUG_EXPOSE` turned on.

Secrets are better as Key Vault references, e.g.
`@Microsoft.KeyVault(SecretUri=https://<vault>.vault.azure.net/secrets/jwt-access/)`.

## 3. MongoDB Atlas

Atlas → Network Access → add every IP in App Service → **Properties → Outbound IP
addresses** (and "Additional outbound IP addresses").

## 4. GitHub Actions

In the GitHub repo → **Settings → Secrets and variables → Actions**:

- Variable `AZURE_WEBAPP_NAME`: the App Service name
- Secret `AZURE_WEBAPP_PUBLISH_PROFILE`: App Service → Overview → **Download publish
  profile**, paste the whole file. If the download is greyed out, turn on
  Configuration → General settings → **SCM Basic Auth Publishing Credentials**.

Push to `main` (or Actions → *Deploy backend to Azure* → Run workflow).

## 5. First deploy only: seed the catalogs

App Service → **SSH** (Development Tools), then:

```bash
cd /home/site/wwwroot/services/user-service    && MONGO_URI="$USER__MONGO_URI" npm run seed
cd /home/site/wwwroot/services/hotspot-service && MONGO_URI="$HOTSPOT__MONGO_URI" npm run seed
```

user-service first: hotspot requirements map to its interest slugs.

## 6. Check

- `https://<app>.azurewebsites.net/api/v1/health` lists every service as up.
- `https://<app>.azurewebsites.net/docs` loads.
- Logs: App Service → **Log stream**. Every line is prefixed with the PM2 process name.

## 7. Custom domain and Razorpay

- App Service → Custom domains → add `api.<your-domain>` and a free managed certificate.
  Then update `PUBLIC_BASE_URL`, `GATEWAY__PUBLIC_URL` and `FEED__SHARE_BASE_URL`.
- Razorpay webhook URL: `https://api.<your-domain>/api/v1/webhooks/payments/razorpay`.
  It goes through the gateway, which streams the raw body untouched, so the signature
  check still works.

## Known limits

- Each deploy or restart takes all services down together for a few seconds.
- One instance only (see Scale out above). When traffic outgrows the biggest plan,
  move to one container per service (Azure Container Apps) and pull the sweepers out
  into a single worker.
