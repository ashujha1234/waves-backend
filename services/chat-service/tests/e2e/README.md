# Chat e2e checks

End-to-end scripts for chat slices 0–8, run against the real stack (gateway,
user-service, notification-service, chat-service) on the shared dev database.
They were written while building each slice and are what "slice N passes"
means in `docs/chat-module/`.

## Run everything

```bash
node dev.mjs                       # in the repo root, leave it running
cd services/chat-service
npm run test:e2e                   # or: bash tests/e2e/run-all.sh [--no-dart] [--real-login]
```

Takes about 11 minutes. At the end it deletes what it created (only rows that
involve the test accounts, only since the run started) and re-seeds the demo
inbox for account A.

Nothing prints PASS/FAIL except the Dart check: each line shows the label, the
HTTP status and the part of the answer that matters. Labels say what to expect
(`expect 0`, a 4xx code, `true`).

## What each script covers

| Script | Slice | Covers |
| --- | --- | --- |
| `slice0.mjs` | 0 | socket handshake (good / bad / no token), user-service client, push to notification-service |
| `slice1.mjs direct` | 1 | opening a 1:1: connection, non-connection, again, self, unknown user, validation |
| `restricted.mjs` | 1 | "Who can message me = nobody" → MESSAGES_RESTRICTED |
| `slice1.mjs inbox` | 1 | tabs, counts, category chip, search, cursor pages, limit clamp, errors, one row |
| `slice1.mjs presence` | 1 | presence.update to connections only |
| `slice2.mjs` | 2 | thread pages, send, retry by clientMessageId, events, typing, read / seen, validation, request rules |
| `receipts-off.mjs` | 2 | read receipts off → no receipt.read, stays delivered (flips AJ's setting and restores it) |
| `slice3.mjs` | 3 | topics: create, rename, close / reopen, system lines, group admin rules, 20-topic limit |
| `mute3.mjs` | 3 | topic mute stops the push (notification-service groups pushes, so slice3's own push line reads 0) |
| `slice4.mjs` | 4 | groups: create, settings, photo, members, admins, ticks, seen-by, mute, report, remove, leave, delete |
| `topicread.mjs` | 2–4 | "seen" is per topic, 1:1 and group |
| `group3.mjs` | 4 | plain group messaging |
| `slice5.mjs` | 5 | requests (accept, decline, withdraw, silent after decline), report, archive, pin, delete for me |
| `block5.mjs` | 5 | block / unblock through user-service, live effect in chat (uses A and AMAN, who are not connected) |
| `slice6a.mjs` | 6a | reply, reactions (+ who reacted), star, pins (limit, replace, reorder), forward (+ picker), delete for me, search, around + `?after=`, request rules |
| `slice6b.mjs` | 6b | uploads (types, limits, thumbnail, duration), photo / video / voice / doc messages, location, polls (vote, change, retract, multi), story reply and like (posts and deletes one story as AJ), shared media, links, search over captions / file names / polls / places |
| `slice7.mjs` | 7 | scheduled messages through the real worker (once, daily repeat moving to the same local time, stop repeating, edit, cancel), time / timezone rules, limits 10 / 5, worker cancelling on a closed topic, broadcast (connections only, skipped codes, retry, 500 / 100 limits, 10 an hour) |
| `slice8a.mjs` | 8a | invite links (Open joins 201, Private requests 202, revoke, replace), join requests (two admins at once), invites by name (accept, decline, cancel, resend), Invite Friends link (user-service) |
| `slice8b.mjs` | 8b | hotspot group through hotspot-service: host entry, "Meet here" pin follows a place change, approve → member, leave → removed, Host role, announcement as a host message, read-only 24 h after the end and on cancel. Makes one "E2E chat …" hotspot; `cleanup-hotspots.mjs` removes it |
| `slice9.mjs` | 9 | calls: 1:1 ring → accept → video → end → rating; decline, cancel, busy, request chat refused; add people (1:1 becomes a group call), leave and rejoin; group call rings everyone, decline then join; a block ends a 1:1 call; a silent phone is taken out by the sweep; "Remind me" (real 1-minute reminder); a real 30 s ring timeout; history, search, missed filter, remove, clear; device registration and internal push in notification-service. Runs without Agora keys |
| `realtime.mjs` | 0–7 | as if live: 50 sends at once from two people (one on two phones), racing retries, read while sending, paging while messages arrive, a phone offline and back, a 4-person group burst, racing reactions / pins / votes, a double-sent request, racing schedule creates, chat-service restarting under connected phones with a schedule due. Lines print ok / BUG? |
| `dart/` | 0–2 | the Dart models and socket setup from the frontend steps docs, against the live API |

## Things to know

- **Accounts:** `accounts.mjs` lists them and what the scripts assume. Tokens
  are signed locally with `JWT_ACCESS_SECRET`; no passwords.
- **Real login:** `--real-login` makes `login.mjs` ask auth-service (through the
  gateway) for each account's token with `POST /auth/dev/token` (development only)
  and every script, Dart included, acts with those (`token.mjs`). The tokens sit
  in `tests/e2e/.tokens.json` during the run and are deleted after. No refresh
  token comes with them, so the refresh flow is not exercised.
- **Shared database:** the scripts write real rows (and real bell
  notifications) for those accounts while they run. `cleanup.mjs` removes them;
  if a run is interrupted, run it yourself with the start time it printed.
- **Restarts:** chat-service restarts for ~2 s after any script that imports its
  files (`node --watch` on Windows). The runner waits, and each script waits
  after its own import (`ready.mjs`); run scripts by hand with a few seconds
  between them.
- **Block test:** never block two *connected* test accounts — user-service drops
  the connection on block and does not restore it on unblock.
- **ffmpeg:** slice6b makes its test files with `ffmpeg` on PATH; chat-service uses it (or FFMPEG_PATH / FFPROBE_PATH) for video thumbnails and durations.
- **Dart check:** needs a Flutter SDK (`dart` on PATH, or `FLUTTER_BIN`).
