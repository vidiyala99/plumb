"""Prove the Worker grades with a real LLM: a separate local Worker, one workspace judged by Runware on the owner's key.

Run from api/: python scripts/live_judge.py [--leads 10]
Starts its own `wrangler dev --local` (on the Worker as committed at HEAD) on a free port (never 8787, the UI's) with a fresh state folder under
api/.runs/live-judge/<stamp>/, the key passed through a gitignored --env-file there (deleted at the end), never printed.
Steps: one direct calibration call (real token usage), settings (Runware judge, a sample rate and a daily cap), ingest the
source events of a few leads, queue + one cron tick, read the LLM-judge rows; then draft (live drafter) -> preview ->
approve a plain-words evaluator, tick, read its rows, once bare and once after a context doc naming the real fields; then grep every stored file, the dev log and every API answer for
the key. Writes out.json in the state folder; stops wrangler (and its node children) whatever happens.
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

API_DIR = Path(__file__).resolve().parents[1]
WORKER = API_DIR / "worker"
BACKEND = API_DIR.parent / "backend"
REPO = API_DIR.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(API_DIR / "scripts"))
from common.canon import sha  # noqa: E402
from workspace import evaluators  # noqa: E402
from workspace.providers import Stub  # noqa: E402
import load  # noqa: E402

WRANGLER = ["npx", "wrangler@4.135.0"]
WS, CLOCK = "runware", "2026-12-07T09:30:00Z"
JUDGE = {"provider": "openai-compatible", "model": "anthropic:claude@haiku-5.5", "base_url": "https://api.runware.ai/v1"}
CAPS = {"grounded_in_inputs": {"sample_rate": 0.5, "daily_cap": None}, "persona_match": {"sample_rate": 1, "daily_cap": 4},
        "demo_covered_booth_pain": {"sample_rate": 1, "daily_cap": None}}
REQUIREMENT = "every Hot lead gets a first email within 12 hours"
JUDGES = ("demo_covered_booth_pain", "grounded_in_inputs", "persona_match")
TOKEN = "tok-" + os.urandom(18).hex()
S = {"answers": []}  # every API answer text, for the key grep


def runware_key():
    k = os.environ.get("RUNWARE_API_KEY")
    if not k:
        for line in (REPO / ".env").read_text(encoding="utf-8").splitlines():
            if line.startswith("RUNWARE_API_KEY="):
                k = line.split("=", 1)[1].strip().strip('"')
    assert k, "RUNWARE_API_KEY is not set (env or .env)"
    return k


def call(method, path, body=None, headers=None):
    req = urllib.request.Request(S["base"] + f"/v1/workspaces/{WS}{path}", json.dumps(body).encode() if body is not None else None,
                                 {"content-type": "application/json", "authorization": "Bearer " + TOKEN, **(headers or {})}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            st, text = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        st, text = e.code, e.read().decode()
    S["answers"].append(text)
    return st, json.loads(text) if text else None


def get(path):
    st, out = call("GET", path)
    assert st == 200, (path, st, out)
    return out


def pages(path):
    sep = "&" if "?" in path else "?"
    first = get(f"{path}{sep}page_size=100")
    items = list(first["items"])
    for p in range(2, first["total_pages"] + 1):
        items += get(f"{path}{sep}page_size=100&page={p}")["items"]
    return items


def read_log():
    rows, after = [], 0
    while True:
        out = get(f"/log?after={after}&page_size=100")
        rows += out["items"]
        if out["next_after"] is None:
            return rows
        after = out["next_after"]


def snapshot(dest):
    """The Worker as committed at HEAD, so another builder's edits in worker/ neither leak in nor hot-reload the server."""
    dest.mkdir()
    sha_ = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=WORKER, capture_output=True, text=True).stdout.strip()
    tar = subprocess.run(["git", "archive", "HEAD", "api/worker", "backend/shape_b"], cwd=API_DIR.parent, capture_output=True, check=True).stdout
    subprocess.run(["tar", "-x", "-f", "-", "-C", str(dest)], input=tar, check=True)  # keeps worker's ../../../backend imports
    return sha_


def wrangler(*args):
    return subprocess.run(WRANGLER + list(args), cwd=S["worker"], capture_output=True, text=True, encoding="utf-8", errors="replace",
                          shell=sys.platform == "win32", timeout=300)


def start(key):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    assert port != 8787
    S["base"] = f"http://127.0.0.1:{port}"
    env = {"WORKSPACES": WS, "CLOCK": CLOCK, "ALLOWED_ORIGINS": "http://localhost:5173", f"TOKEN_{WS.upper()}": TOKEN,
           f"TRACE_KEY_{WS.upper()}": "tk-" + os.urandom(16).hex(), f"JUDGE_KEY_{WS.upper()}": key}
    S["envfile"].write_text("".join(f"{k}={v}\n" for k, v in env.items()), encoding="utf-8")
    S["log_fh"] = open(S["devlog"], "a", encoding="utf-8")
    S["proc"] = subprocess.Popen(WRANGLER + ["dev", "--local", "--port", str(port), "--persist-to", str(S["persist"]),
                                             "--env-file", str(S["envfile"]), "--test-scheduled"],
                                 cwd=S["worker"], stdout=S["log_fh"], stderr=subprocess.STDOUT, shell=sys.platform == "win32",
                                 creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0)
    for _ in range(120):
        try:
            urllib.request.urlopen(S["base"] + f"/v1/workspaces/{WS}/meta", timeout=2)
        except urllib.error.HTTPError:
            return port
        except Exception:
            time.sleep(1)
    raise RuntimeError("wrangler dev did not start; see " + str(S["devlog"]))


def stop():
    if "proc" not in S:
        return
    if sys.platform == "win32":  # /T takes the node children the npx shell started
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(S["proc"].pid)], capture_output=True)
    else:
        S["proc"].terminate()
    S["proc"].wait(timeout=30)
    S["log_fh"].close()


def settle(timeout=600):
    t = time.time()
    while time.time() - t < timeout:
        if get("/meta")["grading_backlog"] == 0:
            return round(time.time() - t, 1)
        time.sleep(1)
    raise AssertionError("grading backlog did not drain")


def tick():
    t = time.time()
    with urllib.request.urlopen(S["base"] + "/__scheduled?cron=*/15+*+*+*+*", timeout=600) as r:
        assert r.status == 200
    return round(time.time() - t, 1)


def pick_leads(n):
    """Leads the engine LLM-judges after connect: those with all three judges first, then Hot leads, sorted (deterministic)."""
    rows = [json.loads(x) for x in load.LOG.read_text(encoding="utf-8").splitlines() if x.strip()]
    ev = {r["id"]: r for r in rows if r["kind"] == "event"}
    judged = {}
    for d in rows:
        if d["kind"] == "decision" and d["decided_by"]["name"] in JUDGES:
            judged.setdefault(ev[d["evidence"][0]]["person_key"], set()).add(d["decided_by"]["name"])
    hot = {e["person_key"] for e in ev.values() if e["event_name"] == "badge_scan" and e["fields"].get("rating") == "Hot"}
    full = sorted(p for p, v in judged.items() if len(v) == 3)[:4]
    rest = sorted(p for p in judged if p in hot and p not in full)[: n - len(full)]
    people = set(full + rest)
    lines = [x for x in load.LOG.read_text(encoding="utf-8").splitlines() if x.strip()]
    keep = [x for x in lines if (r := json.loads(x))["kind"] == "event" and r.get("person_key") in people]
    return sorted(people), keep, [json.loads(x) for x in keep], hot


class Capture(Stub):
    """The Python engine's prompts for the same spans (the Worker renders the same templates): sizes for the token estimate."""
    prompts = []

    def complete(self, prompt, task=None):
        Capture.prompts.append((task[0], prompt))
        return super().complete(prompt, task)


def calibrate(key, prompt):
    """One direct call with one real judge prompt: Runware's own token usage and latency (the Worker drops usage)."""
    body = json.dumps({"model": JUDGE["model"], "messages": [{"role": "user", "content": prompt}]}).encode()
    req = urllib.request.Request(JUDGE["base_url"] + "/chat/completions", body,
                                 {"content-type": "application/json", "authorization": "Bearer " + key}, method="POST")
    t = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            out = json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": f"HTTP {e.code}", "body": e.read().decode()[:300].replace(key, "<key>")}
    text = out["choices"][0]["message"]["content"]
    return {"latency_s": round(time.time() - t, 2), "usage": out.get("usage"), "prompt_chars": len(prompt), "answer": text[:400],
            "strict_json_parse_ok": _strict(text)}


def _strict(text):
    try:
        json.loads(text.strip())
        return True
    except ValueError:
        return False


def fields_doc(events):
    """What a GTM owner would paste: each event type's real field names, and the badge ratings in use."""
    f = {}
    for e in events:
        f.setdefault(e["event_name"], set()).update(e["fields"])
    ratings = sorted({e["fields"]["rating"] for e in events if e["event_name"] == "badge_scan"})
    return ("Event fields in this workspace (one event per span; there is no lead-level field):\n"
            + "\n".join(f"- {n}: " + ", ".join(f"fields.{k}" for k in sorted(v)) for n, v in sorted(f.items()))
            + f"\nLead temperature is badge_scan fields.rating, one of {ratings}. An email we sent is email with fields.action = sent; "
              "its time is the span's occurred_at.")


def byo(name):
    t = time.time()
    st, d = call("POST", "/evaluators/drafts", {"requirement": REQUIREMENT})
    r = {"name": name, "draft": {"status": st, "s": round(time.time() - t, 1), "body": d}}
    if st != 200:
        return r
    t = time.time()
    st, pv = call("POST", "/evaluators/preview", {"spec": d["spec"], "name": name, "limit": 5})
    r["preview"] = {"status": st, "s": round(time.time() - t, 1), "body": pv}
    st, a = call("POST", "/evaluators", {"name": name, "spec": d["spec"], "description": REQUIREMENT, "requirement": REQUIREMENT,
                                         "by": "live_judge.py"}, {"Idempotency-Key": "live-judge-" + name})
    r["approve"] = {"status": st, "body": a}
    r["grade_s"] = {"queue": settle(), "tick": tick(), "queue_after_tick": settle()}
    r["results"] = pages(f"/evaluators/{name}/results")
    r["evaluator"] = next((e for e in pages("/evaluators") if e["name"] == name), None)
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--leads", type=int, default=10)
    a = ap.parse_args()
    key = runware_key()
    root = API_DIR / ".runs" / "live-judge" / time.strftime("%Y%m%d-%H%M%S")
    root.mkdir(parents=True)
    S.update(persist=root / "state", devlog=root / "dev.log", envfile=root / "env", worker=root / "snap" / "api" / "worker")
    out = {"worker_commit": snapshot(root / "snap"), "workspace": WS, "judge": JUDGE, "caps": CAPS, "clock": CLOCK}
    people, lines, events, hot = pick_leads(a.leads)
    out["leads"] = people
    out["hot_leads"] = [p for p in people if p in hot]
    out["events_sent"] = len(lines)
    Capture.prompts = []
    engine = evaluators.evaluate(events, Capture())
    out["engine_judge_spans"] = dict(Counter(r["decided_by"]["name"] for r in engine if r["decided_by"]["name"] in JUDGES))
    out["prompt_chars_mean"] = {n: round(sum(len(p) for m, p in Capture.prompts if m == n) / max(1, sum(m == n for m, _ in Capture.prompts)))
                                for n in JUDGES}
    out["calibration"] = calibrate(key, next(p for m, p in Capture.prompts if m == "persona_match"))
    try:
        r = wrangler("d1", "migrations", "apply", "DB", "--local", "--persist-to", str(S["persist"]))
        assert r.returncode == 0, r.stdout + r.stderr
        out["port"] = start(key)
        st, s = call("PUT", "/settings", {"grading": "on", "judge": JUDGE, "allowed_hosts": [], "evaluators": CAPS})
        assert st == 200, s
        out["settings"] = s
        t = time.time()
        ing = load.post(S["base"], WS, TOKEN, lines)
        out["ingest"] = {**ing, "s": round(time.time() - t, 1)}
        out["grade_s"] = {"queue": settle(), "tick": tick(), "queue_after_tick": settle()}
        log = read_log()
        ev_by_id = {r["id"]: r for r in log if r["kind"] == "event"}
        res = {n: pages(f"/evaluators/{n}/results") for n in JUDGES}
        dec = [r for r in log if r["kind"] == "decision" and r["decided_by"]["name"] in JUDGES]
        out["judge_rows"] = [{"name": r["decided_by"]["name"], "id": r["id"], "passed": r["passed"], "judge": r["judge"],
                              "lead": ev_by_id[r["evidence"][0]]["person_key"], "target": r["evidence"][0], "rationale": r["rationale"]} for r in dec]
        out["results_api_counts"] = {n: len(v) for n, v in res.items()}
        # sample rate: the Worker keeps a span when unit(ws, name, target) < rate; predict from the engine's spans
        g_targets = [r["evidence"][0] for r in engine if r["decided_by"]["name"] == "grounded_in_inputs"]
        unit = lambda name, t: int(sha([WS, name, t])[:8], 16) / 2 ** 32  # noqa: E731
        out["sample_rate_check"] = {"eligible": len(g_targets), "predicted_kept": sorted(t for t in g_targets if unit("grounded_in_inputs", t) < 0.5),
                                    "stored": sorted(r["target"] for r in out["judge_rows"] if r["name"] == "grounded_in_inputs")}
        out["cap_check"] = {"persona_eligible": out["engine_judge_spans"].get("persona_match", 0),
                            "persona_stored": sum(r["name"] == "persona_match" for r in out["judge_rows"]), "cap": 4}
        out["meta"] = get("/meta")
        # BYO: live drafter -> preview -> approve -> tick; first bare, then with a context doc naming the real fields
        out["byo"] = [byo("hot_first_email_12h")]
        st, docs = call("PUT", "/context-docs", {"docs": [{"name": "event-fields", "text": fields_doc(events)}]})
        assert st == 200, docs
        out["context_doc"] = fields_doc(events)
        out["byo"].append(byo("hot_first_email_12h_docs"))
        out["meta_end"] = get("/meta")
        usage = wrangler("d1", "execute", "DB", "--local", "--persist-to", str(S["persist"]), "--json", "--command",
                         f"SELECT evaluator, day, n FROM usage WHERE ws = '{WS}'")
        out["usage_table"] = json.loads(usage.stdout)[0]["results"] if usage.returncode == 0 else usage.stderr[-500:]
    finally:
        stop()
        S["envfile"].unlink(missing_ok=True)  # the only file that held the key; .env stays the source
    # the key must be in no stored file, the dev log, or any API answer
    kb = key.encode()
    hits = [str(p.relative_to(root)) for p in root.rglob("*") if p.is_file() and kb in p.read_bytes()]
    files = [p for p in root.rglob("*") if p.is_file()]
    out["key_grep"] = {"files_scanned": len(files), "bytes_scanned": sum(p.stat().st_size for p in files), "files_with_key": hits,
                       "api_answers_scanned": len(S["answers"]), "api_answers_with_key": sum(key in t for t in S["answers"]),
                       "out_json_has_key": key in json.dumps(out)}
    (root / "out.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    print(root / "out.json")
    print(json.dumps({k: out.get(k) for k in ("events_sent", "engine_judge_spans", "results_api_counts", "cap_check", "grade_s", "key_grep")}, indent=1))


if __name__ == "__main__":
    main()
