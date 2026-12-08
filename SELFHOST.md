# Run Plumb in your own Cloudflare account

Plumb runs as one Cloudflare Worker in your account: the API, the portal, a D1 database, a queue and a 15-minute
cron. Your CRM data and keys stay in your account.

**Plumb runs on Cloudflare Workers Paid ($5 a month).** If your team already has it, Plumb adds nothing to the plan
fee: the plan includes 10 million requests and 30 million CPU milliseconds a month, and in a test deploy (2026-12-08)
loading 1,800 CRM rows used about 3,000 CPU milliseconds in 8 requests. The free plan is not enough: it stops each
request at 10 ms of CPU, and each batch of 250 rows used 266 to 660 ms. Sources:
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time), both read 2026-12-08.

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
https://plumb.<you>.workers.dev/overview#ws=main&token=<TOKEN_MAIN>
```

The portal saves the workspace and token in this browser and removes them from the address bar. The part after `#` is
never sent to any server. The portal calls the API on the same origin, so there is nothing else to configure.
Without the link, the portal asks you to sign in; you can also paste the token in Settings.

## 4. Connect HubSpot with a read-only key

This is the token connect mode in `api/HUBSPOT.md` section 2b. It needs no HubSpot app.

1. In HubSpot, create a private app access token or a service key (Development > Keys > Service keys). Give it these
   read scopes only: `crm.objects.contacts.read`, `crm.objects.deals.read`, `crm.objects.owners.read`,
   `sales-email-read`, and optionally `crm.objects.companies.read`. Plumb refuses a private app token that has any
   write scope. It cannot see a service key's scopes, so with a service key, giving it read scopes only is up to you.
2. Send the key to your Worker:

   ```sh
   curl -X POST https://plumb.<you>.workers.dev/v1/workspaces/main/connectors/hubspot/token \
     -H "Authorization: Bearer <TOKEN_MAIN>" -H "content-type: application/json" \
     -d '{"token":"<PRIVATE_APP_TOKEN_OR_SERVICE_KEY>"}'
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
  `npx wrangler deploy`. Here `deploy` is `npm run build && wrangler d1 migrations apply DB --remote && wrangler deploy`
  (`build` is the Vite build of the portal into `portal/web/dist`, which `assets.directory` serves).
- **D1 migrations run in the deploy script and name the binding (`DB`), not the database name**, so they still work
  if you rename the database in setup.
- **Binding descriptions** go in `package.json` under `cloudflare.bindings`; inline Markdown is allowed.
- **Vars** go under `vars` in the Wrangler config.
- **Monorepo support is incomplete,** and each Worker needs its own button.
- **Deploying from the CLI instead of the button:** `bash scripts/deploy.sh` creates the database and the queue when
  they are missing, then runs the migrations, sets the secrets and deploys (safe to run twice). With `npm run deploy`
  instead, create them first or it stops at the migrations: `npx wrangler d1 create gtm-log && npx wrangler queues
  create gtm-grade`, then `npx wrangler secret put TOKEN_MAIN` and `TRACE_KEY_MAIN`, then `npm run deploy`. If the
  account already runs a Plumb, change `name`, `database_name` and both queue names in `wrangler.jsonc` first, or the
  new Worker shares the old one's data.
- **Automatic provisioning by `wrangler deploy` from the CLI** (KV, R2, D1 only, not Queues) writes the ids back to
  the config file. Deploys from the dashboard or Git do not write them back to the repo.
