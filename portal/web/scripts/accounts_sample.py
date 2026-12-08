"""Writes src/lib/accounts.sample.json: the Accounts page's demo answer when the API has no GET /accounts (an older
Worker). It is the backend generator's own readout (backend/workspace/out/workspace.json "accounts", built by
backend/workspace/accounts.py, the referee the Worker port is tested against), never hand-typed numbers.
Run after `python -m workspace.generate` in backend/:  python portal/web/scripts/accounts_sample.py"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
w = json.loads((ROOT / "backend/workspace/out/workspace.json").read_text(encoding="utf8"))
out = {"as_of": w["meta"].get("now"), "items": w["accounts"]}
dest = Path(__file__).resolve().parents[1] / "src/lib/accounts.sample.json"
dest.write_text(json.dumps(out, separators=(",", ":")) + "\n", encoding="utf8")
print(f"{len(out['items'])} accounts -> {dest} ({dest.stat().st_size // 1024} KB)")
