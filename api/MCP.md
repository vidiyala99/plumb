# Use the portal from Claude Code (MCP)

Every workspace has a remote MCP server at `https://<your-worker>/v1/workspaces/<ws>/mcp`, on the same bearer token
as the API. Each tool is the REST call it names (`api/openapi.yaml`), so Claude Code sees exactly what the portal shows.

## Add it

```bash
claude mcp add --transport http plumb https://<your-worker>/v1/workspaces/<ws>/mcp \
  --header "Authorization: Bearer <workspace token>"
```

Add `--scope project` to share it through the repo's `.mcp.json`; then keep the token out of the file with
`"Authorization": "Bearer ${GTM_TOKEN}"` (Claude Code expands environment variables in `.mcp.json` headers).
To run the playground on a live model, add a second header, `--header "X-Provider-Key: <your provider key>"`: the
key then travels only in that header, never in a tool argument or Claude's context. Background judges and the
evaluator drafter use the workspace secret `JUDGE_KEY_<WS>` instead.

Transport: Streamable HTTP, JSON responses, no sessions. Protocol versions 2026-07-28 (per-request metadata) and
2025-11-25 / 2025-06-18 / 2025-03-26 (initialize handshake).

## Tools

Read: `search_traces`, `get_trace`, `get_stage_legs`, `list_alerts`, `list_evaluators`, `get_evaluator_results`,
`get_timeseries`, `list_experiments`, `get_experiment`, `get_experiment_rows`, `get_context_docs`, `get_eval_dataset`,
`ingest_schema`.
Write: `set_context_docs`, `put_eval_dataset`, `draft_evaluator` (stores nothing), `preview_evaluator` (appends
nothing), `approve_evaluator`, `run_playground`, `label_feedback`, `ingest_rows`. Writes are idempotent: the same
arguments twice act once.

## Connect any CRM through your own agent

Plumb has no connector per CRM. Her agent (Claude Code, or any MCP client) already reads her CRM through its own
connector; it maps records to rows and writes them here. Settings, "Connect your CRM with your agent", has the prompt.

- `ingest_schema` (GET `.../ingest/schema`): the draft row shape and one worked example per event: lead created, email
  sent, email replied, meeting booked, stage change, deal, deal won.
- Channel: a lead's `crm contact_created` row sets its funnel with `fields.channel` (`email_marketing`, `outbound`,
  `events`, `paid`, `inbound`, `unattributed`). A lead with no channel, no HubSpot source, no badge scan and no product
  signup is shown as `unattributed`, never as inbound.
- Deals: a `crm deal_created` row with `fields.deal` (the CRM's deal id), `amount` (a number), `currency` (ISO code),
  `stage`, `close_date`, `owner_team`, and `person_key` = its main contact, then one `stage_changed` row per stage move with
  the same `deal`. It becomes a deal trace (id `<system>:<deal>`) that counts in its contact's channel: pipeline $, won $
  (stage `closedwon` or `won`), lost (`closedlost` or `lost`, with `lost_reason`), team splits and signals.
- `ingest_rows` (POST `.../ingest`, the same validation and append as every other row): `{rows: [...]}`, at most 1000
  per call. A row with no `kind` is a draft; the server fills id, hashes and `observed_at`. All or nothing: a rejected
  batch is `isError` with a 422 problem whose `errors` name each bad row (`draft: rows[2]: unexpected field stage`,
  `schema: rows[1] ev_...: $.fields: missing action`); fix those rows and send again. The same draft again is a
  duplicate, so a retry adds nothing (`added: 0, duplicates: n`).
- More than about 2,000 records: have the agent write a script that POSTs the same drafts to `.../ingest`.
- A public demo workspace is read-only here too: every MCP call needs the workspace token.

## Three example asks

1. "Which re:Invent leads stalled after the first email, and why?"
   (`search_traces` with `project=reinvent-2026&outcome=stalled_first_email`, then `get_trace` on each)
2. "Every enterprise lead's first email should mention SOC 2. Draft that check, show me how it does on last month's
   leads and on my labelled set `enterprise-firsts`, and approve it if it agrees with at least 9 in 10."
   (`draft_evaluator` -> `preview_evaluator` with `dataset` -> `approve_evaluator`)
3. "Show me the failing results of `persona_match` this week and mark the ones that are actually fine."
   (`get_evaluator_results` with `passed=false&after=...` -> `label_feedback`)
