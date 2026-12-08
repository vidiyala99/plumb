# Run Plumb in your own Cloudflare account

Plumb runs as one Cloudflare Worker in your account: the API, the portal, a D1 database, a queue and a 15-minute
cron. Your CRM data and keys stay in your account. A free Cloudflare account is enough to start.

## 1. Click the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vidiyala99/plumb)

Cloudflare copies this repository into your GitHub or GitLab account, creates the D1 database `gtm-log` and the queue
`gtm-grade`, runs the database migrations, and deploys.

## 2. Set three secrets

The setup form asks for these (from `.dev.vars.example`):

| Secret | What to put |
|---|---|
| `TOKEN_MAIN` | A long random string, such as the output of `openssl rand -hex 32`. It is your password for the API and the portal. |
| `TRACE_KEY_MAIN` | Another long random string. It signs trace ids and seals your HubSpot token. Do not change it later. |
| `JUDGE_KEY_MAIN` | Optional. An Anthropic, OpenAI or OpenAI-compatible key for the background LLM judge. Without it, a stand-in judge runs. |

Your workspace is called `main` (`WORKSPACES` in `wrangler.jsonc`). To add a secret later, use Workers & Pages >
plumb > Settings > Variables and Secrets, or `npx wrangler secret put NAME`.

## 3. Open your link

When the deploy finishes, Cloudflare shows the Worker's URL, for example `https://plumb.<you>.workers.dev`. Open:

```
https://plumb.<you>.workers.dev/audit.html#ws=main&token=<TOKEN_MAIN>
```

The portal saves the workspace and token in this browser and removes them from the address bar. The part after `#` is
never sent to any server. The portal calls the API on the same origin, so there is nothing else to configure.

## 4. Connect HubSpot with a service key

This is the token connect mode in `api/HUBSPOT.md` section 2b. It needs no HubSpot app.

1. In HubSpot, open Development > Keys > Service keys and create a key. A private app token works too. Give it these
   read scopes only: `crm.objects.contacts.read`, `crm.objects.deals.read`, `crm.objects.owners.read`,
   `sales-email-read`, and optionally `crm.objects.companies.read`. A token with any write scope is refused.
2. Send the key to your Worker:

   ```sh
   curl -X POST https://plumb.<you>.workers.dev/v1/workspaces/main/connectors/hubspot/token \
     -H "Authorization: Bearer <TOKEN_MAIN>" -H "content-type: application/json" \
     -d '{"token":"<SERVICE_KEY>"}'
   ```

3. The backfill starts on the queue. Check its progress:

   ```sh
   curl https://plumb.<you>.workers.dev/v1/workspaces/main/connectors/hubspot -H "Authorization: Bearer <TOKEN_MAIN>"
   ```

   The status shows `mode: token`. This mode has no webhooks. To pick up later changes, run the backfill again with
   `POST .../connectors/hubspot/backfill`.

The key is stored sealed with AES-GCM under `TRACE_KEY_MAIN`. It is never refreshed. If HubSpot later answers 401, the
connection shows as revoked and you send a new key.

## What Cloudflare's button requires (read 2026-12-07)

Source: [Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/) and
[Wrangler configuration, automatic provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning).

- **Public repo on github.com or gitlab.com.** Private repos and self-hosted Git do not work.
- **Button markdown.** Image `https://deploy.workers.cloudflare.com/button`, link
  `https://deploy.workers.cloudflare.com/?url=<git repo URL>`. A subdirectory is given as a `tree/<branch>/<path>` URL.
- **Subdirectory deploys must be fully isolated, dependencies included.** Cloudflare treats that folder as the repo
  root. That is why `wrangler.jsonc`, `package.json` and `.dev.vars.example` sit in this folder, next to `api/` and
  `portal/`, and why nothing points above it.
- **Only Workers apps, not Pages apps.** The portal is served as Workers static assets (`assets.directory`).
- **Cloudflare reads the Wrangler config** and provisions the resources it names: D1, KV, R2, Hyperdrive, Vectorize,
  Secrets Store secrets, Durable Objects, Workers AI and Queues. It writes the new resource ids into the copied repo.
  This config leaves out `database_id` and names the database `gtm-log`.
- **Worker secrets come from `.dev.vars.example` or `.env.example`** in dotenv format. The setup form asks for each.
- **Build and deploy commands come from `package.json`.** A `deploy` script is pre-filled; without one Cloudflare runs
  `npx wrangler deploy`. Here `deploy` is `wrangler d1 migrations apply DB --remote && wrangler deploy`.
- **D1 migrations run in the deploy script and name the binding (`DB`), not the database name**, so they still work
  if you rename the database in setup.
- **Binding descriptions** go in `package.json` under `cloudflare.bindings`; inline Markdown is allowed.
- **Vars** go under `vars` in the Wrangler config.
- **Monorepo support is incomplete,** and each Worker needs its own button.
- **Automatic provisioning by `wrangler deploy` from the CLI** (KV, R2, D1 only, not Queues) writes the ids back to
  the config file. Deploys from the dashboard or Git do not write them back to the repo.
