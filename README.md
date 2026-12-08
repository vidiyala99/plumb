# Plumb

Plumb is open-source tracing and evaluation for your sales funnel, a LangSmith for GTM and sales teams.
It audits where leads leak, gives every lead, deal and account a trace, grades the work with evaluators, and watches
it with monitors. It reads HubSpot and speaks MCP, so an agent can query the same traces you see.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vidiyala99/plumb)

## Quick start

1. Click **Deploy to Cloudflare** above. Cloudflare copies the repo into your account, creates the D1 database and
   the queue, runs the migrations and deploys one Worker that serves the API and the portal.
2. Fill in the secrets the form asks for (`TOKEN_MAIN`, `TRACE_KEY_MAIN`, optional `JUDGE_KEY_MAIN`).
3. Open `https://plumb.<you>.workers.dev/audit.html#ws=main&token=<TOKEN_MAIN>`.
4. Connect HubSpot with a read-only service key ([SELFHOST.md](SELFHOST.md) section 4).

Self-hosting in detail, including what the button needs: [SELFHOST.md](SELFHOST.md).

## What is here

- `api/worker`: the Cloudflare Worker (TypeScript): API, HubSpot connector ([api/HUBSPOT.md](api/HUBSPOT.md)), MCP
  server ([api/MCP.md](api/MCP.md)). Contract: [api/openapi.yaml](api/openapi.yaml).
- `portal/app`: the portal, served as Workers static assets on the same origin.
- `backend`: the Python reference engine, the sample workspace generator, and the evals.

## Local development

```sh
npm ci                                   # wrangler for the root deploy config
npm run check                            # wrangler deploy --dry-run
(cd api/worker && npm ci && npx tsc --noEmit)
(cd backend && python -m workspace.generate && python -m unittest discover -s . -t .)
python -m unittest api.tests.test_contract   # contract suite: starts its own local Worker (wrangler dev)
```

Local dev and the contract tests use `api/worker/wrangler.toml`; production uses `wrangler.jsonc`.
Copy `.dev.vars.example` to `.dev.vars` for local secrets. `bash scripts/deploy.sh` deploys from the CLI (after
`npx wrangler login`) with the sample workspace loaded.

## License

MIT, see [LICENSE](LICENSE).
