-- The calibration loop's model calls (calibrate.ts, briefs/judge-calibration-loop.md): each call at temperature 0 is
-- recorded by sha(provider, model, 0, prompt) before it is used, so a rerun (after a crash, or on the same labels)
-- replays the record instead of calling the model again, and decides byte for byte the same.
CREATE TABLE llm_calls (ws TEXT NOT NULL, hash TEXT NOT NULL, model TEXT NOT NULL, output TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (ws, hash));
