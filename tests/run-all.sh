#!/usr/bin/env bash
# Runs every LockLeaf suite against the local stand-in for Supabase, once per API-key mode:
#   legacy       the project key is a legacy anon JWT
#   publishable  the project key is sb_publishable_… and functions get SUPABASE_SECRET_KEYS (like a project
#                on Supabase's new API keys; the gateway refuses non-JWT Bearer tokens on Edge Functions)
# Needs the local PostgreSQL from `npm run db:start` and `npm install` in this folder. Never touches Supabase.
set -uo pipefail
cd "$(dirname "$0")"
MODES="${MODES:-legacy publishable}"
LOG="${LOG:-/tmp/lockleaf-tests}"; mkdir -p "$LOG"
summary=()
run() { local name="$1"; shift; local out="$LOG/$name.log"; "$@" >"$out" 2>&1; local code=$?
  local line; line=$(grep -E '[0-9]+ ?/ ?[0-9]+ passed|[0-9]+ passed, [0-9]+ failed|migrations OK' "$out" | tail -1)
  summary+=("$( [ $code -eq 0 ] && echo PASS || echo FAIL )  $name  ${line}"); echo "${summary[-1]}"; }
gateway() { pkill -f "node gateway.mjs" 2>/dev/null; sleep 1; KEY_MODE="$1" node gateway.mjs >"$LOG/gateway-$1.log" 2>&1 & sleep 2; }
fresh() { node suites/seed.mjs >/dev/null 2>&1; gateway "$1"; }

run migrate node suites/migrate.mjs
run sql node suites/sql.test.mjs
run part4-sql node suites/part4.sql.test.mjs
run unit node suites/unit.test.mjs
for mode in $MODES; do
  fresh "$mode"; run "smoke-$mode" node suites/smoke.mjs
  run "edge-$mode" node suites/edge.test.mjs
  run "part4-edge-$mode" node suites/part4.edge.test.mjs
  fresh "$mode"; run "e2e-$mode" node suites/e2e.test.mjs
  fresh "$mode"; run "part4-e2e-$mode" node suites/part4.e2e.mjs
done
pkill -f "node gateway.mjs" 2>/dev/null
printf '\n%s\n' "${summary[@]}" | tee "$LOG/summary.txt"
! printf '%s\n' "${summary[@]}" | grep -q '^FAIL'
