# Plumb

**Plumb shows which of your channels make pipeline, where each one leaks, and the fix worth the most dollars.**

It reads the tools you already sell with. You get a ranked list of what to fix, priced in pipeline, and a way to test each fix on your own past leads.

![Plumb overview](docs/overview.png)

## What you see

- **Every channel, priced in pipeline.** Events, outbound, paid, email and more, each with its meetings and its dollars.
- **Incidents.** A sudden drop, with the cause, the pipeline at risk and the leads it touched. Resolve it, or it reopens if the number slips back.
- **Opportunities.** The slow leaks, ranked by dollars. The biggest fix is on top.
- **Accounts.** One page per account: who was contacted, what happened, where it stalled.
- **Experiments.** Try a rule change on past leads first. See the meetings it would have added before you change anything.

## Try it

1. **Look first.** Open the live demo with sample data: [plumb.vidiyala.workers.dev/overview](https://plumb.vidiyala.workers.dev/overview)
2. **Run your own.** [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vidiyala99/plumb)
   **Plumb runs on Cloudflare Workers Paid ($5 a month).** If your team already has it, Plumb adds nothing to the plan fee: a typical CRM load stays well inside the plan's included requests and CPU time ([SELFHOST.md](SELFHOST.md) has the numbers). The free plan is not enough. Cloudflare copies this repo into your account and sets everything up, so your data stays with you. [SELFHOST.md](SELFHOST.md) explains each form field.
3. **Connect HubSpot.** In Plumb, open **Sources** and paste a read-only HubSpot private app token. Plumb refuses one that can write. Your numbers fill in as the data loads.

## Connect your tools

HubSpot is the only tool Plumb connects to by itself. Every other tool goes through your own AI agent (Claude Code or any agent that speaks MCP). Your agent reads the tool, then sends the rows to Plumb. Plumb has no direct connector for these.

| Tool | How | What it turns on |
|---|---|---|
| HubSpot | Paste a read-only key in Sources | Deal stages and pipeline dollars for every channel, the email funnel, site-form leads |
| Apollo | Your agent, through MCP | The outbound funnel and intent signals |
| Sales Navigator | Your agent, through MCP | Job-change signals, and which ones nobody acted on |
| Google Ads | Your agent, through MCP | The paid funnel with spend, so cost per meeting |
| Salesforce, Attio or any CRM | Your agent, through MCP | Deal stages, pipeline and won dollars for every channel |
| A CSV file | Your agent reads it, sends the rows | Event leads, webinar lists, a backfill of past deals |

The Sources page gives you the exact command and a prompt to paste into your agent. Setup notes: [api/MCP.md](api/MCP.md).

---

## For developers

One Cloudflare Worker serves the API and the portal on one origin.

- `api/worker`: the Worker (TypeScript): API, HubSpot connector ([api/HUBSPOT.md](api/HUBSPOT.md)), MCP server ([api/MCP.md](api/MCP.md)). Contract: [api/openapi.yaml](api/openapi.yaml).
- `portal/web`: the portal (React, Vite). `npm run build` writes `portal/web/dist`, which the Worker serves as static assets.
- `backend`: the Python reference engine, the sample workspace generator and the evals.
- `scripts/deploy.sh`: deploy from the CLI (after `npx wrangler login`) with the sample workspace loaded.

### Local development

```sh
npm ci                                       # wrangler, vite, react
npm run dev                                  # portal with hot reload (API proxied to http://127.0.0.1:8787)
npm run typecheck                            # portal types
npm run check                                # build + wrangler deploy --dry-run
```

Copy `.dev.vars.example` to `.dev.vars` for local secrets. Local dev and the contract tests use `api/worker/wrangler.toml`. Production uses `wrangler.jsonc`.

### Tests

```sh
(cd api/worker && npm ci && npx tsc --noEmit)
(cd backend && python -m workspace.generate && python -m unittest discover -s . -t .)
(cd api && python -m unittest discover -s tests -t .)   # starts its own local Worker (wrangler dev)
```

### License

MIT, see [LICENSE](LICENSE).
