#!/usr/bin/env bash
# Runs every chat e2e script against the running stack, then cleans up.
#
#   cd services/chat-service
#   bash tests/e2e/run-all.sh            # slices 0–9 + Dart check
#   bash tests/e2e/run-all.sh --no-dart  # skip the Dart check (no Flutter SDK)
#   bash tests/e2e/run-all.sh --real-login  # act with tokens auth-service issues
#                                          # (POST /auth/dev/token, development only)
#
# Needs: `node dev.mjs` running (all services), ffmpeg on PATH (slice 6b makes
# its test files with it), and for the Dart check a
# Flutter SDK on PATH (or FLUTTER_BIN pointing at its bin folder).
#
# Read the output: each line prints what came back. Lines are written so the
# expected value is obvious from the label ("expect 0", a 4xx code, etc.).
set -u
CS="$(cd "$(dirname "$0")/../.." && pwd)"
E2E="$CS/tests/e2e"
START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
NO_DART=0; REAL=0
for arg in "$@"; do
  [ "$arg" = "--no-dart" ] && NO_DART=1
  [ "$arg" = "--real-login" ] && REAL=1
done
if [ $REAL = 1 ]; then
  echo "===== REAL LOGIN (auth-service tokens through the gateway)"
  (cd "$CS" && node tests/e2e/login.mjs) || exit 1
  export E2E_REAL_LOGIN=1
  trap 'rm -f "$E2E/.tokens.json"' EXIT
fi

# chat-service restarts for ~2 s after any script that imports its files (node
# --watch on Windows). Wait for it before every step, or the first calls 502.
wait_chat() {
  sleep 3
  for _ in $(seq 1 20); do
    up=$(curl -s -m 2 localhost:4006/api/v1/health | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).uptime>2?1:0)}catch{console.log(0)}})")
    [ "$up" = "1" ] && return
    sleep 1
  done
  echo "  !! chat-service did not come back — is node dev.mjs running?"
}

A=6a8d451e37f8e007838d33b7
seed() {
  (cd "$CS" && npm run seed:demo --silent -- --user $A --with 6a8be6bdf1ccd3e78eadcb61,6a930c68680d90c53ba272c7,6a9321b7247043e9ca795432 >/dev/null 2>&1)
  wait_chat
}
run() { echo; echo "===== $1"; shift; node "$@" 2>&1; wait_chat; }

wait_chat
seed
run "SLICE 0"                 "$E2E/slice0.mjs" "$CS" $A
run "SLICE 1 direct"          "$E2E/slice1.mjs" "$CS" direct
run "SLICE 1 restricted"      "$E2E/restricted.mjs" "$CS"
run "SLICE 1 inbox"           "$E2E/slice1.mjs" "$CS" inbox
run "SLICE 1 presence"        "$E2E/slice1.mjs" "$CS" presence
seed; run "SLICE 2"           "$E2E/slice2.mjs" "$CS"
seed; run "SLICE 2 receipts off" "$E2E/receipts-off.mjs" "$CS"
seed; run "SLICE 3"           "$E2E/slice3.mjs" "$CS"
seed; run "SLICE 3 mute/push" "$E2E/mute3.mjs" "$CS"
seed; run "SLICE 4"           "$E2E/slice4.mjs" "$CS"
seed; run "per-topic seen"    "$E2E/topicread.mjs" "$CS"
seed; run "group messaging"   "$E2E/group3.mjs" "$CS"
# slice5 opens A <-> AMAN as a fresh request; slice2 already sent one in that
# chat, and the seed does not touch non-seed chats — clear the run so far first.
(cd "$CS" && node tests/e2e/cleanup.mjs "$START" >/dev/null)
seed; run "SLICE 5"           "$E2E/slice5.mjs" "$CS"
run "SLICE 5 block"           "$E2E/block5.mjs" "$CS"
# slice6a opens A <-> AMAN as a fresh request too: clear again first.
(cd "$CS" && node tests/e2e/cleanup.mjs "$START" >/dev/null)
seed; run "SLICE 6a"          "$E2E/slice6a.mjs" "$CS"
seed; run "SLICE 6b"          "$E2E/slice6b.mjs" "$CS"
# slice7 opens A <-> AMAN and A <-> BHAKTI fresh (and waits for the worker): clear first.
(cd "$CS" && node tests/e2e/cleanup.mjs "$START" >/dev/null)
seed; run "SLICE 7"           "$E2E/slice7.mjs" "$CS"
# Slice 8: invites / links (own groups) and a hotspot group (one test hotspot).
(cd "$CS" && node tests/e2e/cleanup.mjs "$START" >/dev/null)
seed; run "SLICE 8a"          "$E2E/slice8a.mjs" "$CS"
run "SLICE 8b"                "$E2E/slice8b.mjs" "$CS"
# Slice 9: calls (waits for a real 30 s ring timeout and a 1-minute reminder).
seed; run "SLICE 9"           "$E2E/slice9.mjs" "$CS"
# Real-time: bursts, races, offline / online, a chat-service restart. Opens A <-> AMAN fresh.
(cd "$CS" && node tests/e2e/cleanup.mjs "$START" >/dev/null)
seed; run "REAL-TIME"         "$E2E/realtime.mjs" "$CS"

if [ $NO_DART = 0 ]; then
  seed
  echo; echo "===== DART (frontend models + socket, as in the steps docs)"
  if [ $REAL = 1 ]; then
    TOKENS=$(node -e "const t=require(process.argv[1]);console.log(t['$A']);console.log(t['6a8be6bdf1ccd3e78eadcb61'])" "$E2E/.tokens.json")
  else
  TOKENS=$(cd "$CS" && node -e "import('jsonwebtoken').then(async ({default:jwt})=>{await import('dotenv/config');const s=process.env.JWT_ACCESS_SECRET,i=process.env.JWT_ISSUER||'waves-auth-service';for(const id of ['$A','6a8be6bdf1ccd3e78eadcb61'])console.log(jwt.sign({sub:id,role:'user'},s,{issuer:i,expiresIn:'10m'}))})")
  fi
  wait_chat
  DART="${FLUTTER_BIN:+$FLUTTER_BIN/}dart"
  (cd "$E2E/dart" && "$DART" pub get >/dev/null && "$DART" run bin/main.dart $(echo "$TOKENS" | sed -n 1p) $(echo "$TOKENS" | sed -n 2p) $A 6a8be6bdf1ccd3e78eadcb61)
fi

echo; echo "===== cleanup (only test accounts, only since $START)"
(cd "$CS" && node tests/e2e/cleanup-hotspots.mjs "$START")
(cd "$CS" && node tests/e2e/cleanup.mjs "$START")
seed
echo "done; demo inbox re-seeded for $A"
