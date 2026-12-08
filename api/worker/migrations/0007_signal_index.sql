-- The signal_type filter on /traces and /accounts (channels.ts segmentFilters) finds the accounts that fired a signal
-- type; without this it reads every event body (4.3 s on the hosted demo, a 500 on /accounts, 2026-12-08).
CREATE INDEX log_ws_signal ON log (ws, json_extract(body, '$.event_name'), json_extract(body, '$.fields.signal_type')) WHERE kind = 'event';
