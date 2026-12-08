-- One D1 database, many workspaces: every table is keyed by ws (the workspace slug in the path, checked against its
-- bearer token before any query runs).
--
-- The shape B log (backend/shape_b/schema.json): append-only. Storage refuses UPDATE and DELETE, so an in-place edit
-- cannot pass the validator by going around it. Fixes are correction rows (append), never edits. The lookup columns
-- (occurred_at .. layer) are copies of fields in body, kept so reads and the incremental read model can use indexes.
CREATE TABLE log (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,  -- append order; the cursor for GET .../log
  ws           TEXT NOT NULL,
  id           TEXT NOT NULL,                      -- ev_/dc_/ac_/oc_/co_ id; one row per id per workspace, ever
  kind         TEXT NOT NULL CHECK (kind IN ('event', 'decision', 'action', 'outcome', 'correction')),
  observed_at  TEXT NOT NULL,
  occurred_at  TEXT,                               -- events
  person_key   TEXT,                               -- events
  account_key  TEXT,                               -- events
  content_hash TEXT NOT NULL,
  decided_at   TEXT,                               -- decisions: lookups for the cross-row rules
  rule_id      TEXT,
  rule_kind    TEXT,
  layer        TEXT,                               -- decisions
  ref          TEXT,                               -- decision: target/stall event; action, outcome: decision_id; correction: target_id
  body         TEXT NOT NULL,                      -- the row as canonical JSON (sorted keys, numbers as sent)
  UNIQUE (ws, id)
);
CREATE INDEX log_ws_seq ON log (ws, seq);
CREATE INDEX log_ws_observed ON log (ws, observed_at);
CREATE INDEX log_ws_person ON log (ws, person_key) WHERE kind = 'event';
CREATE INDEX log_ws_account ON log (ws, account_key) WHERE kind = 'event';
CREATE INDEX log_ws_kind ON log (ws, kind, layer);
CREATE INDEX log_ws_ref ON log (ws, ref);
CREATE INDEX log_ws_rawid ON log (ws, json_extract(body, '$.raw.row.id')) WHERE kind = 'event';

CREATE TRIGGER log_no_update BEFORE UPDATE ON log
BEGIN SELECT RAISE(ABORT, 'log is append-only: UPDATE refused'); END;

CREATE TRIGGER log_no_delete BEFORE DELETE ON log
BEGIN SELECT RAISE(ABORT, 'log is append-only: DELETE refused'); END;

-- Time order is part of the insert itself, not only of the pre-check, so no write path can go around it.
CREATE TRIGGER log_time_order BEFORE INSERT ON log
WHEN NEW.observed_at < (SELECT max(observed_at) FROM log WHERE ws = NEW.ws)
BEGIN SELECT RAISE(ABORT, 'appended_in_time_order: observed_at is before the newest stored row'); END;

-- Optimistic concurrency for one append: the batch starts with
--   INSERT INTO guard SELECT ? WHERE (SELECT coalesce(max(seq), 0) FROM log WHERE ws = ?) != <seq read before checking>
-- If another append landed in between, the insert happens, this trigger aborts, and the whole batch (log rows, read
-- model, idempotency record) rolls back; the writer re-reads and re-checks. Nothing is ever stored in guard.
CREATE TABLE guard (ws TEXT);
CREATE TRIGGER guard_stale BEFORE INSERT ON guard
BEGIN SELECT RAISE(ABORT, 'stale_append: the log changed while this append was checked'); END;

-- Read models: derived from the log, updated in the same batch as each append (only the rows an append touches).
CREATE TABLE rm_traces (
  ws TEXT NOT NULL, id TEXT NOT NULL, person TEXT, project TEXT NOT NULL, account TEXT, rating TEXT,
  start TEXT NOT NULL, end_at TEXT NOT NULL, name TEXT NOT NULL, cost_usd REAL NOT NULL, tokens INTEGER NOT NULL,
  span_count INTEGER NOT NULL, error_count INTEGER NOT NULL, llm_calls INTEGER NOT NULL,
  current_stage TEXT NOT NULL,
  outcome_base TEXT NOT NULL,   -- meeting_14d | replied_30d | no_first_email | emailed (stalled once stall_at passes, else moving)
  stall_at TEXT,
  search TEXT NOT NULL,         -- lower-cased name, person, company, account
  body TEXT NOT NULL,
  PRIMARY KEY (ws, id)
);
CREATE INDEX rm_traces_person ON rm_traces (ws, person);
CREATE INDEX rm_traces_account ON rm_traces (ws, account);
CREATE INDEX rm_traces_start ON rm_traces (ws, project, start);

CREATE TABLE rm_spans (ws TEXT NOT NULL, id TEXT NOT NULL, trace_id TEXT NOT NULL, ord INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (ws, id));
CREATE INDEX rm_spans_trace ON rm_spans (ws, trace_id, ord);

CREATE TABLE rm_feedback (
  ws TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, evaluator TEXT NOT NULL, version TEXT NOT NULL,
  project TEXT NOT NULL, person TEXT, trace_id TEXT, span_id TEXT NOT NULL, at TEXT NOT NULL,
  passed INTEGER NOT NULL, label TEXT, in_queue INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (ws, id)
);
CREATE INDEX rm_feedback_eval ON rm_feedback (ws, evaluator, at);
CREATE INDEX rm_feedback_trace ON rm_feedback (ws, trace_id);
CREATE INDEX rm_feedback_span ON rm_feedback (ws, span_id);
CREATE INDEX rm_feedback_person ON rm_feedback (ws, person);

CREATE TABLE rm_alerts (
  ws TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, monitor TEXT NOT NULL, project TEXT NOT NULL, person TEXT,
  trace_id TEXT, span_id TEXT NOT NULL, fired_at TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (ws, id)
);
CREATE INDEX rm_alerts_fired ON rm_alerts (ws, fired_at);
CREATE INDEX rm_alerts_trace ON rm_alerts (ws, trace_id);
CREATE INDEX rm_alerts_person ON rm_alerts (ws, person);

-- Small collections (experiments, experiment rows, dataset examples, playground runs), paged by ord.
-- tag = a filter column where one is needed (experiment row flip; the lead's person on a playground run).
CREATE TABLE rm_items (
  ws TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, ord INTEGER NOT NULL, tag TEXT, body TEXT NOT NULL,
  PRIMARY KEY (ws, collection, id)
);
CREATE INDEX rm_items_ord ON rm_items (ws, collection, ord);

-- Workspace settings (judge provider, extra BYOK hosts, per-evaluator sample rate and daily cap). Never a key.
CREATE TABLE settings (ws TEXT PRIMARY KEY, body TEXT NOT NULL);

-- Idempotency-Key records (ingest batches, playground runs): written in the same batch as the rows they cover.
CREATE TABLE idem (ws TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, req_hash TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (ws, scope, key));

-- Grading work: leads with new events (seq = the log position that queued them), leads with a result coming due
-- (timers), LLM-judge runs per evaluator per day (usage, for the daily cap), evaluator versions already backfilled.
CREATE TABLE grade_pending (ws TEXT NOT NULL, person TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (ws, person));
CREATE TABLE timers (ws TEXT NOT NULL, person TEXT NOT NULL, due_at TEXT NOT NULL, PRIMARY KEY (ws, person));
CREATE INDEX timers_due ON timers (ws, due_at);
CREATE TABLE usage (ws TEXT NOT NULL, evaluator TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL,
  PRIMARY KEY (ws, evaluator, day));
CREATE TABLE ws_versions (ws TEXT NOT NULL, evaluator TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (ws, evaluator));
