-- Deal and account traces (briefs/deal-account-traces.md). A lead trace is kind 'lead' (every row before this
-- migration); a rollup lists its people in members (JSON array) so a change to one of them rebuilds it. A span's
-- event_id is the event it shows: its own id on a lead trace, the shared event on a rollup (grades stay on the event).
ALTER TABLE rm_traces ADD COLUMN kind TEXT NOT NULL DEFAULT 'lead';
ALTER TABLE rm_traces ADD COLUMN members TEXT;
CREATE INDEX rm_traces_ws_kind ON rm_traces (ws, kind);
ALTER TABLE rm_spans ADD COLUMN event_id TEXT;
CREATE INDEX rm_spans_ws_event ON rm_spans (ws, event_id);

-- A HubSpot connection is an OAuth install, or (mode token) a private app access token she pasted (self-hosted).
ALTER TABLE hubspot_installs ADD COLUMN mode TEXT NOT NULL DEFAULT 'oauth' CHECK (mode IN ('oauth', 'token'));
