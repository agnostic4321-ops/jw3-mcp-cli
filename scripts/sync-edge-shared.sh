#!/bin/sh
# sync-edge-shared.sh — committed tide-over for harness _shared/agent-chat resolution.
#
# The functions under edge-functions/ import ../_shared/* and
# ../agent-chat/*, whose canonical home is the jw3_ai checkout
# (jw3_ai/supabase/functions/{_shared,agent-chat}). Those dirs are NOT
# vendored here: this script materializes them as gitignored copies so that
# `deno check`, `deno test`, and `supabase functions deploy` all resolve the
# same modules the app repo typechecks — including the open_orders,
# propose_diary_note, and news-brief-params surface. It replaces the previous
# throwaway-symlink step with a committed, repeatable one (copies, not
# symlinks: the Supabase bundler only sees real files under the staged tree).
#
#   scripts/sync-edge-shared.sh                 # sync + deno check (default)
#   scripts/sync-edge-shared.sh --deploy [fn…]  # sync + check + deploy
#                                               # (default fn: mcp-server)
#
# Env: JW3_AI_DIR (default: ../jw3_ai sibling checkout),
#      PROJECT_REF (default: the pinned Supabase project ref).
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="${JW3_AI_DIR:-$ROOT/../jw3_ai}"
PROJECT_REF="${PROJECT_REF:-nzhbfeahymmyqerzjgbt}"

for d in "$SRC/supabase/functions/_shared" "$SRC/supabase/functions/agent-chat" "$SRC/supabase/functions/agent-jobs"; do
  if [ ! -d "$d" ]; then
    echo "❌ missing source dir: $d" >&2
    echo "   set JW3_AI_DIR to the jw3_ai checkout and retry." >&2
    exit 1
  fi
done

echo "→ syncing _shared + agent-chat from $SRC"

# _shared is imported as a unit by every harness function: copy it whole and
# keep the byte-parity gate below.
rm -rf "$ROOT/edge-functions/_shared"
mkdir -p "$ROOT/edge-functions/_shared"
cp -R "$SRC/supabase/functions/_shared/." "$ROOT/edge-functions/_shared/"
# Test suites ride with the app repo; they are not part of the deploy bundle.
find "$ROOT/edge-functions/_shared" -name '*_test.ts' -delete

# agent-chat: vendor ONLY the closure mcp-server imports (C5-04). Copying the
# whole directory shipped 4,174 lines unreachable from the harness (index.ts,
# tools.ts, the prompt sections, …) and made every chat-side edit look like
# harness drift. New imports need a name here, deliberately.
# arg-validate.ts + tools.ts ride along for ONE reason: validateToolArgs is the
# chat's own args contract for the propose_* cards (schema + cross-field
# rules), so an MCP card is refused exactly where a chat card would be.
AGENT_CHAT_FILES="read-tools.ts news-brief.ts predictions.ts jev-gate.ts launchpads.ts rwa.ts user-profile.ts compare-execution.ts advanced-orders.ts strategy-plan.ts arg-validate.ts tools.ts coerce.ts"
rm -rf "$ROOT/edge-functions/agent-chat"
mkdir -p "$ROOT/edge-functions/agent-chat"
for f in $AGENT_CHAT_FILES; do
  cp "$SRC/supabase/functions/agent-chat/$f" "$ROOT/edge-functions/agent-chat/$f"
done
# agent-jobs: the pure contract advanced-orders.ts imports (DCA/schedule bounds)
# and watches.ts (handleWatchAction: MCP create_watch / list_watches / cancel_watch).
AGENT_JOBS_FILES="contract.ts watches.ts"
rm -rf "$ROOT/edge-functions/agent-jobs"
mkdir -p "$ROOT/edge-functions/agent-jobs"
for f in $AGENT_JOBS_FILES; do
  cp "$SRC/supabase/functions/agent-jobs/$f" "$ROOT/edge-functions/agent-jobs/$f"
done

# Hash-parity: the materialized copies must be byte-identical to the
# canonical sources (minus the stripped *_test.ts). A silent drift here
# ships a stale harness surface, so fail closed instead of deploying it.
if ! diff -rq -x '*_test.ts' -x '.DS_Store' \
  "$SRC/supabase/functions/_shared" "$ROOT/edge-functions/_shared"; then
  echo "❌ _shared drift: materialized edge-functions/_shared differs from $SRC/supabase/functions/_shared" >&2
  echo "   (excluding *_test.ts, which sync strips). Re-run the sync; if the" >&2
  echo "   source moved on purpose, this gate confirms you saw the diff." >&2
  exit 1
fi
for f in $AGENT_CHAT_FILES; do
  if ! cmp -s "$SRC/supabase/functions/agent-chat/$f" "$ROOT/edge-functions/agent-chat/$f"; then
    echo "❌ agent-chat/$f missing from the source or differs from $SRC/supabase/functions/agent-chat/$f" >&2
    echo "   The sync allowlist (AGENT_CHAT_FILES) must name files the app repo has." >&2
    exit 1
  fi
done
for f in $AGENT_JOBS_FILES; do
  if ! cmp -s "$SRC/supabase/functions/agent-jobs/$f" "$ROOT/edge-functions/agent-jobs/$f"; then
    echo "❌ agent-jobs/$f missing from the source or differs from $SRC/supabase/functions/agent-jobs/$f" >&2
    exit 1
  fi
done
echo "✅ hash-parity clean (edge-functions/_shared + the agent-chat/agent-jobs allowlists match the jw3_ai checkout)"

# The committed tools ride these shared modules — fail closed if a source
# edit renames them instead of deploying a silently-stale surface.
grep -q "executeOpenOrdersRead" "$ROOT/edge-functions/agent-chat/read-tools.ts" \
  || { echo "❌ agent-chat/read-tools.ts lacks executeOpenOrdersRead (open_orders)"; exit 1; }
grep -q "NEWS_BRIEF_PARAMETERS" "$ROOT/edge-functions/agent-chat/news-brief.ts" \
  || { echo "❌ agent-chat/news-brief.ts lacks NEWS_BRIEF_PARAMETERS (news params)"; exit 1; }
grep -q "propose_diary_note" "$ROOT/edge-functions/mcp-server/tools.ts" \
  || { echo "❌ mcp-server/tools.ts lacks propose_diary_note (diary-note)"; exit 1; }
for sym in "rwa.ts:executeRwaRead" "rwa.ts:rwaTradeLink" "user-profile.ts:executeUserProfileRead" "user-profile.ts:withOnchainPerps" \
  "compare-execution.ts:executeCompareExecution" "arg-validate.ts:validateToolArgs" "advanced-orders.ts:planToolVerdict"; do
  grep -q "${sym#*:}" "$ROOT/edge-functions/agent-chat/${sym%%:*}" \
    || { echo "❌ agent-chat/${sym%%:*} lacks ${sym#*:} (cycle-2 MCP tools)"; exit 1; }
done
echo "✅ shared surface present (open_orders + diary-note + news-params + rwa/profile/compare/advanced cards)"

echo "→ deno check (harness functions)"
for fn in mcp-server mcp-auth mcp-oauth mcp-token; do
  deno check "$ROOT/edge-functions/$fn/index.ts"
done
echo "✅ deno check clean"

if [ "${1:-}" != "--deploy" ]; then
  echo "synced (deploy with: $0 --deploy [fn…])"
  exit 0
fi
shift

# Supabase deploys from <workdir>/supabase/functions/<name>, but this repo
# keeps sources under edge-functions/ (config under supabase/). Stage the
# standard layout in a temp dir so the repo layout never has to move.
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/jw3-mcp-deploy.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT INT TERM
mkdir -p "$STAGE/supabase/functions"
cp "$ROOT/supabase/config.toml" "$STAGE/supabase/config.toml"
# NOTE: no trailing slash on the source — on macOS `cp -R src/ dst` copies
# the CONTENTS, which would flatten every function into one dir.
for name in mcp-server mcp-auth mcp-oauth mcp-token _shared agent-chat agent-jobs; do
  cp -R "$ROOT/edge-functions/$name" "$STAGE/supabase/functions/"
done

if [ "$#" -eq 0 ]; then
  set -- mcp-server
fi
echo "→ supabase functions deploy $* (project $PROJECT_REF)"
supabase functions deploy --workdir "$STAGE" --remote="$PROJECT_REF" --use-api --yes -- "$@"
