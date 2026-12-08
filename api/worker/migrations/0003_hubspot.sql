-- Her HubSpot portal (api/HUBSPOT.md). One install per workspace; a portal feeds one workspace. tokens = AES-GCM
-- ciphertext (key derived from HUBSPOT_CLIENT_SECRET), never plain. backfill = JSON progress {phase, after, ...}.
CREATE TABLE hubspot_installs (
  ws              TEXT PRIMARY KEY,
  portal_id       TEXT NOT NULL UNIQUE,
  scopes          TEXT NOT NULL,      -- JSON list, as granted
  tokens          TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  installed_at    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  backfill        TEXT NOT NULL,
  last_webhook_at TEXT
);

-- A connector re-reads records (backfill again, webhook retries): a row whose source_ref is stored is dropped before
-- append, so the same HubSpot fact never lands twice even when observed_at differs.
CREATE INDEX log_ws_source_ref ON log (ws, json_extract(body, '$.source.source_ref')) WHERE kind = 'event';

-- A trace's channel (its HubSpot contact's original traffic source), for the channel filter and group_by=channel.
ALTER TABLE rm_traces ADD COLUMN channel TEXT;
CREATE INDEX rm_traces_ws_channel ON rm_traces (ws, channel);
