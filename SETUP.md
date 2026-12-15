# Running the Chum backend

Everything below assumes you unzipped this and have **Node 20+** and **MongoDB**
installed. Fifteen minutes, most of it the first-run package install.

---

## 1. Install

Nothing to run by hand. `npm run dev` (step 4) runs `npm install` in every
service that has no `node_modules` yet, or whose `package-lock.json` changed —
first start takes a few minutes, later starts are instant.

The seed scripts in step 3 need the packages too: run `npm run dev` once, stop it
with Ctrl+C when every service says "listening", then seed.

## 2. Configure

Every service ships a `.env.example` with **every variable it reads and a comment
explaining what breaks if it is wrong**. Copy each to `.env`:

```bash
# from each service directory
cp .env.example .env
```

Then fill in three things per service:

| Variable | What to put |
|---|---|
| `MONGO_URI` | Your **own** MongoDB. Each service wants its own database — `mongodb://127.0.0.1:27017/waves_hotspot`, `…/waves_user`, and so on. |
| `JWT_ACCESS_SECRET` | Any long random string — but **byte-identical in all six services**, or every request answers 401. |
| `INTERNAL_API_KEY` | Same idea: one random string, identical across services. |

auth-service needs two more of its own, `JWT_REFRESH_SECRET` and
`JWT_RESET_SECRET`. They are separate on purpose, so a leaked reset link can never
be replayed as a login. user-service needs `FILE_SIGNING_SECRET`.

Leave `NODE_ENV=development`. Two conveniences below only exist in development,
and both are hard-disabled outside it.

> **There is no `.env` in this zip, deliberately.** The sender's `.env` points at
> a shared database — if it travelled, your local run would write into it, and
> your test accounts would land in everybody's data. Point these at your own
> MongoDB and nothing you do can reach anyone else's.

## 3. Seed the catalogs

Categories, activities, requirements, countries, skills, document types. The
Create Hotspot dropdowns are empty until this runs.

```bash
cd services/user-service     && npm run seed
cd ../hotspot-service        && npm run seed
```

## 4. Start everything

From the repo root:

```bash
npm run dev
```

One terminal, six services, colour-coded output; installs packages first where needed. Or start them individually with
`npm start` in each directory.

| Service | Port | |
|---|---|---|
| api-gateway | 3000 | **the only one you call** |
| auth-service | 4001 | |
| user-service | 4002 | |
| hotspot-service | 4003 | |
| feed-service | 4004 | |
| notification-service | 4005 | |

Everything goes through `http://localhost:3000/api/v1/…`. The other five are
behind it.

## 5. Build a world worth testing

```bash
npm run seed:demo
```

This is the step that saves the most time. Most screens only mean anything in a
state that takes several calls and two people to reach — screen 75 needs somebody
approved and mid-payment with a live countdown; the cancelled card needs a hotspot
called off *after* money moved. Building each by hand, every time, is most of the
work in testing this API.

It creates, through the real API:

| | |
|---|---|
| **Three accounts** | full profiles — name, username, bio, city, job, skills, interests, and a photo. Password `DemoPass123!` |
| **Posts, stories, cards** | four posts with images, three stories, a visiting card each → screens 42, 43, 48, 49, 52, 72 |
| **Connections** | one linked pair, and one request left waiting → screen 64 |
| A free hotspot | with someone already going |
| A paid hotspot | one seat **held, counting down** → screen 75 |
| A declined request | → screen 75b |
| A cancelled hotspot | paid, then called off, refunds issued |
| Two pending join requests | → screen 66 |
| A hotspot the host **joined** | so Joined Hotspots is not empty → screens 78, 79 |

It prints every id and writes them to `tools/fixtures.json`. **That file is your
cheat-sheet** — it is where the `{id}` values in Swagger come from.

### Two deliberate asymmetries

**Kavya is private, the other two are public.** Connecting with a public profile
links immediately; only a private one produces a *request*, so without one the
requests half of screen 64 would have nothing to show. Her posts are
connections-only for the same reason — that visibility path would otherwise never
be exercised. Sign in as her to see a pending connection request.

**Stories expire after 24 hours.** If the story screens look empty, the seed is
simply old. Re-run it.

Safe to re-run — it removes its own previous set first. If it stops with a **429**,
nothing is broken: signing in repeatedly trips the rate limiter, which is what it
is for. Wait a minute.

> Running `seed:demo` and `smoke` back to back can also trip the gateway's
> per-minute ceiling. Wait a moment between them, or raise `RATE_LIMIT_MAX` in
> `services/api-gateway/.env` while you work.

---

## Testing in Swagger

Each service serves its own page, and the gateway aggregates all of them:

| | |
|---|---|
| `http://localhost:3000/docs` | **start here** — every service in one dropdown |
| `http://localhost:4003/docs` | hotspot-service alone |
| `http://localhost:4003/admin-docs` | catalog CMS and moderation |

### Getting a token

The whole point of the two conveniences:

```
POST /auth/dev/token
{ "userId": "<any id from fixtures.json>" }
```

Copy `accessToken` into **Authorize** at the top of the page. It survives a
refresh, so you paste it once.

That route **answers 404 unless `NODE_ENV=development`** — it is a complete
authentication bypass and does not exist anywhere else.

If you would rather sign in normally, the demo accounts all use password
`DemoPass123!`, and `OTP_DEBUG_EXPOSE=true` puts the OTP straight in the register
response so you never need a mailbox.

### Being two people at once

Most interesting flows span two actors — a host approves, a guest pays, the host
checks them in. Swagger holds one Authorization at a time, so:

**Open a second browser profile, or an incognito window.** Two independent Swagger
sessions, two tokens. Host in one, guest in the other.

### What to call, in what order

`docs/screen-api-map.html` — open it in a browser. Every screen in the design,
with the calls it makes and the order they go in. That is the document to read
before wiring a screen; Swagger tells you the shape of one endpoint, this tells
you the journey.

Also worth having open:

| | |
|---|---|
| `docs/scan-check-in.html` | QR check-in, and all nine outcomes a scan can have |
| `docs/approve-hold-pay.html` | why approval holds a seat, the 6-hour clock, the fees |
| `docs/known-issues.md` | what is knowingly broken or missing — **read this first** |

---

## Two things that will confuse you otherwise

**Payments cannot complete on a fresh setup.** No Razorpay keys are
included. `POST /payment/intent` answers **503** and names what is missing. That
is deliberate — a gateway that cannot verify its webhook must not take money. To
move a seat from *held* to *going* without a provider, have the host record it by
hand:

```
PATCH /hotspots/{id}/attendees/{userId}/payment
{ "status": "paid", "reference": "cash" }
```

That is a real feature, not a workaround — hosts take cash at the venue.

**A price of ₹200 charges ₹204.** A 2% processing fee is added on top and shown
before the attendee agrees. Every host-facing figure — takings, payouts,
insights — stays on ₹200. Only attendee-facing totals include the fee. On a
cancellation the price comes back and the fee does not.

---

## Something not working?

| Symptom | Usually |
|---|---|
| 401 on everything | `JWT_ACCESS_SECRET` differs between services |
| 404 on a route that exists | `API_PREFIX` differs, or you called a service port instead of 3000 |
| Empty Category dropdown | `npm run seed` not run in user-service |
| Images do not load | `PUBLIC_BASE_URL` — fine on localhost, wrong from a phone |
| `POST /auth/dev/token` 404s | `NODE_ENV` is not `development` |
