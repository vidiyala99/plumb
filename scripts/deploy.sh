#!/usr/bin/env bash
# Deploy Plumb (API Worker + portal, one origin) to the Cloudflare account wrangler is logged in to, with the sample
# workspace loaded so the demo has data. Safe to re-run: each step skips what
# already exists, and the sample load is idempotent (a second run reports 0 added).
#
#   bash scripts/deploy.sh            # from the repo root, after `npx wrangler login`
#   WS=sample bash scripts/deploy.sh  # the workspace to serve and load (default: sample)
#   PUBLIC_WORKSPACES=sample bash scripts/deploy.sh  # also let anyone read that workspace with no token (a public demo; writes still need it)
#
# Order: D1, queue, migrations, secrets, deploy, sample load (the load goes through the deployed API, so it runs last).
# The D1 and the queue are created first when missing: `wrangler d1 migrations apply` fails on a database that does
# not exist yet, and `wrangler deploy` never creates a queue.
set -euo pipefail
cd "$(dirname "$0")/.."

WS="${WS:-sample}"
ENVWS="$(printf '%s' "$WS" | tr 'a-z-' 'A-Z_')"
DB=gtm-log
QUEUE=gtm-grade
W="npx --no-install wrangler"

[ -d node_modules/wrangler ] && [ -d node_modules/vite ] || npm install --no-audit --no-fund
$W whoami >/dev/null || { echo "not logged in: run npx wrangler login" >&2; exit 1; }

echo "== 1. D1 database $DB"
if $W d1 info "$DB" >/dev/null 2>&1; then echo "exists"; else $W d1 create "$DB"; fi

echo "== 2. queue $QUEUE"
if $W queues info "$QUEUE" >/dev/null 2>&1; then echo "exists"; else $W queues create "$QUEUE"; fi

echo "== 3. migrations (applies only the ones not yet applied)"
$W d1 migrations apply DB --remote

echo "== 4. secrets (typed values are hidden)"
rand() { python -c "import secrets; print(secrets.token_hex(32))"; }
put() { printf '%s' "$2" | $W secret put "$1" >/dev/null && echo "set $1"; }  # a first put creates a draft Worker
ask() { local v; read -rsp "$1: " v; echo >&2; printf '%s' "$v"; }
HAVE="$($W secret list --format json 2>/dev/null || echo '[]')"  # names only; [] before the first deploy
has() { printf '%s' "$HAVE" | grep -q "\"name\": *\"$1\""; }

if has "TOKEN_$ENVWS"; then
  TOKEN="$(ask "TOKEN_$ENVWS is set: paste it (or a new one to replace it); the load and the sign-in link need it")"
  [ -n "$TOKEN" ] || { echo "TOKEN_$ENVWS is required" >&2; exit 1; }
else
  TOKEN="$(ask "TOKEN_$ENVWS (blank = generate)")"; TOKEN="${TOKEN:-$(rand)}"
fi
put "TOKEN_$ENVWS" "$TOKEN"
if has "TRACE_KEY_$ENVWS"; then
  echo "TRACE_KEY_$ENVWS is set: kept (replacing it changes every trace id and unseals stored HubSpot tokens)"
else
  KEY="$(ask "TRACE_KEY_$ENVWS (blank = generate)")"; put "TRACE_KEY_$ENVWS" "${KEY:-$(rand)}"
fi
for name in "JUDGE_KEY_$ENVWS" HUBSPOT_CLIENT_ID HUBSPOT_CLIENT_SECRET HUBSPOT_REDIRECT_URI HUBSPOT_WEBHOOK_URL; do
  v="$(ask "$name (optional, blank = $(has "$name" && echo keep || echo skip))")"
  [ -z "$v" ] || put "$name" "$v"
done

echo "== 5. build the portal, deploy"
npm run build
OUT="$($W deploy --var "WORKSPACES:$WS" --var "PUBLIC_WORKSPACES:${PUBLIC_WORKSPACES:-}" 2>&1 | tee /dev/stderr)"
URL="$(printf '%s\n' "$OUT" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -1)"
[ -n "$URL" ] || { echo "could not read the workers.dev URL from the deploy output" >&2; exit 1; }

echo "== 6. sample workspace"
LOG=backend/workspace/out/log.jsonl
[ -f "$LOG" ] || (cd backend && python -m workspace.generate)
(cd api && GTM_TOKEN="$TOKEN" python scripts/load.py --api "$URL" --ws "$WS")

echo
echo "URL:     $URL"
echo "Sign in: $URL/overview#ws=$WS&token=$TOKEN"
