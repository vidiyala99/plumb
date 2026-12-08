-- Agent-bridge deals (briefs/real-data-tryout.md bug 1a): a CRM with no connector names its deal in fields.deal on the
-- deal's deal_created and stage_changed rows; the read model finds a deal's own rows by it.
CREATE INDEX log_ws_fields_deal ON log (ws, json_extract(body, '$.fields.deal')) WHERE kind = 'event';
-- A span row's hash (position + body): a rebuilt trace rewrites only the spans whose hash changed (store.ts writeTraces).
ALTER TABLE rm_spans ADD COLUMN h TEXT;
-- GET /meta rows_by_source: each Sources tile shows its own row count (agent bridge, csv, hubspot...).
CREATE INDEX log_ws_system ON log (ws, json_extract(body, '$.source.system')) WHERE kind = 'event';
