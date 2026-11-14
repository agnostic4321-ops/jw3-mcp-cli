#!/bin/sh
# check-app-parity.sh — run the app's harness-copies pin against this harness.
#
# A3-12: no edge CI exists in this repo (.github/workflows/publish.yml only
# publishes the npm CLI), so jw3_ai's read-tools-harness-copies_test.ts is
# never exercised against the harness it pins, and the app-side vitest twin
# (src/test/read-tool-parity.test.ts) skips when the sibling checkout is
# absent. This script is the fail-loud half: it runs the app's Deno pin and
# exits non-zero when the checkout or the test file is missing — a skip is
# never silent here.
#
#   JW3_AI_DIR=/path/to/jw3_ai sh scripts/check-app-parity.sh
#
# --cached-only keeps the run offline. On a cold Deno cache it fails before a
# single assertion: run once without --cached-only to warm the cache, then
# re-run.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="${JW3_AI_DIR:-$ROOT/../jw3_ai}"

if [ ! -d "$SRC/supabase/functions/agent-chat" ]; then
  echo "❌ missing jw3_ai checkout: $SRC/supabase/functions/agent-chat" >&2
  echo "   set JW3_AI_DIR to the jw3_ai checkout and retry." >&2
  exit 1
fi

TEST="$SRC/supabase/functions/agent-chat/read-tools-harness-copies_test.ts"
if [ ! -f "$TEST" ]; then
  echo "❌ missing $TEST" >&2
  echo "   the app-side harness-copies pin moved or was deleted; fix jw3_ai first." >&2
  exit 1
fi

echo "→ deno test (app harness-copies pin): $TEST"
deno test --allow-all --cached-only "$TEST"
