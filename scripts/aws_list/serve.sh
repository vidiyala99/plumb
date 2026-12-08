#!/usr/bin/env bash
# A fresh local Plumb for one list: own workspace, port, D1 state and env (briefs/aws-list-runbook.md step 2).
#   bash scripts/aws_list/serve.sh <workspace> <port> <run dir> [clock ISO]     (from companies/lintwise)
# Writes <run dir>/env (token, trace key) once, wipes and migrates <run dir>/state, builds the portal, then serves the
# API and the portal on http://127.0.0.1:<port> until stopped. Never touches another port or state dir.
set -euo pipefail
ws=$1 port=$2 run=$3 clock=${4:-}
up=$(echo "$ws" | tr 'a-z-' 'A-Z_')
mkdir -p "$run"
if [ ! -f "$run/env" ]; then
  { echo "WORKSPACES=$ws"; echo "TOKEN_$up=$(python -c 'import secrets;print(secrets.token_urlsafe(24))')";
    echo "TRACE_KEY_$up=$(python -c 'import secrets;print(secrets.token_hex(32))')"; } > "$run/env"
fi
sed -i '/^CLOCK=/d' "$run/env"; [ -n "$clock" ] && echo "CLOCK=$clock" >> "$run/env"
[ -f portal/web/dist/index.html ] || npm run build >/dev/null
rm -rf "$run/state"
cd api/worker
../../node_modules/.bin/wrangler d1 migrations apply DB --local --persist-to "../../$run/state" >/dev/null
args=(); while IFS='=' read -r k v || [ -n "$k" ]; do v="${v%$'\r'}"; [ -n "$k" ] && args+=(--var "$k:$v"); done < "../../$run/env"
exec ../../node_modules/.bin/wrangler dev --local --port "$port" --persist-to "../../$run/state" --test-scheduled "${args[@]}"
