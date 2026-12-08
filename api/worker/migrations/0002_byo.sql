-- Bring-your-own evals (owner 12:43). Evaluators themselves are log rows (layer "evaluator" decisions, versioned,
-- append-only); these two tables hold her inputs to them, which she edits freely and which are not facts about the
-- funnel: the context docs judges read (ICP, pricing, messaging) and her labelled use cases.
CREATE TABLE context_docs (ws TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (ws, name));

-- body = {"name", "description", "examples": [{"span_id", "expected": "pass"|"fail", "note"}], "updated_at"}
CREATE TABLE eval_datasets (ws TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, name));
