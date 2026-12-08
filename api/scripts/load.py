"""Push backend/workspace/out/log.jsonl into one workspace's log through POST .../ingest (the same path any connector uses).

Run from api/: python scripts/load.py --ws sample --token-env GTM_TOKEN [--api http://127.0.0.1:8787] [--log path] [--events-only]
Rows are sent as the exact JSON text the engine wrote, so float tokens (0.0) and therefore content hashes survive.
Idempotent: a second run reports 0 added. --events-only sends the source events alone, so the Worker grades them itself.
The token comes from an environment variable, never the command line (it would land in shell history).
"""
import argparse
import json
import os
import urllib.request
from pathlib import Path

LOG = Path(__file__).resolve().parents[2] / "backend" / "workspace" / "out" / "log.jsonl"
BATCH = 1000


def post(api, ws, token, lines):
    body = ('{"rows":[' + ",".join(lines) + "]}").encode("utf-8")
    req = urllib.request.Request(f"{api}/v1/workspaces/{ws}/ingest", body,
                                 # Cloudflare blocks the default Python-urllib user agent with a 403.
                                 {"content-type": "application/json", "authorization": f"Bearer {token}", "user-agent": "plumb-load/1"}, method="POST")
    with urllib.request.urlopen(req, timeout=600) as r:
        return json.loads(r.read())


def load(api, ws, token, log=LOG, events_only=False):
    lines = [x for x in log.read_text(encoding="utf-8").splitlines() if x.strip()]
    if events_only:
        lines = [x for x in lines if json.loads(x)["kind"] == "event"]
    added = dup = 0
    for i in range(0, len(lines), BATCH):
        out = post(api, ws, token, lines[i:i + BATCH])
        added, dup = added + out["added"], dup + out["duplicates"]
    return {"sent": len(lines), "added": added, "duplicates": dup, "log_rows": out["log_rows"]}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://127.0.0.1:8787")
    ap.add_argument("--ws", required=True)
    ap.add_argument("--token-env", default="GTM_TOKEN")
    ap.add_argument("--log", type=Path, default=LOG)
    ap.add_argument("--events-only", action="store_true")
    a = ap.parse_args()
    print(json.dumps(load(a.api.rstrip("/"), a.ws, os.environ[a.token_env], a.log, a.events_only)))
