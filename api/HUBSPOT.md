# HubSpot connector: the rules the Worker follows

Her own HubSpot, read-only: install by OAuth, backfill contacts, deals and engagements with property history, then
take webhooks live. Every record becomes shape B event rows through one mapping (`worker/src/hubspot.ts`, a port of
`backend/workspace/connectors/hubspot.py`; a contract test checks they produce the same rows for the same records).

Sources were read on 2026-12-07 from developers.hubspot.com. Each rule names its page. "Unconfirmed" means the docs do
not say it, so the code takes the safe side and a live install must confirm it.

## 1. The app (owner step, once)

- Legacy apps can no longer be created. A new app is a CLI project (`hs project create`, then App), configured in
  `src/app/app-hsmeta.json` ([create an app](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-an-app),
  [app configuration](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/app-configuration)).
- `config.auth = {type: "oauth", redirectUrls: [...], requiredScopes: [...]}`. Redirect URLs must be https, except
  `http://localhost`, which is allowed for testing. IP addresses are not allowed, so use `http://localhost:8787/oauth/hubspot/callback`.
- The client id and secret are on the app's Auth tab. A test install goes through Distribution, then Add test install.
  A developer test account comes from Development > Testing > Test Accounts and expires after 90 days without API calls
  ([account types](https://developers.hubspot.com/docs/getting-started/account-types)).
- Webhooks are declared in `src/app/webhooks/<name>-hsmeta.json` and uploaded with `hs project upload`
  ([configure webhooks](https://developers.hubspot.com/docs/apps/developer-platform/add-features/configure-webhooks)):

```json
{"uid": "webhooks", "type": "webhooks", "config": {"settings": {"targetUrl": "https://<public host>/webhooks/hubspot", "maxConcurrentRequests": 10},
 "subscriptions": {
  "legacyCrmObjects": [
   {"subscriptionType": "contact.creation", "active": true},
   {"subscriptionType": "contact.propertyChange", "propertyName": "lifecyclestage", "active": true},
   {"subscriptionType": "deal.creation", "active": true},
   {"subscriptionType": "deal.propertyChange", "propertyName": "dealstage", "active": true}],
  "crmObjects": [
   {"subscriptionType": "object.creation", "objectType": "email", "active": true},
   {"subscriptionType": "object.creation", "objectType": "meeting", "active": true},
   {"subscriptionType": "object.creation", "objectType": "call", "active": true}]}}}
```

Engagement `object.*` webhooks are marked BETA, and the valid `objectType` spellings are unconfirmed. If the upload
refuses them, keep the four `legacyCrmObjects` rows. Engagements then arrive at the next backfill.

## 2. OAuth ([working with OAuth](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/oauth/working-with-oauth), [OAuth v3 tokens](https://developers.hubspot.com/docs/api-reference/auth-oauth-v3/guide))

- Authorize: `https://app.hubspot.com/oauth/authorize?client_id=&redirect_uri=&scope=<space separated>&state=`.
  `scope` must include every scope the app marks required. Success redirects with `?code=&state=`. Failure redirects
  with `?error=&error_description=`.
- Token: `POST https://api.hubspot.com/oauth/v3/token`, `application/x-www-form-urlencoded`. The v1 endpoint is
  deprecated on 2027-02-16, so it is not used.
  - Code grant fields: `grant_type=authorization_code, code, redirect_uri, client_id, client_secret`.
  - Refresh grant fields: `grant_type=refresh_token, refresh_token, client_id, client_secret`.
  - The reply is `{token_type, access_token, refresh_token, expires_in: 1800, hub_id, scopes}`. `hub_id` is the portal id,
    so no introspect call is needed. The refresh reply is assumed to have the same shape (unconfirmed). The code also
    keeps the old refresh token when the refresh reply leaves one out.
- Access tokens last 30 minutes. The Worker refreshes when fewer than 5 minutes are left, never on a 401 alone
  ([usage details](https://developers.hubspot.com/docs/api/usage-details)).
- Only a Super Admin, or a user with Marketplace Access, can install.

Read-only scopes ([scopes](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/scopes)):

| Scope | For |
|---|---|
| `oauth` | added by default |
| `crm.objects.contacts.read` | contacts, `contact.*` webhooks; calls and meetings are believed to ride on it (unconfirmed) |
| `crm.objects.deals.read` | deals, `deal.*` webhooks |
| `crm.objects.owners.read` | owners (who did it: `by`) |
| `sales-email-read` | email engagements |

The Worker asks only for these and requests nothing that writes. Each granted scope is stored. A backfill skips an
object type whose scope was not granted and says so in the connector status.

## 2b. Service key or private app token (self-hosted connect)

A portal can connect without the OAuth app. She makes a **service key** in her own portal (Development > Keys >
Service keys; these replaced private apps in 2026) or a private app, with read scopes only:

- `crm.objects.contacts.read`
- `crm.objects.deals.read`
- `crm.objects.owners.read`
- `sales-email-read`
- `crm.objects.companies.read` (optional)

She then pastes the token into `POST .../connectors/hubspot/token`. The Worker handles it like this:

1. It asks HubSpot who the token belongs to. First it tries `POST /oauth/v2/private-apps/get/access-token-info
   {tokenKey}`, which reports the portal and scopes of a private app token.
2. If that call does not return a hubId, it calls `GET /account-info/v3/details` with the token as a bearer, which
   returns `portalId`. This is the path a service key takes (live, 2026-12-07). The scopes are then not known: the
   Worker assumes ours, and the backfill skips and lists any object type that HubSpot answers with 403.
3. A token whose reported scopes can write (`*.write`, `*.delete`, `crm.import`) is refused.
4. The token is sealed with AES-GCM under the workspace's own `TRACE_KEY_<WS>` secret, so no OAuth app config is
   needed. It is never refreshed. A 401 later marks the connection revoked.
5. The same backfill runs. There are no webhooks in this mode: run the backfill again to pick up changes.

Hosted OAuth consent (section 2) is **unresolved live**. On test account 12345678 the "Connect app" button spun
forever in two browsers, with private and with unlisted-marketplace distribution, and HubSpot never redirected to the
callback. The cause is unknown: possibly an owner-side reCAPTCHA, possibly HubSpot's side. The OAuth code is still
covered by the contract tests against the mock.

## 3. Reading records

- The Worker uses `GET /crm/v3/objects/{type}?limit=&after=&properties=&propertiesWithHistory=&associations=contacts`
  and `GET /crm/v3/objects/{type}/{id}?...` with the same params
  ([get contacts](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/contacts/get-contacts)).
  `/crm/v3/` is documented under "legacy", but the docs give no sunset date.
- With `propertiesWithHistory` the page limit is reduced, by an unstated amount. The Worker asks for 50 per page.
- Paging: pass `paging.next.after` back verbatim. Paging is absent on the last page.
- `createdAt`, `updatedAt` and history `timestamp` are ISO strings, and real ones carry milliseconds
  (`2024-05-02T09:30:00.000Z`). The log's time format is seconds, so `occurred_at` is cut to seconds. The raw record
  and `source_ref` keep HubSpot's exact string.
- A history entry is `{value, timestamp, sourceType, sourceId?, sourceLabel?, updatedByUserId?}`.
- An embedded association is `associations: {contacts: {results: [{id, type}]}}`. It is omitted when the record has
  none. Associations v4 (`POST /crm/v4/associations/{from}/{to}/batch/read`, up to 1,000 inputs) is not needed,
  because the v3 single and list reads embed them. Batch read cannot embed them.
- Owners: `GET /crm/v3/owners?limit=100&after=` returns `{results: [{id, email, firstName, lastName, userId, teams}]}`.
  `hubspot_owner_id` is the owner `id`, not the `userId`.
- Engagement objects:
  - `emails` properties: `hs_timestamp, hs_email_direction (EMAIL | INCOMING_EMAIL | FORWARDED_EMAIL), hs_email_subject,
    hs_email_text, hs_email_headers, hubspot_owner_id`.
  - `meetings` properties: `hs_timestamp, hs_meeting_title, hs_meeting_start_time, hs_meeting_outcome, hubspot_owner_id`.
  - `calls` properties: `hs_timestamp, hs_call_title, hs_call_body, hs_call_duration (ms), hs_call_direction, hubspot_owner_id`.

## 4. Mapping to shape B (one function, both languages)

| HubSpot record | Event | `fields.action` | Unit | `source_ref` |
|---|---|---|---|---|
| contact | `crm` | `contact_created` | contact | `hubspot:contact:<id>` |
| contact history entry (each property in `propertiesWithHistory`) | `crm` | `stage_changed` | state | `hubspot:contact:<id>:<prop>:<timestamp>:<value>` |
| deal | `crm` | `deal_created` | state | `hubspot:deal:<id>` |
| deal history entry | `crm` | `stage_changed` | state | `hubspot:deal:<id>:<prop>:<timestamp>:<value>` |
| email `EMAIL` / `INCOMING_EMAIL` / `FORWARDED_EMAIL` | `email` | `sent` / `replied` / `forwarded` | message | `hubspot:email:<id>` |
| meeting | `meeting` | `booked`, or `canceled` when the outcome is CANCELED | meeting | `hubspot:meeting:<id>` |
| call with notes | `call` | n/a | activity | `hubspot:call:<id>` |

- The person is the contact's email, lower-cased. For an engagement or a deal it is the first associated contact.
  A record with no email gets `person_key: null` and lands in the unattributed trace, as any event with no person does.
- History asked for: `lifecyclestage, hs_lead_status` on contacts and `dealstage` on deals.
- A call has notes, not a transcript. `f_call` needs at least one excerpt, so the notes become one excerpt (speaker
  `notes`) with the caveat `call notes, not a transcript`. A call with no notes is skipped.
- `observed_at` is when the Worker read the record: the append's stamp, which is never before the newest stored row.
  The Python sample's `seen_at` (connect time, or 15 minutes after the change) gives the same value for any record
  older than the read. The parity test uses that case.
- New in both languages, and unchanged on the sample:
  - a missing name, title or company is left out of the text, where it used to print `None`;
  - an amount like `"1500.50"` prints as `$1,500`, and a missing amount prints nothing;
  - a deal with no contact has no person;
  - milliseconds are cut from times.

## 4b. Channel: where a lead came from

The contact read also asks for `hs_analytics_source` (original traffic source),
`hs_analytics_source_data_1` and `hs_analytics_source_data_2` (its drill-downs), and `hs_latest_source`. They are kept
in the `contact_created` raw row, and every trace carries
`channel = {source, detail, campaign, latest_source}` from the first such contact on it (`connectors/hubspot.py
channel()` = `readmodel.ts channelOf()`). The value is null when no contact carries a source.

- Source values come from the [contact object definition](https://developers.hubspot.com/docs/api-reference/latest/crm/objects/contacts/object-definition):
  `ORGANIC_SEARCH, PAID_SEARCH, EMAIL_MARKETING, SOCIAL_MEDIA (organic social), REFERRALS, OTHER_CAMPAIGNS,
  DIRECT_TRAFFIC, OFFLINE, PAID_SOCIAL, AI_REFERRALS`. The internal code `AI_REFERRALS` is unconfirmed because the
  page truncates it. Any other value passes through as stored.
- Which drill-down holds `utm_campaign` comes from
  [Understand Original and Latest traffic source properties](https://knowledge.hubspot.com/properties/understand-traffic-source-properties):
  - drill-down 1 for paid search, email marketing and other campaigns;
  - drill-down 2 for organic social, paid social and AI referrals.

  `campaign` is that drill-down. `detail` is the other one: the search term, referring domain, social site, entrance
  URL or offline method. When no drill-down holds a campaign, `campaign` falls back to the contact's `lead_campaign`
  (an event). The Offline drill-downs are not documented, so the sample uses `INTEGRATION` plus the show name.
- The API uses the channel in three places:
  - `channel=` filters `GET .../traces` and `GET .../stats/stage-legs`; `unknown` means no source.
  - `group_by=channel` works on all three time series. A row's channel is its trace's.
  - `rm_traces.channel` holds the source.
- The sample assigns channels with its own RNG (synth.py `channels()`), so no other generated value changes. The
  HubSpot `contact_created` event ids do change, because their raw rows gained four properties. Each lead gets:
  - booth leads are `OFFLINE`;
  - inbound demo requests are organic search, paid search, referrals, social or direct;
  - paid search is weighted toward leads that never book a meeting.

## 5. Webhooks ([request validation](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/authentication/request-validation), [legacy webhooks guide](https://developers.hubspot.com/docs/api-reference/legacy/webhooks/guide))

- Signature v3, checked before anything else:
  1. Reject when `X-HubSpot-Request-Timestamp` (epoch ms) is more than 5 minutes from now, in either direction.
  2. `uri` is the full public URL HubSpot called (`https://host/path?query`, without the fragment). In the query
     part only, decode `%3A : %2F / %3F ? %40 @ %21 ! %24 $ %27 ' %28 ( %29 ) %2A * %2C , %3B ;`.
  3. Compute `base64(HMAC-SHA256(client_secret, method + uri + rawBody + timestamp))`.
  4. Compare it to `X-HubSpot-Signature-v3` in constant time.
  - Behind a tunnel the Worker sees its local URL, so `HUBSPOT_WEBHOOK_URL` (the public URL) is what gets signed
    when it is set.
- The body is a JSON array of at most 100 events: `{eventId, subscriptionId, portalId, appId, occurredAt (ms),
  subscriptionType | eventType, attemptNumber, objectId, propertyName?, propertyValue?, changeSource, objectTypeId?}`.
  The legacy example says `eventType` and the table says `subscriptionType`, so the Worker reads both.
- Delivery has these properties:
  - Order is not guaranteed and duplicates happen.
  - The endpoint must answer within 5 s.
  - A 4xx, a 5xx or a timeout is retried up to 10 times over 24 h.
  - Up to 10 requests are in flight per account.
- Webhooks carry no record. The Worker answers 204 at once and queues the object ids by portal. The queue consumer
  then re-reads each record with its history and maps it with the same function as the backfill. A webhook and a
  backfill of the same change therefore make the same row, and a row whose `source_ref` is already stored is dropped,
  so duplicates and retries add nothing.
- A webhook for a portal with no install gets a 204 and is ignored, so HubSpot does not retry it forever.

## 6. Rate limits ([usage details](https://developers.hubspot.com/docs/api/usage-details))

- Public OAuth apps get 110 requests per 10 s per installed account. Search gets 5 per second and is not used here.
- A 429 carries `X-HubSpot-RateLimit-Max`, `-Remaining` and `-Interval-Milliseconds`, plus a `policyName` in the body.
  The Worker does not retry inside a request. A 429 or 5xx fails that queue message, and Queues retry it up to 5 times
  (`max_retries` in wrangler.toml) with the cursor intact. The work is idempotent, so a retry repeats nothing.
- One backfill step is one page: owners (1 call), the page (1 call), and the contacts of any deal or engagement whose
  contact is not yet in the log (1 call each). That stays well under 110 per 10 s.

## 7. What is stored

- D1 `hubspot_installs`: `ws, portal_id, scopes, tokens, expires_at, installed_at, backfill, last_webhook_at`.
  Tokens are AES-GCM encrypted under a key derived from `HUBSPOT_CLIENT_SECRET`. Rotating that secret means
  reinstalling.
- Tokens never go to the log, a response or a console line. The contract test greps the dev log and every stored row
  for them.
- Worker settings:
  - Secrets: `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET`.
  - Vars:
    - `HUBSPOT_REDIRECT_URI` is the callback URL registered on the app.
    - `HUBSPOT_WEBHOOK_URL` is optional; see section 5.
    - `HUBSPOT_API_BASE` and `HUBSPOT_AUTH_BASE` are for tests only. They point at a local mock and are allowed only
      over `DEV_INSECURE_HOSTS`.

## 7b. What the live run confirmed (2026-12-07, test account 12345678, service key)

| Item | Live result |
|---|---|
| Who owns a service key | `access-token-info` did not identify it. `GET /account-info/v3/details` returned portalId 12345678 and accountType DEVELOPER_TEST |
| Object reads | `GET /crm/v3/objects/{contacts,deals,emails,meetings,calls}` with `limit=50`, `propertiesWithHistory` and `associations=contacts` all returned 200, shaped as section 3 says. Engagements carry `associations.contacts` |
| History timestamps | ISO with milliseconds. A deal's first `dealstage` entry is stamped with its creation time (`sourceType` CRM_UI) |
| Deal fields | `amount` is a string ("12000"); `closedate` is ISO with milliseconds; `associations.contacts.results[].type` is `deal_to_contact` |
| Pipelines | `GET /crm/v3/pipelines/deals` returned 200. The default pipeline's stage ids are exactly `outcomes.DEAL_STAGES` |
| Companies | `GET /crm/v3/objects/companies` returned 200 with crm.objects.companies.read |
| Offline drill-downs | A contact created through the API has `hs_analytics_source` OFFLINE, `_data_1` "API" (the method) and `_data_2` "sample-contact" |
| Email body | The sample emails have `hs_email_text: null`. The connector now reads `hs_email_html` and strips it to text (tags out, 6 entities, spaces collapsed; not an HTML parser) |
| Meetings | `hs_timestamp` is the meeting's **start** and can be in the future. Decision: a `meeting:booked` event's occurred_at is the record's `createdAt` (when it was booked), and the start stays in its text. A future start would otherwise put the "meeting" stage and the meeting_14d outcome in the future |
| Trace names | A lead with no badge scan is named from its contact's first and last name |

The recorded responses are in `tests/fixtures/hubspot-live/`. The owner user's name and email are replaced with
placeholders by `api/.runs/hubspot-live/record.py`. Contract test `ZA_HubSpot.test_g` replays them through the mock:
the Worker's rows equal the Python connector's, and the deal and account traces equal Python's.

Still unconfirmed:
- which scope gates meetings and calls (the key had all of them);
- webhooks and signature v3 (no public URL);
- the OAuth consent itself.

## 8. Routes (also in openapi.yaml)

| Route | Auth | Does |
|---|---|---|
| `GET /v1/workspaces/{ws}/connectors/hubspot` | bearer | connected?, portal, scopes, backfill progress, last webhook |
| `POST /v1/workspaces/{ws}/connectors/hubspot/install` | bearer | returns `{authorize_url}`; optional `return_to` must start with an allowed origin |
| `GET /oauth/hubspot/callback?code&state` | signed state | exchanges the code, stores the install, queues the backfill, then 302s to `return_to` or answers JSON |
| `POST /webhooks/hubspot` | signature v3 | queues the changed objects, 204 |
| `POST /v1/workspaces/{ws}/connectors/hubspot/backfill` | bearer | starts the backfill again (idempotent) |
| `POST /v1/workspaces/{ws}/connectors/hubspot/token` | bearer | `{token}`: connect with a service key or private app token (2b); status shows `mode: token` |

`state` is `base64url(JSON {ws, return_to, exp})` plus `.` plus `HMAC(client_secret)`. It is valid for 10 minutes.
A replayed code fails at HubSpot, because codes are single use.
