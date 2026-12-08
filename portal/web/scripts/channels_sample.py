"""Writes src/lib/channels.sample.json: the Overview's demo answer when the API does not answer (money.ts) and the
fixture money.test.ts and sources.test.ts read. It is the backend generator's own readout (backend/workspace/out/
workspace.json "channels", built by backend/workspace/channels.py, the referee the Worker port is tested against).
Run after `python -m workspace.generate` in backend/:  python portal/web/scripts/channels_sample.py"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
w = json.loads((ROOT / "backend/workspace/out/workspace.json").read_text(encoding="utf8"))
dest = Path(__file__).resolve().parents[1] / "src/lib/channels.sample.json"
dest.write_text(json.dumps(w["channels"], separators=(",", ":"), ensure_ascii=False), encoding="utf8", newline="\n")
print(f"{len(w['channels']['channels'])} channels -> {dest} ({dest.stat().st_size // 1024} KB)")
