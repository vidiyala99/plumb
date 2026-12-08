"""Sample LangSmith-for-the-funnel workspace, built forward the way the product would run.

Run from backend/: python -m workspace.generate [out_dir]
  1. synth      raw records in each system's own shape          -> out/raw/<system>/...
  2. ingest     one connector per source -> shape B event rows  (idempotent)
  3. evaluate   code checks + LLM judges (stub provider) append `eval` decisions
  4. monitor    online rules append `stall` alerts
  5. annotate   the owner's right/wrong clicks (raw export) -> `review` outcomes
  5b. calibrate a judge her labels disagree with re-tunes itself (calibrate.py, stub drafter); the promoted version
               grades from then on
  6. playground two runs on the stalled lead -> raw LLM-call records -> ingested like any source
  7. read-out   out/log.jsonl (validated shape B) and out/workspace.json (readout.build(log))
"""
import json
import shutil
import sys
from datetime import datetime, timedelta
from pathlib import Path

from common.canon import NOW, UTC, iso
from shape_b.validate import validate

from . import annotations, calibrate, evaluators, monitors, playground, readout, synth
from .connectors import assemble, ingest
from .providers import Stub

OUT = Path(__file__).parent / "out"
CLICKS_AT = datetime(2026, 12, 5, 15, 0, tzinfo=UTC)  # she worked the annotation queue on Saturday afternoon
PLAYGROUND_AT = NOW - timedelta(minutes=40)
CALIBRATED_AT = datetime(2026, 12, 6, 9, 0, tzinfo=UTC)  # the next morning's run, after her last label


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def jsonl(rows):
    return "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in rows)


def run(out=OUT, provider=None):
    provider, raw = provider or Stub(), out / "raw"
    shutil.rmtree(raw, ignore_errors=True)  # raw/ is this script's own output; a stale playground or click file would leak in
    src = synth.Sources().build()
    for name, text in synth.files(src).items():
        write(raw / name, text)
    log = ingest(raw)
    log = assemble(log, evaluators.evaluate(log, provider))
    log = assemble(log, monitors.run(log))
    # she worked the whole queue as it stood on Saturday afternoon
    queue = sorted((d for d in log if d["kind"] == "decision" and d["layer"] == "eval" and annotations.in_queue(d)
                    and d["decided_at"] <= iso(CLICKS_AT)), key=lambda d: (d["decided_by"]["name"], d["id"]))
    events = {r["id"]: r for r in log if r["kind"] == "event"}
    offered = [{"id": d["id"], "passed": d["passed"], "target_ref": events[d["target_event"]]["raw"]["row"]["id"]} for d in queue]
    write(raw / "annotations" / "clicks.jsonl", jsonl(synth.annotate(offered, src.truth, CLICKS_AT)))
    log = assemble(log, annotations.rows(raw, log))
    log = assemble(log, calibrate.run(log, provider, CALIBRATED_AT, {}))
    # the grades as the live system makes them: a promoted version grades every step from when it went live, and the old
    # one only steps seen before (the first pass above could not know a version that did not exist yet)
    log = assemble([r for r in log if r.get("layer") != "eval"], evaluators.evaluate(log, provider, calibrate.promoted(log)))
    write(raw / "playground" / "runs.jsonl", jsonl(playground.run(log, PLAYGROUND_AT, provider)))
    log = ingest(raw, log)  # a full re-import: only the new playground records are added
    errs = validate(log)
    if errs:
        raise SystemExit("\n".join(errs[:20]))
    write(out / "log.jsonl", jsonl(log))
    write(out / "workspace.json", json.dumps(readout.build(log), indent=1, ensure_ascii=False) + "\n")
    return log


def read(out=OUT):
    return [json.loads(x) for x in (out / "log.jsonl").read_text(encoding="utf-8").splitlines()]


if __name__ == "__main__":
    folder = Path(sys.argv[1]) if len(sys.argv) > 1 else OUT
    log = run(folder)
    print(f"{len(log)} rows -> {folder / 'log.jsonl'}, {folder / 'workspace.json'}")
