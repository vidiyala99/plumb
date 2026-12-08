"""Contract tests against the live local Worker (wrangler dev --local, fresh local D1, local Queues, --test-scheduled),
stdlib + PyYAML only.

Run from api/: python -m unittest discover -s tests -t .
Works from a clean clone: generates backend/workspace/out if it is missing. Starts its own server on a fresh state
folder under api/.runs/ with three workspaces:
  sample  the Python engine's whole log (grading off: it is already graded), checked number for number vs the readout
  live    the same source events only (grading on, stub judge): the Worker grades them; checked vs the Python engine
  other   isolation, poisoned rows, unattributed events, concurrency, a future-stamped client row
  cap     sample rate 0, a daily cap, a BYOK judge on a mock provider
  byo     her own evaluators (context docs, datasets, draft, preview, approve, versions) and the MCP server
  agent   the agent bridge: her own agent maps any CRM to draft rows (ingest_schema) and writes them (ingest_rows)
  cal     the sample as it stood before the calibration loop ran: the Worker's loop (cron, stub judge) vs the Python one
  hub     her HubSpot through a local mock of HubSpot's API (OAuth install, backfill, signed webhooks, token refresh)
  hubs    the sample's HubSpot records through the same mock: the Worker's rows equal the Python connector's
Every response is validated against openapi.yaml; Z_Coverage checks every operation was exercised.
"""
import base64
import copy
import hashlib
import hmac
import json
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import yaml

API_DIR = Path(__file__).resolve().parents[1]
WORKER = API_DIR / "worker"
BACKEND = API_DIR.parent / "backend"
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(API_DIR / "scripts"))

from common.canon import content_hash, parse, sha  # noqa: E402
from common.jsonschema_lite import validate as schema_validate  # noqa: E402
from shape_b.validate import event_id, validate as shape_b_validate  # noqa: E402
from workspace import calibrate, evaluators, generate, monitors, outcomes, readout, traces  # noqa: E402
from workspace.connectors import hubspot as hubspot_conn  # noqa: E402
from workspace.providers import Stub  # noqa: E402
import export_registry  # noqa: E402
import load  # noqa: E402

WRANGLER = ["npx", "wrangler@4.135.0"]
KEYS = ["sk-test-STUBKEY0123456789abcd", "sk-live-MOCKKEY9876543210wxyz", "sk-ant-BADKEY5555555555qrst", "sk-test-JUDGEKEY42424242zz",
        "sk-test-BYOJUDGE77777777yyyy", "sk-test-REFDRAFT55555555xxxx"]
CLOCK = "2026-12-07T09:30:00Z"  # the server's fixed clock = the sample's now (the Python engine's NOW)
NOW = parse(CLOCK)
ORIGIN = "http://localhost:5173"
TOKENS = {ws: "tok-" + secrets.token_urlsafe(24) for ws in ("sample", "live", "other", "cap", "byo", "hub", "hubs", "hubt", "ref", "agent", "cal")}
TRACE_KEYS = {"sample": traces.TRACE_KEY.decode(), "live": "live-" + secrets.token_hex(16), "other": "other-" + secrets.token_hex(16), "cap": "cap-" + secrets.token_hex(16),
              "byo": "byo-" + secrets.token_hex(16), "hub": "hub-" + secrets.token_hex(16), "hubs": "hubs-" + secrets.token_hex(16), "hubt": "hubt-" + secrets.token_hex(16),
              "ref": "ref-" + secrets.token_hex(16), "agent": "agent-" + secrets.token_hex(16), "cal": "cal-" + secrets.token_hex(16)}

# ---- the spec, with shape B's own schema inlined for the log endpoints
SPEC = yaml.safe_load((API_DIR / "openapi.yaml").read_text(encoding="utf-8"))
SPEC["$defs"] = json.loads((BACKEND / "shape_b" / "schema.json").read_text(encoding="utf-8"))["$defs"]


def _inline(node):
    if isinstance(node, dict):
        if str(node.get("$ref", "")).startswith("../backend/shape_b/schema.json#"):
            node["$ref"] = "#" + node["$ref"].split("#", 1)[1]
        for v in node.values():
            _inline(v)
    elif isinstance(node, list):
        for v in node:
            _inline(v)


_inline(SPEC)
OPS = [(m.upper(), p, re.compile("^" + re.sub(r"\{[^}]+\}", "[^/]+", p) + "$"), op)
       for p, item in SPEC["paths"].items() for m, op in item.items() if m in ("get", "post", "put")]
COVERED = set()
S = {}  # server state


def _ref(name):
    return {"$ref": f"#/components/schemas/{name}"}


def _resp_schema(op, status, ctype):
    r = op["responses"].get(str(status)) or op["responses"].get("default")
    assert r, f"status {status} is not in the contract for {op['operationId']}"
    if "$ref" in r:
        r = SPEC["components"]["responses"][r["$ref"].rsplit("/", 1)[1]]
    assert ctype in r["content"], f"{op['operationId']} {status}: content type {ctype} not in contract"
    return r["content"][ctype]["schema"]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # a 302 is an answer to check, not a page to fetch
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def call(method, path, body=None, headers=None, raw=None, ws="sample", token=None, full=False):
    """One request; asserts the response matches openapi.yaml for this operation and status. -> (status, json)."""
    url = S["base"] + (path if full else f"/v1/workspaces/{ws}{path}")
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"content-type": "application/json"} if data is not None else {}
    h["authorization"] = "Bearer " + (TOKENS[ws] if token is None else token)
    if token == "":
        del h["authorization"]
    h.update(headers or {})
    req = urllib.request.Request(url, data, h, method=method)
    try:
        with _OPENER.open(req, timeout=300) as r:
            status, rh, text = r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        status, rh, text = e.code, e.headers, e.read()
    S["last_headers"] = rh
    ctype = rh["content-type"] or ""
    out = json.loads(text) if text else None
    bare = url[len(S["base"]):].split("?")[0]
    op = next((o for m, _, rx, o in OPS if m == method and rx.match(bare)), None)
    if op is None:  # a path outside the contract must still answer a problem
        assert status in (401, 404, 405) and ctype.startswith("application/problem+json"), (method, path, status)
        assert not schema_validate(out, _ref("Problem"), SPEC)
        return status, out
    COVERED.add((method, next(p for m, p, rx, o in OPS if o is op)))
    if out is None:  # 204 / 302: the contract lists the status with no body
        assert str(status) in op["responses"] and "content" not in op["responses"][str(status)], (method, path, status)
        return status, None
    if status >= 400:
        assert ctype.startswith("application/problem+json"), f"{path}: error without problem+json"
    errs = schema_validate(out, _resp_schema(op, status, ctype.split(";")[0]), SPEC)
    assert not errs, f"{method} {path} {status} breaks the contract: {errs[:5]}"
    return status, out


def get(path, ws="sample"):
    st, out = call("GET", path, ws=ws)
    assert st == 200, (path, st, out)
    return out


def all_pages(path, size=100, ws="sample"):
    sep = "&" if "?" in path else "?"
    first = get(f"{path}{sep}page_size={size}", ws)
    items = list(first["items"])
    for p in range(2, first["total_pages"] + 1):
        items += get(f"{path}{sep}page_size={size}&page={p}", ws)["items"]
    assert len(items) == first["total"]
    return items


def read_log(ws="sample"):
    rows, after = [], 0
    while True:
        out = get(f"/log?after={after}&page_size=100", ws)
        rows += out["items"]
        if out["next_after"] is None:
            return rows
        after = out["next_after"]


def wrangler(*args):
    return subprocess.run(WRANGLER + list(args), cwd=WORKER, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", shell=sys.platform == "win32", timeout=300)


def d1(sql):
    return wrangler("d1", "execute", "DB", "--local", "--persist-to", str(S["persist"]), "--command", sql)


def approx(a, b, path="$"):
    """Equal, numbers within 1e-9 (int vs float the same); returns the first difference or None."""
    if isinstance(a, bool) or isinstance(b, bool) or not isinstance(a, (int, float)) or not isinstance(b, (int, float)):
        if isinstance(a, dict) and isinstance(b, dict):
            if set(a) != set(b):
                return f"{path}: keys differ {sorted(set(a) ^ set(b))}"
            return next((d for k in a if (d := approx(a[k], b[k], f"{path}.{k}"))), None)
        if isinstance(a, list) and isinstance(b, list):
            if len(a) != len(b):
                return f"{path}: length {len(a)} != {len(b)}"
            return next((d for i, (x, y) in enumerate(zip(a, b)) if (d := approx(x, y, f"{path}[{i}]"))), None)
        return None if a == b else f"{path}: {a!r} != {b!r}"
    return None if abs(a - b) < 1e-9 else f"{path}: {a} != {b}"


def quant(v, p):
    s = sorted(v)
    return s[min(len(s) - 1, max(0, -(-int(p * 1000) * len(s) // 1000) - 1))] if s else None


def quantiles(v):
    return {"n": len(v), **{f"p{int(p * 100)}": quant(v, p) for p in (0.25, 0.5, 0.75, 0.9)}}


DRAFTED = {"kind": "rule", "applies_to": {"event_name": "email", "where": [{"field": "fields.action", "op": "eq", "value": "sent"}]},
           "mode": "all", "checks": [{"field": "fields.text", "op": "contains", "value": "Lintwise"}]}
REF_CASES = json.loads((BACKEND / "evals" / "byo_reference" / "cases.json").read_text(encoding="utf-8"))
INVENTED = {**REF_CASES[0]["spec"], "applies_to": {"lead": [{"field": "lead.rating", "op": "eq", "value": "hot"}]},
            "target": {"event_name": "email", "where": [{"field": "fields.first_email_at", "op": "exists", "value": None}]}}
AE_DOC = "Our AE is Dana Ortiz (dana.ortiz@lintwise.example). Kim Achebe and Leo Park are SDRs. An AE touch is an email the AE sends to the lead."


def ref_draft(prompt):
    """The stand-in drafter on the ref workspace: the canned spec for each reference requirement (r13: unsupported);
    "[invented]" answers with made-up fields once, then the right spec on the repair round; "[invented-twice]" never fixes them."""
    req = re.search(r"^Requirement: (.*)$", prompt, re.M).group(1)
    if "[from-docs]" in req:
        return REF_CASES[0]["spec"] if "Your previous answer" in prompt else next(c for c in REF_CASES if c["id"] == "r03")["spec"] | {"within_h": 12}
    if "[invented" in req:
        return INVENTED if "[invented-twice]" in req or "Your previous answer" not in prompt else REF_CASES[0]["spec"]
    case = next(c for c in REF_CASES if c["requirement"] == req)
    return case["spec"] or {"unsupported": "The grammar cannot count events per lead."}


# ---- a stand-in OpenAI-compatible provider, to prove a key reaches the provider and nowhere else
class Mock(BaseHTTPRequestHandler):
    seen = []
    fail_next = 0  # answer the next n calls with HTTP 500 (a provider outage)

    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        Mock.seen.append({"path": self.path, "auth": self.headers.get("authorization"), "body": json.loads(body)})
        outage = Mock.fail_next > 0
        Mock.fail_next -= outage
        ok = "/bad/" not in self.path and not outage
        text = '{"passed": false, "rationale": "mock judge: draft names no role"}' if "/judge/" in self.path \
            else "Here is the spec:\n" + json.dumps(DRAFTED) if "/draft/" in self.path \
            else json.dumps(ref_draft(json.loads(body)["messages"][0]["content"])) if "/ref/" in self.path else "Hi Mock,\n\nOne question about the review noise?"
        out = {"choices": [{"message": {"content": text}}]} if ok else {"error": {"message": "invalid key " + (self.headers.get("authorization") or "")}}
        data = json.dumps(out).encode()
        self.send_response(500 if outage else 200 if ok else 401)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


# ---- a stand-in for HubSpot's API (OAuth v3 token endpoint, CRM v3 reads, owners), serving recorded-shape fixtures
HS_CLIENT_ID, HS_SECRET = "hs-client-" + secrets.token_hex(4), "hs-secret-" + secrets.token_hex(16)
HS_FIX = API_DIR / "tests" / "fixtures" / "hubspot"
HUB, HUBS = "4242", "5151"  # portal ids: hub = the fixtures, hubs = the sample's raw HubSpot records
HUBT = "12345678"           # the developer test account, served from responses recorded live (fixtures/hubspot-live)
HS_LIVE = API_DIR / "tests" / "fixtures" / "hubspot-live"
SERVICE_KEY = "svc-" + secrets.token_hex(16)  # a service key: account-info knows it, access-token-info does not
WRITE_TOKEN = "pat-" + secrets.token_hex(16)  # a private app token that can write: refused


def _hs_portals():
    fx = {k: json.loads((HS_FIX / f"{k}.json").read_text(encoding="utf-8"))["results"] for k in ("owners", "contacts", "deals", "emails", "meetings", "calls")}
    raw = generate.OUT / "raw" / "hubspot"
    sample = {k: json.loads((raw / f"{k}.json").read_text(encoding="utf-8"))["results"] for k in ("owners", "contacts", "deals", "companies")}
    live = {k: json.loads((HS_LIVE / f"{k}.json").read_text(encoding="utf-8"))["results"] for k in ("owners", "contacts", "deals", "emails", "meetings", "calls")}
    return {HUB: fx, HUBS: sample, HUBT: live}


class HubSpotMock(BaseHTTPRequestHandler):
    portals = {}
    tokens, refresh = {}, {}  # access / refresh token -> portal
    seen = []                 # (method, path, grant_type) of every request

    def _send(self, code, obj=None):
        data = b"" if obj is None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _issue(self, portal):
        at, rt = f"at-{portal}-{secrets.token_hex(12)}", f"rt-{portal}-{secrets.token_hex(12)}"
        HubSpotMock.tokens[at], HubSpotMock.refresh[rt] = portal, portal
        return {"token_type": "bearer", "access_token": at, "refresh_token": rt, "expires_in": 1800, "hub_id": int(portal),
                "scopes": ["oauth", "crm.objects.contacts.read", "crm.objects.deals.read", "crm.objects.owners.read", "sales-email-read"]
                + (["crm.objects.companies.read"] if "companies" in HubSpotMock.portals[portal] else [])}

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
        if self.path == "/crm/v3/objects/companies/batch/read":  # a read, though it is a POST
            HubSpotMock.seen.append(("POST", self.path, None))
            portal = HubSpotMock.tokens.get((self.headers.get("authorization") or "")[len("Bearer "):])
            if not portal or "companies" not in HubSpotMock.portals[portal]:
                return self._send(401 if not portal else 403, {"status": "error", "message": "no companies scope"})
            want = {x["id"] for x in json.loads(body)["inputs"]}
            return self._send(200, {"status": "COMPLETE", "results": [c for c in HubSpotMock.portals[portal]["companies"] if c["id"] in want]})
        if self.path == "/oauth/v2/private-apps/get/access-token-info":  # a read, though it is a POST
            HubSpotMock.seen.append(("POST", self.path, None))
            k = json.loads(body or "{}").get("tokenKey")
            if k == WRITE_TOKEN:
                return self._send(200, {"userId": 1, "hubId": 777, "appId": 9, "scopes": ["crm.objects.contacts.read", "crm.objects.contacts.write"]})
            return self._send(400, {"status": "error", "message": "token not found", "category": "VALIDATION_ERROR"})
        f = {k: v[0] for k, v in urllib.parse.parse_qs(body).items()}
        HubSpotMock.seen.append(("POST", self.path, f.get("grant_type")))
        if self.path != "/oauth/v3/token" or self.headers.get("content-type") != "application/x-www-form-urlencoded":
            return self._send(405, {"message": "read-only connector must not write"})
        if (f.get("client_id"), f.get("client_secret")) != (HS_CLIENT_ID, HS_SECRET):
            return self._send(401, {"error": "invalid_client", "status": "BAD_CLIENT_ID"})
        if f.get("grant_type") == "authorization_code" and f.get("code", "").startswith("code-") and f.get("redirect_uri") == S["hub_env"]["HUBSPOT_REDIRECT_URI"]:
            return self._send(200, self._issue(f["code"][5:]))
        if f.get("grant_type") == "refresh_token" and f.get("refresh_token") in HubSpotMock.refresh:
            return self._send(200, self._issue(HubSpotMock.refresh[f["refresh_token"]]))
        return self._send(400, {"error": "invalid_grant", "status": "BAD_AUTH_CODE"})

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        HubSpotMock.seen.append(("GET", u.path, None))
        portal = HubSpotMock.tokens.get((self.headers.get("authorization") or "")[len("Bearer "):])
        if not portal:
            return self._send(401, {"status": "error", "message": "Authentication credentials not found.", "category": "INVALID_AUTHENTICATION"})
        data = HubSpotMock.portals[portal]
        if u.path == "/account-info/v3/details":
            return self._send(200, {"portalId": int(portal), "accountType": "DEVELOPER_TEST", "timeZone": "US/Eastern"})
        if u.path == "/crm/v3/owners":
            return self._send(200, {"results": data["owners"]})
        m = re.match(r"^/crm/v3/objects/(contacts|deals|emails|meetings|calls|companies)(?:/([^/]+))?$", u.path)
        if not m:
            return self._send(404, {"message": "not found"})
        objs = data.get(m[1], [])
        if m[2]:
            rec = next((r for r in objs if r["id"] == m[2]), None)
            return self._send(200, rec) if rec else self._send(404, {"message": "Object not found"})
        limit, after = int(q.get("limit", 10)), int(q.get("after", 0))
        if limit > 100:
            return self._send(400, {"message": "limit over 100"})
        out = {"results": objs[after:after + limit]}
        if after + limit < len(objs):
            out["paging"] = {"next": {"after": str(after + limit), "link": "?after=" + str(after + limit)}}
        return self._send(200, out)

    def log_message(self, *a):
        pass


def hs_expected(portal, stamp):
    """The Python connector's rows for what the mock portal holds now, read at `stamp` (the Worker's read time)."""
    d, old = HubSpotMock.portals[portal], hubspot_conn.seen_at
    hubspot_conn.seen_at = lambda at, lag: stamp
    try:
        return hubspot_conn.map_records(d["owners"], d["contacts"], d["deals"],
                                        [(k[:-1], r) for k in ("emails", "meetings", "calls") for r in d.get(k, [])], d.get("companies", ()))
    finally:
        hubspot_conn.seen_at = old


def py_rollups(ws):
    """The Python engine's deal and account traces over a workspace's stored events (that workspace's trace key)."""
    key, traces.TRACE_KEY = traces.TRACE_KEY, TRACE_KEYS[ws].encode()
    try:
        return traces.rollups([r for r in read_log(ws) if r["kind"] == "event"], NOW)[0]
    finally:
        traces.TRACE_KEY = key


ROLLUP_FIELDS = ("id", "kind", "name", "company", "account", "members", "deal", "stages", "current_stage", "outcome", "channel",
                 "span_count", "start", "end", "project")


def rollup_view(ts):
    return sorted(({k: t[k] for k in ROLLUP_FIELDS} for t in ts), key=lambda t: t["id"])


def hs_webhook(events, secret=None, stamp=None, body=None):
    text = json.dumps(events)
    ts = str(stamp if stamp is not None else int(time.time() * 1000))
    sig = base64.b64encode(hmac.new((secret or HS_SECRET).encode(), ("POST" + S["base"] + "/webhooks/hubspot" + text + ts).encode(),
                                    hashlib.sha256).digest()).decode()
    return call("POST", "/webhooks/hubspot", raw=(body or text).encode(), token="", full=True,
                headers={"X-HubSpot-Signature-v3": sig, "X-HubSpot-Request-Timestamp": ts})


def hs_rows(ws):
    return [r for r in read_log(ws) if r["kind"] == "event" and r["source"]["system"] == "hubspot"]


def hs_wait(ws, pred, timeout=90):
    t = time.time()
    while time.time() - t < timeout:
        st = get("/connectors/hubspot", ws)
        if pred(st):
            return st, time.time() - t
        time.sleep(0.5)
    raise AssertionError(f"{ws}: HubSpot state never matched: {st}")


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(extra=None):
    (API_DIR.parent / "portal" / "web" / "dist").mkdir(parents=True, exist_ok=True)  # wrangler.jsonc's assets dir: a fresh clone has no build yet
    env = {"WORKSPACES": "sample,live,other,cap,byo,hub,hubs,hubt,ref,agent,cal", "PUBLIC_WORKSPACES": "live", "SAMPLE_WORKSPACES": "sample,live", **S.get("hub_env", {}), "CLOCK": CLOCK, "DEV_INSECURE_HOSTS": "127.0.0.1", "ALLOWED_ORIGINS": ORIGIN,
           "JUDGE_KEY_CAP": KEYS[3], "JUDGE_KEY_BYO": KEYS[4], "JUDGE_KEY_REF": KEYS[5], **{f"TOKEN_{w.upper()}": t for w, t in TOKENS.items()},
           **{f"TRACE_KEY_{w.upper()}": k for w, k in TRACE_KEYS.items()}, **(extra or {})}
    S["envfile"].write_text("".join(f"{k}={v}\n" for k, v in env.items()), encoding="utf-8")
    S["log_fh"] = open(S["devlog"], "a", encoding="utf-8")
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
    S["proc"] = subprocess.Popen(WRANGLER + ["dev", "--local", "--port", str(S["port"]), "--persist-to", str(S["persist"]),
                                             "--env-file", str(S["envfile"]), "--test-scheduled"],
                                 cwd=WORKER, stdout=S["log_fh"], stderr=subprocess.STDOUT, shell=sys.platform == "win32",
                                 creationflags=flags)
    for _ in range(120):
        try:
            urllib.request.urlopen(S["base"] + "/v1/workspaces/sample/meta", timeout=2)
        except urllib.error.HTTPError:
            return  # 401: up
        except Exception:
            time.sleep(1)
    raise RuntimeError("wrangler dev did not start; see " + str(S["devlog"]))


def stop():
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(S["proc"].pid)], capture_output=True)
    else:
        S["proc"].terminate()
    S["proc"].wait(timeout=30)
    S["log_fh"].close()


def scheduled():
    with urllib.request.urlopen(S["base"] + "/__scheduled?cron=*/15+*+*+*+*", timeout=600) as r:
        assert r.status == 200


def settle(ws, timeout=300):
    """Wait until the Queue consumer has graded every lead with new events."""
    t = time.time()
    while time.time() - t < timeout:
        if get("/meta", ws)["grading_backlog"] == 0:
            return
        time.sleep(1)
    raise AssertionError(f"{ws}: grading backlog did not drain")


def put_settings(ws, **change):
    body = {"grading": "on", "judge": None, "allowed_hosts": [], "evaluators": {}, **change}
    st, out = call("PUT", "/settings", body, ws=ws)
    assert st == 200, out
    return out


def setUpModule():
    if not (generate.OUT / "log.jsonl").exists():  # clean clone: the sample is generated, not committed
        generate.run()
    runs = API_DIR / ".runs"
    stamp = time.strftime("%Y%m%d-%H%M%S")
    runs.mkdir(exist_ok=True)
    S.update(persist=runs / f"state-{stamp}", devlog=runs / f"dev-{stamp}.log", envfile=runs / f"env-{stamp}")
    r = wrangler("d1", "migrations", "apply", "DB", "--local", "--persist-to", str(S["persist"]))
    assert r.returncode == 0, r.stdout + r.stderr
    S["port"] = _free_port()
    S["base"] = f"http://127.0.0.1:{S['port']}"
    HubSpotMock.portals = _hs_portals()
    HubSpotMock.tokens[SERVICE_KEY] = HUBT
    S["hs"] = ThreadingHTTPServer(("127.0.0.1", 0), HubSpotMock)
    threading.Thread(target=S["hs"].serve_forever, daemon=True).start()
    S["hub_env"] = {"HUBSPOT_CLIENT_ID": HS_CLIENT_ID, "HUBSPOT_CLIENT_SECRET": HS_SECRET, "HUBSPOT_API_BASE": f"http://127.0.0.1:{S['hs'].server_address[1]}",
                    "HUBSPOT_REDIRECT_URI": f"http://localhost:{S['port']}/oauth/hubspot/callback"}
    start()
    S["mock"] = ThreadingHTTPServer(("127.0.0.1", 0), Mock)
    threading.Thread(target=S["mock"].serve_forever, daemon=True).start()
    S["mock_url"] = f"http://127.0.0.1:{S['mock'].server_address[1]}"
    # sample: the engine's graded log, imported as is
    put_settings("sample", grading="off")
    S["load1"] = load.load(S["base"], "sample", TOKENS["sample"])
    S["load2"] = load.load(S["base"], "sample", TOKENS["sample"])
    # live: the same source events; the Worker grades them (queue consumer, then the cron for results that came due)
    put_settings("live", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None},
                 evaluators={e: {"sample_rate": 1, "daily_cap": None} for e in evaluators.REGISTRY})
    S["load_live"] = load.load(S["base"], "live", TOKENS["live"], events_only=True)
    settle("live")
    scheduled()
    settle("live")


def tearDownModule():
    S["mock"].shutdown()
    S["hs"].shutdown()
    stop()
    shutil.rmtree(S["persist"], ignore_errors=True)
    S["envfile"].unlink(missing_ok=True)  # it holds the test tokens


def python_readout(ws="sample"):
    log, key = read_log(ws), traces.TRACE_KEY
    traces.TRACE_KEY = TRACE_KEYS[ws].encode()  # the engine ids traces with this workspace's key
    try:
        return log, readout.build(log, NOW)
    finally:
        traces.TRACE_KEY = key


def sample_events():
    rows = [json.loads(x) for x in (generate.OUT / "log.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
    return [r for r in rows if r["kind"] == "event"]


def clone_event(e, **change):
    """A new valid event row derived from e (a new raw record id, so a new event id)."""
    r = copy.deepcopy(e)
    r["raw"]["row"] = {**r["raw"]["row"], "id": "clone-" + secrets.token_hex(6)}
    r["raw"]["row_hash"] = "sha256:" + sha(r["raw"]["row"])
    r["source"]["source_ref"] = r["source"]["source_ref"] + ":" + r["raw"]["row"]["id"]
    r.update(change)
    r.pop("id"), r.pop("content_hash")
    r["id"] = event_id(r)
    r["content_hash"] = content_hash(r)
    return r


class A_LogAndStorage(unittest.TestCase):
    def test_registry_is_what_the_engine_exports(self):
        self.assertEqual((WORKER / "src" / "registry.json").read_text(encoding="utf-8"), export_registry.text(),
                         "registry.json is stale: run python scripts/export_registry.py")

    def test_load_appends_every_row_and_reingest_adds_zero(self):
        self.assertEqual(S["load1"]["added"], S["load1"]["sent"])
        self.assertEqual((S["load2"]["added"], S["load2"]["duplicates"]), (0, S["load2"]["sent"]))
        st, out = call("POST", "/ingest", {"rows": read_log()[:5]})
        self.assertEqual((st, out["added"], out["duplicates"]), (200, 0, 5))

    def test_stored_log_is_valid_shape_b_and_hashes_reverify_in_python(self):
        log = read_log()
        self.assertEqual(shape_b_validate(log), [])
        self.assertTrue(all(r["content_hash"] == content_hash(r) for r in log))

    def test_update_delete_and_backdated_insert_are_refused_by_storage(self):
        before = get("/meta")["log_rows"]
        for sql in ("UPDATE log SET kind = 'event' WHERE seq = 1", "DELETE FROM log WHERE seq = 1", "DELETE FROM log"):
            r = d1(sql)
            self.assertNotEqual(r.returncode, 0, sql)
            self.assertIn("append-only", r.stdout + r.stderr, sql)
        r = d1("INSERT INTO log (ws, id, kind, observed_at, content_hash, body) VALUES ('sample', 'ev_x', 'event', '2020-01-01T00:00:00Z', 'h', '{}')")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("appended_in_time_order", r.stdout + r.stderr)
        self.assertEqual(get("/meta")["log_rows"], before)

    def test_ingest_rejects_bad_rows_whole_batch(self):
        log = read_log()
        n = sum(get("/meta")["log_rows"].values())
        edited = copy.deepcopy(next(r for r in log if r["kind"] == "decision" and r["layer"] == "eval"))
        edited["rationale"] = "rewritten after the fact"
        edited["content_hash"] = content_hash(edited)
        bad_hash = copy.deepcopy(next(r for r in log if r["kind"] == "event" and r["event_name"] == "booth_note"))
        bad_hash["fields"]["text"] = "tampered"
        cases = {"no_edit": [edited], "hash_matches": [bad_hash], "schema": [{"id": "ev_" + "0" * 20, "kind": "event"}]}
        for rule, rows in cases.items():
            st, out = call("POST", "/ingest", {"rows": rows})
            self.assertEqual(st, 422, rule)
            self.assertTrue(any(e.startswith(rule) for e in out["errors"]), (rule, out["errors"][:3]))
        backdated = copy.deepcopy(edited)
        backdated.update(id="dc_" + "1" * 20, target_event="ev_" + "0" * 20)
        backdated["content_hash"] = content_hash(backdated)
        st, out = call("POST", "/ingest", {"rows": [backdated]})
        self.assertEqual(st, 422)
        self.assertTrue({e.split(":")[0] for e in out["errors"]} >= {"appended_in_time_order", "refs_point_backwards"}, out["errors"])
        self.assertEqual(call("POST", "/ingest", raw=b"{}", headers={"content-type": "text/plain"})[0], 415)
        self.assertEqual(call("POST", "/ingest", {"rows": log[:1] * 1001})[0], 413)
        self.assertEqual(call("POST", "/ingest", {"rows": [], "extra": 1})[0], 400)
        self.assertEqual(sum(get("/meta")["log_rows"].values()), n, "a rejected batch appended rows")

    def test_log_pages_by_cursor_within_its_workspace(self):
        out = get("/log?page_size=100")
        self.assertEqual(len(out["items"]), 100)
        nxt = get(f"/log?after={out['next_after']}&page_size=100")
        self.assertFalse({r["id"] for r in out["items"]} & {r["id"] for r in nxt["items"]})
        self.assertEqual(call("GET", "/log?page_size=101")[0], 400)
        self.assertTrue(all(r["kind"] == "event" for r in get("/log?page_size=100", "live")["items"][:50]))


class B_Reads(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.log, cls.ws = python_readout()

    def test_projects(self):
        ps = all_pages("/projects")
        self.assertEqual(get("/projects/" + ps[0]["name"])["name"], ps[0]["name"])
        self.assertEqual(call("GET", "/projects/nope")[0], 404)

    def test_trace_pagination(self):
        p1 = get("/traces?page_size=50")
        total, pages = p1["total"], p1["total_pages"]
        self.assertEqual((p1["page"], len(p1["items"]), pages), (1, 50, -(-total // 50)))
        p2 = get("/traces?page_size=50&page=2")
        self.assertFalse({t["id"] for t in p1["items"]} & {t["id"] for t in p2["items"]})
        last = get(f"/traces?page_size=50&page={pages}")
        self.assertEqual(len(last["items"]), total - 50 * (pages - 1))
        past = get(f"/traces?page_size=50&page={pages + 1}")
        self.assertEqual((past["items"], past["total"]), ([], total))
        self.assertEqual(len({t["id"] for t in all_pages("/traces")}), total)
        self.assertEqual(get("/traces")["page_size"], 50)
        for q in ("page=0", "page_size=0", "page_size=101", "page=x", "bogus=1", "sort=cost", "evaluator_failing=nope",
                  "alert=nope", "start_after=yesterday", "outcome=closed", "kind=opportunity", "stage=signed", "rating=%25", "unrated=maybe",
                  "start_after=2026-12-03T00:00:00Z&start_before=2026-12-02T00:00:00Z", "project=a&project=b"):
            self.assertEqual(call("GET", "/traces?" + q)[0], 400, q)

    def test_trace_filters_and_sort(self):
        every = all_pages("/traces")

        def check(q, pred):
            got = all_pages("/traces?" + q)
            self.assertEqual(sorted(t["id"] for t in got), sorted(t["id"] for t in every if pred(t)), q)
            return got
        check("project=kubecon-2026", lambda t: t["project"] == "kubecon-2026")
        check("rating=Hot", lambda t: t["rating"] == "Hot")
        check("rating=Hot&rating=Warm", lambda t: t["rating"] in ("Hot", "Warm"))
        check("rating=Hot,Cold&unrated=true", lambda t: t["rating"] in ("Hot", "Cold", None))
        check("unrated=true", lambda t: t["rating"] is None)
        self.assertEqual(all_pages("/traces?rating=none"), [], "rating=none is a rating value now, never 'no rating'")
        for o in ("meeting_14d", "replied_30d", "no_first_email", "stalled_first_email", "moving"):
            self.assertGreater(len(check("outcome=" + o, lambda t, o=o: t["outcome"] == o)), 0, o)
        check("outcome=moving,stalled_first_email", lambda t: t["outcome"] in ("moving", "stalled_first_email"))
        check("stage=email", lambda t: t["current_stage"] == "email")
        check("stage=entered&stage=reply", lambda t: t["current_stage"] in ("entered", "reply"))
        check("evaluator_failing=persona_match", lambda t: "persona_match" in t["failing_evaluators"])
        check("evaluator_failing=any", lambda t: bool(t["failing_evaluators"]))
        check("alert=any", lambda t: t["alert_count"] > 0)
        check("alert=hot_no_reply_48h", lambda t: "hot_no_reply_48h" in t["monitors"])
        check("start_after=2026-12-02T00:00:00Z&start_before=2026-12-03T23:59:59Z",
              lambda t: "2026-12-02T00:00:00Z" <= t["start"] <= "2026-12-03T23:59:59Z")
        one = every[7]
        word = one["company"] or one["person"]
        check("q=" + urllib.request.quote(word.upper()), lambda t: word.lower() in " ".join(
            filter(None, [t["name"], t["person"], t["company"], t["account"]])).lower())
        for lit in ("%", "_", "\\"):  # LIKE wildcards match themselves
            check("q=" + urllib.request.quote(lit), lambda t, lit=lit: lit in " ".join(
                filter(None, [t["name"], t["person"], t["company"], t["account"]])).lower())
        t0 = next(t for t in every if t["failing_evaluators"] and t["rating"])
        self.assertGreater(len(check(f"project={t0['project']}&rating={t0['rating']}&evaluator_failing={t0['failing_evaluators'][0]}&outcome={t0['outcome']}",
                                     lambda t: (t["project"], t["rating"], t["outcome"]) == (t0["project"], t0["rating"], t0["outcome"])
                                     and t0["failing_evaluators"][0] in t["failing_evaluators"])), 0)
        costs = [t["cost_usd"] for t in all_pages("/traces?sort=-cost_usd")]
        self.assertEqual(costs, sorted(costs, reverse=True))
        starts = [t["start"] for t in all_pages("/traces?sort=start")]
        self.assertEqual(starts, sorted(starts))

    def test_trace_stages_are_ordered_and_waits_add_up(self):
        for t in all_pages("/traces"):
            st = t["stages"]
            self.assertEqual(st[0]["stage"], "entered")
            self.assertEqual(st[0]["entered_at"], t["start"])
            self.assertEqual(t["current_stage"], st[-1]["stage"])
            self.assertIsNone(st[-1]["left_at"])
            for a, b in zip(st, st[1:]):
                self.assertEqual(a["left_at"], b["entered_at"])
                self.assertEqual(a["wait_s"], (parse(b["entered_at"]) - parse(a["entered_at"])).total_seconds())
            self.assertEqual(st[-1]["wait_s"], max(0, (NOW - parse(st[-1]["entered_at"])).total_seconds()))

    def test_stage_legs_match_the_python_traces(self):
        trs = self.ws["traces"]
        order = ["entered", "email", "reply", "meeting", "deal"]

        def expect(ts):
            legs, reached, waiting = {}, {}, {}
            for t in ts:
                s = t["stages"]
                for i, x in enumerate(s):
                    if x["left_at"]:
                        legs.setdefault((x["stage"], s[i + 1]["stage"]), []).append(x["wait_s"])
                    else:
                        waiting.setdefault(x["stage"], []).append(x["wait_s"])
                    if i:
                        reached.setdefault(x["stage"], []).append((parse(x["entered_at"]) - parse(t["start"])).total_seconds())
            return {"traces": len(ts),
                    "legs": [{"from": a, "to": b, **quantiles(v)} for (a, b), v in sorted(legs.items(), key=lambda kv: (order.index(kv[0][0]), order.index(kv[0][1])))],
                    "reached": [{"stage": k, **quantiles(reached[k])} for k in order[1:] if k in reached],
                    "waiting": [{"stage": k, **quantiles(waiting[k])} for k in order if k in waiting]}
        for q, pred in [("", lambda t: True), ("project=reinvent-2026", lambda t: t["project"] == "reinvent-2026"),
                        ("project=reinvent-2026&rating=Hot,Warm", lambda t: t["project"] == "reinvent-2026" and t["rating"] in ("Hot", "Warm")),
                        ("outcome=meeting_14d", lambda t: t["outcome"] == "meeting_14d"),
                        ("start_after=2026-12-02T00:00:00Z", lambda t: t["start"] >= "2026-12-02T00:00:00Z"),
                        ("channel=PAID_SEARCH", lambda t: (t["channel"] or {}).get("source") == "PAID_SEARCH"),
                        ("channel=ORGANIC_SEARCH,unknown", lambda t: (t["channel"] or {}).get("source") in ("ORGANIC_SEARCH", None))]:
            got = get("/stats/stage-legs" + ("?" + q if q else ""))
            self.assertEqual(got["as_of"], CLOCK)
            self.assertIsNone(approx({k: v for k, v in got.items() if k != "as_of"}, expect([t for t in trs if pred(t)])), q)
        self.assertGreater(len(get("/stats/stage-legs")["legs"]), 2)
        self.assertEqual(call("GET", "/stats/stage-legs?start_after=2026-12-03T00:00:00Z&start_before=2026-12-01T00:00:00Z")[0], 400)

    def test_kind_filter_deal_outcomes_and_deal_stage_legs(self):
        rolls, leads = self.ws["rollups"], self.ws["traces"]
        self.assertEqual(get("/traces")["total"], len(leads), "no kind = leads only, as before")
        self.assertEqual(get("/traces?kind=lead,deal,account")["total"], len(leads) + len(rolls))
        self.assertEqual(call("GET", "/traces?kind=opportunity")[0], 400)
        for o in ("won", "lost", "open"):
            self.assertEqual({t["id"] for t in all_pages(f"/traces?kind=deal&outcome={o}")},
                             {t["id"] for t in rolls if t["kind"] == "deal" and t["outcome"] == o}, o)
        self.assertEqual({t["id"] for t in all_pages("/traces?kind=account&channel=OFFLINE")},
                         {t["id"] for t in rolls if t["kind"] == "account" and (t["channel"] or {}).get("source") == "OFFLINE"})
        deals = [t for t in rolls if t["kind"] == "deal"]
        order = list(outcomes.STAGES) + list(outcomes.DEAL_STAGES)
        legs, reached, waiting = {}, {}, {}
        for t in deals:
            st = t["stages"]
            for i, x in enumerate(st):
                if x["left_at"]:
                    legs.setdefault((x["stage"], st[i + 1]["stage"]), []).append(x["wait_s"])
                else:
                    waiting.setdefault(x["stage"], []).append(x["wait_s"])
                if i:
                    reached.setdefault(x["stage"], []).append((parse(x["entered_at"]) - parse(t["start"])).total_seconds())
        want = {"traces": len(deals),
                "legs": [{"from": a, "to": b, **quantiles(v)} for (a, b), v in sorted(legs.items(), key=lambda kv: (order.index(kv[0][0]), order.index(kv[0][1])))],
                "reached": [{"stage": k, **quantiles(reached[k])} for k in order[1:] if k in reached],
                "waiting": [{"stage": k, **quantiles(waiting[k])} for k in order if k in waiting]}
        got = get("/stats/stage-legs?kind=deal")
        self.assertIsNone(approx({k: v for k, v in got.items() if k != "as_of"}, want))
        self.assertIn("closedwon", [x["stage"] for x in got["reached"]])

    def test_channel_on_every_trace_filter_and_group_by(self):
        trs, src = self.ws["traces"], lambda t: (t["channel"] or {}).get("source")  # noqa: E731
        self.assertTrue({"OFFLINE", "PAID_SEARCH", "ORGANIC_SEARCH"} <= {src(t) for t in trs}, "the sample names its channels")
        for q in ("PAID_SEARCH", "OFFLINE", "unknown", "REFERRALS,DIRECT_TRAFFIC"):
            want = {t["id"] for t in trs if (src(t) or "unknown") in q.split(",")}
            self.assertEqual({t["id"] for t in all_pages("/traces?channel=" + q)}, want, q)
        self.assertEqual(call("GET", "/traces?channel=TV")[0], 400)
        by_id = {t["id"]: src(t) for t in trs}
        got = get("/timeseries?metric=traces_started&group_by=channel")
        for s in got["series"]:
            want = Counter(t["start"][:10] for t in trs if src(t) == s["labels"]["channel"])
            self.assertEqual({p["day"]: p["n"] for p in s["points"] if p["n"]}, dict(want), s["labels"])
        self.assertEqual({s["labels"]["channel"] for s in got["series"]}, {src(t) for t in trs})
        got = get("/timeseries?metric=monitor_fires&group_by=channel")
        for s in got["series"]:
            want = Counter(a["fired_at"][:10] for a in self.ws["alerts"] if by_id[a["trace_id"]] == s["labels"]["channel"])
            self.assertEqual({p["day"]: p["n"] for p in s["points"] if p["n"]}, dict(want), s["labels"])
        got = get("/timeseries?metric=evaluator_pass_rate&group_by=channel")
        for s in got["series"]:
            fb = [f for f in self.ws["feedback"] if by_id[f["trace_id"]] == s["labels"]["channel"]]
            self.assertEqual(sum(p["n"] for p in s["points"]), len(fb), s["labels"])
            self.assertEqual(sum(p["k"] for p in s["points"]), sum(f["passed"] for f in fb), s["labels"])

    def test_timeseries_match_the_python_readout(self):
        ws = self.ws
        days = lambda xs: sorted(set(xs))  # noqa: E731
        got = get("/timeseries?metric=monitor_fires&group_by=monitor&after=2026-11-30T00:00:00Z&before=2026-12-07T23:59:59Z")
        self.assertEqual(got["days"][0], "2026-11-30")
        self.assertEqual(len(got["days"]), 8)
        for s in got["series"]:
            want = Counter(a["fired_at"][:10] for a in ws["alerts"] if a["monitor"] == s["labels"]["monitor"])
            self.assertEqual({p["day"]: p["n"] for p in s["points"] if p["n"]}, dict(want))
        self.assertEqual(sum(p["n"] for s in got["series"] for p in s["points"]), len(ws["alerts"]))
        got = get("/timeseries?metric=evaluator_pass_rate&group_by=evaluator_version")
        self.assertEqual(got["days"], [x for x in got["days"]])
        step = {sp["id"]: sp["start"][:10] for sp in ws["spans"]}  # a grade counts on the day of the step it graded
        for s in got["series"]:
            fb = [f for f in ws["feedback"] if f["evaluator"] == s["labels"]["evaluator"] and f["version"] == s["labels"]["version"]]
            for p in s["points"]:
                mine = [f for f in fb if step[f["span_id"]] == p["day"]]
                self.assertEqual((p["n"], p["k"]), (len(mine), sum(f["passed"] for f in mine)))
                self.assertEqual(p["value"], round(p["k"] / p["n"], 3) if p["n"] else None)
        self.assertEqual(got["days"][0], days(step[f["span_id"]] for f in ws["feedback"])[0])
        got = get("/timeseries?metric=traces_started&group_by=rating&project=reinvent-2026")
        for s in got["series"]:
            want = Counter(t["start"][:10] for t in ws["traces"] if t["project"] == "reinvent-2026" and t["rating"] == s["labels"]["rating"])
            self.assertEqual({p["day"]: p["n"] for p in s["points"] if p["n"]}, dict(want))
        flat = get("/timeseries?metric=traces_started")
        self.assertEqual(len(flat["series"]), 1)
        self.assertEqual(sum(p["n"] for p in flat["series"][0]["points"]), len(ws["traces"]))
        for q in ("metric=nope", "", "metric=monitor_fires&group_by=rating", "metric=traces_started&interval=week",
                  "metric=traces_started&after=2026-12-05T00:00:00Z&before=2026-12-01T00:00:00Z",
                  "metric=traces_started&after=2020-01-01T00:00:00Z&before=2026-12-01T00:00:00Z"):
            self.assertEqual(call("GET", "/timeseries?" + q)[0], 400, q)

    def test_trace_tree_and_span(self):
        t = next(t for t in all_pages("/traces?evaluator_failing=any&alert=any"))
        d = get("/traces/" + t["id"])
        nodes, stack = [], [(d["root"], None)]
        while stack:
            n, parent = stack.pop()
            nodes.append(n)
            self.assertEqual(n["parent_id"], parent)
            stack += [(c, n["id"]) for c in n["children"]]
        self.assertEqual((len(nodes), d["truncated"]), (t["span_count"], False))
        self.assertTrue(any(n["feedback"] for n in nodes) and any(n["alerts"] for n in nodes))
        llm = next(n for n in nodes if n["run_type"] == "llm")
        s = get("/spans/" + llm["id"])
        self.assertEqual((s["id"], s["inputs"]["agent"] in ("research-agent", "ai-sdr", "account-scorer", "reply-triage")), (llm["id"], True))
        self.assertEqual(call("GET", "/traces/tr_0000000000000000")[0], 404)
        self.assertEqual(call("GET", "/spans/ev_nope")[0], 404)

    def test_evaluators_results_filters(self):
        evs = all_pages("/evaluators")
        for e in evs:
            self.assertEqual(get("/evaluators/" + e["name"])["runs"], e["runs"])
            self.assertEqual(sum(v["runs"] for v in e["versions"]), e["runs"])
            failing = all_pages(f"/evaluators/{e['name']}/results?passed=false")
            self.assertEqual(len(failing), e["runs"] - e["passed"])
            self.assertTrue(all(not f["passed"] and f["evaluator"] == e["name"] for f in failing))
        every = all_pages("/evaluators/persona_match/results")
        self.assertEqual(len(all_pages("/evaluators/persona_match/results?project=kubecon-2026&labelled=false")),
                         sum(1 for f in every if f["project"] == "kubecon-2026" and f["label"] is None))
        lo, hi = "2026-12-02T00:00:00Z", "2026-12-03T12:00:00Z"
        self.assertEqual(sorted(f["id"] for f in all_pages(f"/evaluators/persona_match/results?after={lo}&before={hi}")),
                         sorted(f["id"] for f in every if lo <= f["at"] <= hi))
        tid = every[0]["trace_id"]
        self.assertEqual(sorted(f["id"] for f in all_pages(f"/evaluators/persona_match/results?trace_id={tid}")),
                         sorted(f["id"] for f in every if f["trace_id"] == tid))
        self.assertEqual(call("GET", f"/evaluators/persona_match/results?after={hi}&before={lo}")[0], 400)
        self.assertEqual(call("GET", "/evaluators/nope")[0], 404)
        self.assertEqual(call("GET", "/evaluators/nope/results")[0], 404)

    def test_monitors_and_alerts(self):
        mons = all_pages("/monitors")
        alerts = all_pages("/alerts")
        self.assertEqual(sum(m["fired"] for m in mons), len(alerts))
        for m in mons:
            self.assertEqual(len(all_pages("/alerts?monitor=" + m["name"])), m["fired"])
        fired = [a["fired_at"] for a in alerts]
        self.assertEqual(fired, sorted(fired, reverse=True))
        self.assertEqual(len(all_pages("/alerts?project=reinvent-2026")), sum(a["project"] == "reinvent-2026" for a in alerts))
        lo, hi = "2026-12-03T00:00:00Z", "2026-12-05T00:00:00Z"
        self.assertEqual(len(all_pages(f"/alerts?after={lo}&before={hi}")), sum(lo <= a["fired_at"] <= hi for a in alerts))
        self.assertEqual(len(all_pages(f"/alerts?trace_id={alerts[0]['trace_id']}")), sum(a["trace_id"] == alerts[0]["trace_id"] for a in alerts))
        self.assertEqual(call("GET", f"/alerts?after={hi}&before={lo}")[0], 400)

    def test_datasets_and_experiments(self):
        # the old dataset fed a first-email speed replay (owner rejected the premise, 2026-12-07): gone
        self.assertEqual(all_pages("/datasets"), [])
        self.assertEqual(call("GET", "/datasets/kubecon-2026-leads/examples")[0], 404)
        exps = all_pages("/experiments")
        self.assertTrue(exps)
        for x in exps:
            self.assertEqual(get("/experiments/" + x["id"]), x)
            rows = all_pages(f"/experiments/{x['id']}/rows")
            self.assertEqual(len(rows), x["row_count"])
            for arm in ("acted", "ignored", "open"):
                mine = all_pages(f"/experiments/{x['id']}/rows?arm={arm}")
                self.assertTrue(all(r["arm"] == arm for r in mine))
                if arm != "open":
                    self.assertEqual((len(mine), sum(r["meeting"] for r in mine)), (x["summary"][arm]["n"], x["summary"][arm]["meetings"]), (x["id"], arm))
            st, inc = call("GET", "/incidents/" + urllib.parse.quote(x["incident"] or "none:none"))
            if st == 200:  # a monitor that never fired has no incident to link
                self.assertEqual(inc["experiment"], x["id"])
        self.assertEqual(call("GET", "/experiments/ex_nope")[0], 404)
        self.assertEqual(call("GET", "/experiments/ex_nope/rows")[0], 404)
        self.assertEqual(call("GET", f"/experiments/{exps[0]['id']}/rows?arm=maybe")[0], 400)

    def test_unknown_path_and_method(self):
        self.assertEqual(call("GET", "/nope")[0], 404)
        self.assertEqual(call("DELETE", "/traces")[0], 405)
        self.assertEqual(call("GET", "/v1/traces", full=True)[0], 404)


class CA_Calibration(unittest.TestCase):
    """Loop 1 (briefs/judge-calibration-loop.md): the Worker's calibration loop decides what the Python engine decides."""

    @classmethod
    def setUpClass(cls):
        rows = [json.loads(x) for x in (generate.OUT / "log.jsonl").read_text(encoding="utf-8").splitlines() if x.strip()]
        keep = lambda r: r.get("layer") != "calibration" and not (  # noqa: E731
            r.get("layer") == "eval" and r["decided_by"]["name"] == "reply_classified" and r["decided_by"]["version"] != "1")
        cls.pre = [r for r in rows if keep(r)]
        path = S["persist"].parent / f"cal-{S['port']}.jsonl"
        path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in cls.pre), encoding="utf-8")
        put_settings("cal", grading="off", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        load.load(S["base"], "cal", TOKENS["cal"], log=path)
        path.unlink()
        put_settings("cal", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        scheduled()
        cls.want = calibrate.run(cls.pre, Stub(), NOW, {})

    def test_a_the_worker_promotes_what_python_promotes(self):
        got = [r for r in read_log("cal") if r["kind"] == "decision" and r["layer"] == "calibration"]
        strip = lambda r: {k: v for k, v in r.items() if k not in ("observed_at", "content_hash")}  # noqa: E731
        self.assertEqual([r["name"] for r in self.want], ["reply_classified"])
        self.assertEqual([strip(r) for r in got], [strip(r) for r in self.want])
        self.assertTrue(got[0]["promoted"])

    def test_b_a_second_run_adds_nothing_and_the_new_version_goes_live(self):
        n = len(read_log("cal"))
        scheduled()  # notices version 2 and queues the backfill; its results fire 10 minutes after it went live
        settle("cal")
        log = read_log("cal")
        self.assertEqual(sum(r["kind"] == "decision" and r["layer"] == "calibration" for r in log), 1, "the same labels never calibrate twice")
        self.assertTrue(all(r["decided_at"] <= CLOCK for r in log[n:] if r["kind"] == "decision"))
        e = get("/evaluators/reply_classified", "cal")
        self.assertEqual(e["version"], "2")
        self.assertEqual(e["calibration"], calibrate.summary(self.want[0]))


class C_Writes(unittest.TestCase):
    def test_label_is_idempotent_on_its_key(self):
        q = get("/annotation-queues")["items"][0]
        item = get(f"/annotation-queues/{q['name']}/items?status=pending&page_size=1")["items"][0]
        n0 = sum(get("/meta")["log_rows"].values())
        key = {"Idempotency-Key": "test-label-" + item["id"]}
        body = {"right": False, "by": "contract-test", "note": "judge missed the paraphrase"}
        st1, a = call("POST", f"/feedback/{item['id']}/label", body, key)
        st2, b = call("POST", f"/feedback/{item['id']}/label", body, key)
        self.assertEqual((st1, st2, a["created"], b["created"], a["outcome_id"]), (201, 200, True, False, b["outcome_id"]))
        self.assertEqual(sum(get("/meta")["log_rows"].values()), n0 + 1)
        self.assertEqual(a["feedback"]["label"]["right"], False)
        q2 = get("/annotation-queues")["items"][0]
        self.assertEqual((q2["pending"], q2["labelled"]), (q["pending"] - 1, q["labelled"] + 1))
        self.assertEqual(call("POST", f"/feedback/{item['id']}/label", dict(body, right=True), key)[0], 409)
        self.assertEqual(call("POST", f"/feedback/{item['id']}/label", body)[0], 400)
        self.assertEqual(call("POST", f"/feedback/{item['id']}/label", dict(body, extra=1), {"Idempotency-Key": "x2"})[0], 400)
        self.assertEqual(call("POST", "/feedback/dc_00000000000000000000/label", body, {"Idempotency-Key": "x3"})[0], 404)
        self.assertEqual(sum(get("/meta")["log_rows"].values()), n0 + 1)
        self.assertEqual(call("GET", "/annotation-queues/nope/items")[0], 404)
        self.assertEqual(len(all_pages(f"/annotation-queues/{q['name']}/items")), q["item_count"])

    def test_same_key_label_race_is_never_500(self):
        items = get("/annotation-queues/judge-review/items?status=pending&page_size=2")["items"]
        n0 = sum(get("/meta")["log_rows"].values())
        same = {"right": True, "by": "race", "note": None}
        with ThreadPoolExecutor(8) as ex:  # same key, same body: one 201, the rest replays
            sts = list(ex.map(lambda _: call("POST", f"/feedback/{items[0]['id']}/label", same, {"Idempotency-Key": "race-1"})[0], range(8)))
        self.assertEqual(sorted(sts), [200] * 7 + [201], sts)
        with ThreadPoolExecutor(8) as ex:  # same key, different bodies: one wins, the others 409
            sts = list(ex.map(lambda i: call("POST", f"/feedback/{items[1]['id']}/label", dict(same, note=f"n{i}"), {"Idempotency-Key": "race-2"})[0], range(8)))
        self.assertEqual(sorted(sts), [201] + [409] * 7, sts)
        self.assertEqual(sum(get("/meta")["log_rows"].values()), n0 + 2)

    def test_playground_runs_with_her_key_and_never_keeps_it(self):
        before = all_pages("/playground/runs")
        lead = get("/traces?alert=hot_no_reply_48h&page_size=1")["items"][0]["id"]
        mock = S["mock_url"]
        st, stub = call("POST", "/playground/runs", {"trace_id": lead, "prompt_version": "v2", "provider": "stub",
                                                     "model": "stub"}, {"X-Provider-Key": KEYS[0]})
        self.assertEqual((st, stub["run"]["status"], stub["run"]["lead_trace_id"]), (201, "ok", lead))
        self.assertIn("At the booth you said", stub["run"]["output"])
        st, live = call("POST", "/playground/runs", {"trace_id": lead, "prompt_version": "v1", "provider": "openai-compatible",
                                                     "model": "llama-3.3-70b", "base_url": mock + "/v1/"}, {"X-Provider-Key": KEYS[1]})
        self.assertEqual((st, live["run"]["status"], live["run"]["output"].startswith("Hi Mock")), (201, "ok", True))
        self.assertEqual(Mock.seen[-1]["auth"], "Bearer " + KEYS[1])
        self.assertEqual(live["run"]["byok"], {"provider": "openai-compatible", "model": "llama-3.3-70b", "base_url": mock + "/v1"})
        st, err = call("POST", "/playground/runs", {"trace_id": lead, "prompt_version": "v1", "provider": "openai-compatible",
                                                    "model": "m", "base_url": mock + "/bad/v1"}, {"X-Provider-Key": KEYS[2]})
        self.assertEqual((st, err["run"]["status"], err["run"]["error"]), (201, "error", "provider returned HTTP 401"))
        for body, hdr in [({"trace_id": lead, "prompt_version": "v1", "provider": "anthropic", "model": "claude"}, {}),
                          ({"trace_id": lead, "prompt_version": "v1", "provider": "openai", "model": "x", "api_key": KEYS[0]}, {}),
                          ({"trace_id": lead, "prompt_version": "v9", "provider": "stub", "model": "x"}, {}),
                          ({"trace_id": lead, "prompt_version": "v1", "provider": "openai-compatible", "model": "x"}, {"X-Provider-Key": "k"})]:
            self.assertEqual(call("POST", "/playground/runs", body, hdr)[0], 400, body)
        self.assertEqual(call("POST", "/playground/runs", {"trace_id": "tr_0000000000000000", "prompt_version": "v1",
                                                           "provider": "stub", "model": "x"})[0], 404)
        after = all_pages("/playground/runs")
        self.assertEqual(len(after), len(before) + 3)
        self.assertEqual(after[0]["id"], err["run"]["id"])  # newest first
        self.assertEqual(shape_b_validate(read_log()), [])

    def test_byok_base_url_is_https_on_an_allowed_host_with_nothing_else(self):
        lead = get("/traces?alert=hot_no_reply_48h&page_size=1")["items"][0]["id"]
        run = lambda url: call("POST", "/playground/runs", {"trace_id": lead, "prompt_version": "v1", "provider": "openai-compatible",  # noqa: E731
                                                            "model": "m", "base_url": url}, {"X-Provider-Key": "k-not-a-real-key"})
        n = len(Mock.seen)
        for url in ("http://api.openai.com/v1", "https://user:pw@api.openai.com/v1", "https://api.openai.com/v1?key=x",
                    "https://api.openai.com/v1#frag", "https://evil.example/v1", "ftp://api.openai.com/v1", "not a url",
                    f"{S['mock_url']}/v1?x=1", f"http://u:p@127.0.0.1:{S['mock'].server_address[1]}/v1"):
            self.assertEqual(run(url)[0], 400, url)
        self.assertEqual(len(Mock.seen), n, "a rejected base_url reached a provider")
        self.assertEqual(call("PUT", "/settings", {"grading": "off", "judge": None, "allowed_hosts": ["Bad Host"], "evaluators": {}})[0], 400)
        put_settings("sample", grading="off", allowed_hosts=["llm.internal.example"])
        st, out = run("https://llm.internal.example/v1/")  # now allowed; the host does not resolve, so the run is an error
        self.assertEqual((st, out["run"]["byok"]["base_url"], out["run"]["status"]), (201, "https://llm.internal.example/v1", "error"))
        put_settings("sample", grading="off")
        self.assertEqual(get("/settings")["allowed_hosts"], [])

    def test_playground_idempotency_key_and_ids_never_collide(self):
        lead = get("/traces?alert=hot_no_reply_48h&page_size=1")["items"][0]["id"]
        body = {"trace_id": lead, "prompt_version": "v2", "provider": "stub", "model": "stub"}
        a = call("POST", "/playground/runs", body, {"Idempotency-Key": "pg-1"})
        b = call("POST", "/playground/runs", body, {"Idempotency-Key": "pg-1"})
        self.assertEqual((a[0], b[0], b[1]["created"], a[1]["run"]["id"]), (201, 200, False, b[1]["run"]["id"]))
        self.assertEqual(call("POST", "/playground/runs", dict(body, prompt_version="v1"), {"Idempotency-Key": "pg-1"})[0], 409)
        with ThreadPoolExecutor(6) as ex:  # same lead, same second (the clock is fixed): six distinct runs
            outs = list(ex.map(lambda _: call("POST", "/playground/runs", body), range(6)))
        self.assertEqual([o[0] for o in outs], [201] * 6)
        self.assertEqual(len({o[1]["run"]["id"] for o in outs}), 6)

    def test_ingest_idempotency_key(self):
        rows = read_log()[:3]
        h = {"Idempotency-Key": "batch-7"}
        st1, a = call("POST", "/ingest", {"rows": rows}, h)
        st2, b = call("POST", "/ingest", {"rows": rows}, h)
        self.assertEqual((st1, st2, a["replayed"], b["replayed"], b["duplicates"]), (200, 200, False, True, a["duplicates"]))
        self.assertEqual(call("POST", "/ingest", {"rows": rows[:2]}, h)[0], 409)

    def test_zz_no_key_in_any_stored_row_or_log_line(self):
        self.assertTrue(Mock.seen, "the live-provider run did not happen")
        texts = {"log rows": json.dumps(read_log()) + json.dumps(read_log("other")) + json.dumps(read_log("cap")), "dev log": S["devlog"].read_text(encoding="utf-8", errors="replace")}
        for p in S["persist"].rglob("*"):
            if p.is_file():
                texts[str(p.name)] = p.read_bytes().decode("latin-1")
        for name, t in texts.items():
            for k in KEYS + list(TOKENS.values()):
                self.assertNotIn(k, t, f"a key or token found in {name}")
            self.assertIsNone(re.search(r"sk-(test|live|ant)-[A-Za-z0-9]{8,}", t), name)


class D_Parity(unittest.TestCase):
    """Every number the views show equals the Python readout of the same log (fetched back through .../log)."""

    @classmethod
    def setUpClass(cls):
        cls.log, cls.ws = python_readout()

    def test_projects(self):
        self.assertIsNone(approx(all_pages("/projects"), self.ws["projects"]))

    def test_evaluators(self):
        api = all_pages("/evaluators")
        self.assertIsNone(approx([{k: v for k, v in e.items() if k != "versions"} for e in api], self.ws["evaluators"]))

    def test_monitors_and_alerts(self):
        self.assertIsNone(approx(all_pages("/monitors"), self.ws["monitors"]))
        key = lambda a: a["id"]  # noqa: E731
        self.assertIsNone(approx(sorted(all_pages("/alerts"), key=key), sorted(self.ws["alerts"], key=key)))

    def test_feedback(self):
        api = [f for e in self.ws["evaluators"] for f in all_pages(f"/evaluators/{e['name']}/results")]
        key = lambda f: f["id"]  # noqa: E731
        self.assertIsNone(approx(sorted(api, key=key), sorted(self.ws["feedback"], key=key)))

    def test_traces_stages_outcomes_and_every_span(self):
        api = sorted(all_pages("/traces"), key=lambda t: t["id"])
        fb, al = self.ws["feedback"], self.ws["alerts"]
        want = sorted(({**t, "alert_count": sum(a["trace_id"] == t["id"] for a in al),
                        "monitors": sorted({a["monitor"] for a in al if a["trace_id"] == t["id"]}),
                        "failing_evaluators": sorted({f["evaluator"] for f in fb if f["trace_id"] == t["id"] and not f["passed"]})}
                       for t in self.ws["traces"]), key=lambda t: t["id"])
        self.assertIsNone(approx(api, want))
        got = []
        for t in api:
            stack = [get("/traces/" + t["id"])["root"]]
            while stack:
                n = stack.pop()
                stack += n["children"]
                got.append({k: v for k, v in n.items() if k not in ("children", "feedback", "alerts")})
        spans = [{k: v for k, v in s.items() if k != "feedback"} for s in self.ws["spans"]]
        self.assertIsNone(approx(sorted(got, key=lambda s: s["id"]), sorted(spans, key=lambda s: s["id"])))

    def test_deal_and_account_traces_and_their_spans(self):
        api = sorted(all_pages("/traces?kind=deal,account"), key=lambda t: t["id"])
        fb, al = self.ws["feedback"], self.ws["alerts"]
        shown = {}
        for sp in self.ws["rollup_spans"]:
            shown.setdefault(sp["trace_id"], set()).add(sp.get("event_id"))
        want = sorted(({**t, "alert_count": sum(a["span_id"] in shown[t["id"]] for a in al),
                        "monitors": sorted({a["monitor"] for a in al if a["span_id"] in shown[t["id"]]}),
                        "failing_evaluators": sorted({f["evaluator"] for f in fb if f["span_id"] in shown[t["id"]] and not f["passed"]})}
                       for t in self.ws["rollups"]), key=lambda t: t["id"])
        self.assertEqual(Counter(t["kind"] for t in api), Counter(t["kind"] for t in self.ws["rollups"]))
        self.assertIsNone(approx(api, want))
        self.assertTrue(any(t["alert_count"] for t in api), "rollups carry the alerts of the events they show")
        got = []
        for t in api:
            stack = [get("/traces/" + t["id"])["root"]]
            while stack:
                n = stack.pop()
                stack += n["children"]
                got.append({**{k: v for k, v in n.items() if k not in ("children", "alerts")}, "feedback": [f["id"] for f in n["feedback"]]})
        self.assertIsNone(approx(sorted(got, key=lambda s: s["id"]), sorted(self.ws["rollup_spans"], key=lambda s: s["id"])))
        self.assertTrue(any(s["feedback"] for s in got), "a rollup span shows its event's grades")
        lead_ids = {s["id"] for s in self.ws["spans"]}
        self.assertFalse(lead_ids & {s["id"] for s in got}, "rollup spans have their own ids")
        sp = next(s for s in got if s.get("event_id") in lead_ids and s["feedback"])
        one = get("/spans/" + sp["id"])
        self.assertEqual([f["id"] for f in one["feedback"]], sp["feedback"])

    def test_experiment_dataset_playground_queue(self):
        want = self.ws["experiments"]
        self.assertIsNone(approx(all_pages("/experiments"), [{k: v for k, v in x.items() if k != "rows"} for x in want]))
        for x in want:
            self.assertIsNone(approx(all_pages(f"/experiments/{x['id']}/rows"), x["rows"]), x["id"])
        self.assertEqual(all_pages("/datasets"), self.ws["datasets"])
        drop = ("status", "error", "latency_ms")
        api_pg = sorted(({k: v for k, v in r.items() if k not in drop} for r in all_pages("/playground/runs")), key=lambda r: r["id"])
        self.assertIsNone(approx(api_pg, sorted(self.ws["playground"], key=lambda r: r["id"])))
        q, wq = get("/annotation-queues")["items"][0], self.ws["annotation_queues"][0]
        self.assertEqual((q["pending"], q["labelled"], q["item_count"]), (wq["pending"], wq["labelled"], len(wq["items"])))
        self.assertEqual(get("/meta")["log_rows"], self.ws["meta"]["log_rows"])


class E_AuthAndWorkspaces(unittest.TestCase):
    def test_every_request_needs_this_workspaces_token(self):
        self.assertEqual(call("GET", "/traces", token="")[0], 401)
        self.assertEqual(call("GET", "/traces", token="tok-wrong")[0], 401)
        self.assertEqual(call("GET", "/traces", token=TOKENS["other"])[0], 401, "another workspace's token")
        self.assertEqual(call("GET", "/v1/workspaces/nobody/meta", full=True, token=TOKENS["sample"])[0], 401)
        self.assertEqual(call("GET", "/v1/workspaces/nobody/meta", full=True, token="")[0], 401)

    def test_a_public_workspace_is_read_only_without_a_token(self):
        self.assertEqual(call("GET", "/meta", ws="live", token="")[0], 200, "a public demo reads with no token")
        self.assertEqual(call("POST", "/ingest", {"rows": []}, ws="live", token="")[0], 401, "but never writes")
        self.assertEqual(call("GET", "/meta", ws="live", token="tok-wrong")[0], 401, "a sent token is still checked")
        self.assertEqual(call("GET", "/meta", token="")[0], 401, "a workspace not listed stays private")

    def test_only_the_sample_carries_the_samples_limits(self):
        self.assertEqual((get("/meta")["is_sample"], get("/meta")["limits"][0][:11]), (True, "Sample data"))
        m = get("/meta", "agent")
        self.assertEqual((m["is_sample"], m["limits"], m["sample_now"]), (False, [], None), "her own workspace is not the demo")

    def test_workspaces_do_not_see_each_other(self):
        sample = {t["id"] for t in all_pages("/traces")}
        live = {t["id"] for t in all_pages("/traces", ws="live")}
        self.assertEqual(len(sample), len(live))
        self.assertFalse(sample & live, "trace ids are keyed per workspace: the same lead gets a different id")
        self.assertEqual(call("GET", "/traces/" + next(iter(sample)), ws="live")[0], 404)
        self.assertEqual(get("/meta", "live")["log_rows"].get("outcome"), None)

    def test_cors_answers_only_configured_origins(self):
        def pre(origin):
            req = urllib.request.Request(S["base"] + "/v1/workspaces/sample/traces", method="OPTIONS",
                                         headers={"origin": origin, "access-control-request-method": "GET",
                                                  "access-control-request-headers": "authorization"})
            with urllib.request.urlopen(req) as r:
                return r.status, r.headers
        st, h = pre(ORIGIN)
        self.assertEqual((st, h["access-control-allow-origin"]), (204, ORIGIN))
        self.assertIn("authorization", h["access-control-allow-headers"])
        st, h = pre("https://evil.example")
        self.assertIsNone(h["access-control-allow-origin"])
        req = urllib.request.Request(S["base"] + "/v1/workspaces/sample/meta", headers={"origin": "https://evil.example",
                                                                                         "authorization": "Bearer " + TOKENS["sample"]})
        with urllib.request.urlopen(req) as r:
            self.assertIsNone(r.headers["access-control-allow-origin"])

    def test_trace_ids_are_keyed_hmacs_not_hashes_of_the_email(self):
        t = get("/traces?page_size=1")["items"][0]
        self.assertEqual(t["id"], traces.trace_id(t["project"], t["person"]))
        self.assertNotEqual(t["id"], "tr_" + sha(t["person"])[:16])


class F_IngestEdges(unittest.TestCase):
    """In workspace `other`: rows a real connector can send that broke the first version, and write races."""

    @classmethod
    def setUpClass(cls):
        put_settings("other", grading="off")
        evs = sample_events()
        cls.person = next(e["person_key"] for e in evs if e["event_name"] == "badge_scan" and e["fields"]["rating"] == "Hot")
        cls.mine = [e for e in evs if e["person_key"] == cls.person]
        st, out = call("POST", "/ingest", {"rows": cls.mine}, ws="other")
        assert st == 200 and out["added"] == len(cls.mine), out

    def test_a_row_with_no_time_does_not_poison_the_store(self):
        last = max(e["observed_at"] for e in read_log("other"))
        timeless = clone_event(next(e for e in self.mine if e["event_name"] == "crm"), occurred_at=None,
                               occurred_at_precision="none", observed_at=last)
        st, out = call("POST", "/ingest", {"rows": [timeless]}, ws="other")
        self.assertEqual((st, out["added"]), (200, 1), out)
        later = clone_event(next(e for e in self.mine if e["event_name"] == "crm"), observed_at=last)
        st, out = call("POST", "/ingest", {"rows": [later]}, ws="other")  # the store still takes rows after it
        self.assertEqual((st, out["added"]), (200, 1), out)
        t = next(t for t in all_pages("/traces", ws="other") if t["person"] == self.person)
        d = get("/traces/" + t["id"], "other")
        node = next(n for n in d["root"]["children"] if n["id"] == timeless["id"])
        self.assertEqual((node["start"], node["time_from"]), (last, "observed_at"))
        self.assertEqual(get("/spans/" + later["id"], "other")["time_from"], "occurred_at")
        self.assertEqual(len(all_pages("/traces", ws="other")), len(get("/projects", "other")["items"]) and len(all_pages("/traces", ws="other")))
        _, py = python_readout("other")  # and the Python engine reads it the same way
        self.assertIsNone(approx(sorted(all_pages("/traces", ws="other"), key=lambda x: x["id"]),
                                 sorted(({**x, "alert_count": 0, "monitors": [], "failing_evaluators": []} for x in py["traces"]), key=lambda x: x["id"])))

    def test_events_with_no_person_land_in_an_unattributed_trace(self):
        last = max(e["observed_at"] for e in read_log("other"))
        seg = next(e for e in sample_events() if e["source"]["system"] == "segment")
        loose = [clone_event(seg, person_key=None, account_key=None, observed_at=last) for _ in range(2)]
        st, out = call("POST", "/ingest", {"rows": loose}, ws="other")
        self.assertEqual((st, out["added"]), (200, 2), out)
        un = [t for t in all_pages("/traces", ws="other") if t["person"] is None]
        self.assertEqual(len(un), 1)
        self.assertEqual((un[0]["name"], un[0]["span_count"]), ("Unattributed events", 3))
        tr = traces.trace_id(un[0]["project"], None).replace(traces.trace_id(un[0]["project"], None)[:3], "tr_")
        self.assertEqual(un[0]["id"][:3], tr[:3])

    def test_concurrent_identical_batches_append_once(self):
        last = max(e["observed_at"] for e in read_log("other"))
        rows = [clone_event(self.mine[0], observed_at=last) for _ in range(5)]
        n0 = sum(get("/meta", "other")["log_rows"].values())
        with ThreadPoolExecutor(6) as ex:
            outs = list(ex.map(lambda _: call("POST", "/ingest", {"rows": rows}, ws="other"), range(6)))
        self.assertEqual([o[0] for o in outs], [200] * 6, outs)
        self.assertEqual(sum(o[1]["added"] for o in outs), 5)
        self.assertEqual(sum(get("/meta", "other")["log_rows"].values()), n0 + 5)
        t = next(t for t in all_pages("/traces", ws="other") if t["person"] == self.person)
        self.assertEqual(get("/traces/" + t["id"], "other")["trace"]["span_count"], t["span_count"])  # count and rows agree

    def test_server_rows_are_stamped_after_a_future_client_row(self):
        future = clone_event(self.mine[0], observed_at="2026-12-08T00:00:00Z")  # a connector whose clock runs ahead of ours
        self.assertEqual(call("POST", "/ingest", {"rows": [future]}, ws="other")[0], 200)
        lead = next(t for t in all_pages("/traces", ws="other") if t["person"] == self.person)["id"]
        st, out = call("POST", "/playground/runs", {"trace_id": lead, "prompt_version": "v2", "provider": "stub", "model": "s"}, ws="other")
        self.assertEqual(st, 201, out)
        self.assertGreaterEqual(out["run"]["at"], "2026-12-08T00:00:00Z")
        self.assertEqual(shape_b_validate(read_log("other")), [])


class G_Grading(unittest.TestCase):
    """The Worker's graders and monitors (queue consumer + cron) against the Python engine, on the same events."""

    @classmethod
    def setUpClass(cls):
        events = sample_events()
        cls.want = {r["id"]: r for r in evaluators.evaluate(events, Stub()) + monitors.run(events)}
        cls.got = {r["id"]: r for r in read_log("live") if r["kind"] == "decision"}

    def test_worker_results_equal_the_python_engine(self):
        self.assertEqual(S["load_live"]["added"], S["load_live"]["sent"])
        self.assertEqual(set(self.got) - set(self.want), set(), "results the Python engine does not make")
        self.assertEqual(set(self.want) - set(self.got), set(), "results the Worker missed")
        strip = lambda r: {k: v for k, v in r.items() if k not in ("observed_at", "content_hash")}  # noqa: E731
        for i, w in self.want.items():
            self.assertIsNone(approx(strip(self.got[i]), strip(w)), i)
            self.assertGreaterEqual(self.got[i]["observed_at"], self.got[i]["decided_at"])
        self.assertEqual(Counter(r["layer"] for r in self.got.values()), Counter(r["layer"] for r in self.want.values()))

    def test_the_cron_is_what_fires_time_based_results(self):
        late = [r for r in self.got.values() if r["decided_at"] > max(e["observed_at"] for e in sample_events())]
        self.assertTrue(all(r["observed_at"] >= r["decided_at"] for r in late))
        n = len(read_log("live"))
        scheduled()
        settle("live")
        self.assertEqual(len(read_log("live")), n, "a second tick appended results again")

    def test_live_readout_equals_python_over_the_workers_own_results(self):
        log, ws = python_readout("live")
        self.assertIsNone(approx(all_pages("/evaluators", ws="live") and [{k: v for k, v in e.items() if k != "versions"}
                                                                          for e in all_pages("/evaluators", ws="live")], ws["evaluators"]))
        self.assertIsNone(approx(all_pages("/monitors", ws="live"), ws["monitors"]))

    def test_sample_rate_daily_cap_and_a_byok_judge(self):
        put_settings("cap", judge={"provider": "openai-compatible", "model": "judge-model", "base_url": S["mock_url"] + "/judge/v1"},
                     evaluators={"grounded_in_inputs": {"sample_rate": 0, "daily_cap": None},
                                 "persona_match": {"sample_rate": 1, "daily_cap": 1}})
        evs = sample_events()
        by_id = {e["id"]: e for e in evs}  # leads the engine judges with persona_match (after connect, an ok ai-sdr draft)
        people = list(dict.fromkeys(by_id[r["evidence"][0]]["person_key"] for r in evaluators.evaluate(evs, Stub())
                                    if r["decided_by"]["name"] == "persona_match"))[:3]
        self.assertEqual(len(people), 3)
        rows = [e for e in evs if e["person_key"] in people]
        n_seen = len(Mock.seen)
        st, out = call("POST", "/ingest", {"rows": rows}, ws="cap")
        self.assertEqual(st, 200, out)
        settle("cap")
        scheduled()
        settle("cap")
        res = lambda name: all_pages(f"/evaluators/{name}/results", ws="cap")  # noqa: E731
        self.assertEqual(res("grounded_in_inputs"), [], "sample_rate 0 runs nothing")
        pm = res("persona_match")
        self.assertEqual(len(pm), 1, "daily cap 1")
        self.assertEqual((pm[0]["judge"]["provider"], pm[0]["judge"]["model"], pm[0]["rationale"]),
                         ("openai-compatible", "judge-model", "mock judge: draft names no role"))
        calls = Mock.seen[n_seen:]
        self.assertTrue(calls and all(c["auth"] == "Bearer " + KEYS[3] and c["path"] == "/judge/v1/chat/completions" for c in calls))
        put_settings("cap", grading="off")


def raw(method, path, body=None, headers=None, ws="byo", token=None):
    """A request outside call()'s contract check (MCP bodies, a 202 with no body). -> (status, headers, text)."""
    data = json.dumps(body).encode() if body is not None else None
    h = {"content-type": "application/json", "accept": "application/json, text/event-stream",
         "authorization": "Bearer " + (TOKENS[ws] if token is None else token), **(headers or {})}
    req = urllib.request.Request(S["base"] + f"/v1/workspaces/{ws}{path}", data, h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return r.status, r.headers, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode()


MODERN = "2026-07-28"
META = {"io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": {"name": "contract-test", "version": "1"},
        "io.modelcontextprotocol/clientCapabilities": {}}


def rpc(method, params=None, id=1, modern=True, headers=None, legacy="2025-11-25", ws="byo"):
    """One MCP request as a client of that era sends it. -> (status, parsed body)."""
    params = dict(params or {})
    if modern:
        params["_meta"] = META
        h = {"MCP-Protocol-Version": MODERN, "Mcp-Method": method, **({"Mcp-Name": params["name"]} if method == "tools/call" else {})}
    else:
        h = {"MCP-Protocol-Version": legacy}
    st, _, text = raw("POST", "/mcp", {"jsonrpc": "2.0", "id": id, "method": method, "params": params}, {**h, **(headers or {})}, ws=ws)
    return st, json.loads(text)


def tool(name, args, **kw):
    st, out = rpc("tools/call", {"name": name, "arguments": args}, **kw)
    assert st == 200 and "result" in out, (name, st, out)
    return out["result"]


EMAIL_SENT = {"event_name": "email", "where": [{"field": "fields.action", "op": "eq", "value": "sent"}]}
ORG_RULE = {"kind": "rule", "applies_to": EMAIL_SENT, "mode": "all", "checks": [{"field": "fields.text", "op": "contains", "value": "your org"}]}
SDR_JUDGE = {"kind": "llm_judge", "applies_to": {"event_name": "llm", "where": [{"field": "fields.agent", "op": "eq", "value": "ai-sdr"}]},
             "prompt": "The draft must name a pain from our ICP doc.", "rubric": "Pass if it names one ICP pain."}


def approve(body, key):
    return call("POST", "/evaluators", body, headers={"Idempotency-Key": key}, ws="byo")


class ZA_HubSpot(unittest.TestCase):
    """Runs after every other class but Z_Coverage: it moves the server clock once (to let grading come due).
    hub: her HubSpot end to end on a local mock of HubSpot's API: install, backfill, a live change by webhook that the
    Worker grades; hubs: the sample's HubSpot records, row for row equal to the Python connector."""
    STAGE_RULE = {"kind": "rule", "applies_to": {"event_name": "crm", "where": [{"field": "fields.action", "op": "eq", "value": "stage_changed"}]},
                  "mode": "all", "checks": [{"field": "fields.stage", "op": "len_gte", "value": 1}]}

    @classmethod
    def setUpClass(cls):
        put_settings("hub", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        st, out = call("POST", "/evaluators", {"name": "stage_recorded", "spec": cls.STAGE_RULE, "description": "A stage change names its stage",
                                               "by": "talia", "force": True}, headers={"Idempotency-Key": "k-stage-1"}, ws="hub")
        assert st == 201, out  # force: approved before HubSpot has sent any data, so it matches nothing yet

    def test_a_install_needs_an_allowed_return_and_signs_its_state(self):
        st = get("/connectors/hubspot", "hub")
        self.assertEqual((st["connected"], st["backfill"]), (False, None))
        self.assertEqual(call("POST", "/connectors/hubspot/install", {"return_to": "https://evil.example/x"}, ws="hub")[0], 400)
        self.assertEqual(call("POST", "/connectors/hubspot/install", {"other": 1}, ws="hub")[0], 400)
        st, out = call("POST", "/connectors/hubspot/backfill", ws="hub")
        self.assertEqual(st, 409, "no backfill before an install")
        self.assertIn("/connectors/hubspot/token", out["detail"], "a self-host has no OAuth app: point to the token path")
        st, out = call("POST", "/connectors/hubspot/install", {"return_to": ORIGIN + "/settings"}, ws="hub")
        self.assertEqual(st, 200, out)
        u = urllib.parse.urlparse(out["authorize_url"])
        q = dict(urllib.parse.parse_qsl(u.query))
        self.assertEqual((u.netloc, u.path, q["client_id"], q["redirect_uri"]), ("app.hubspot.com", "/oauth/authorize", HS_CLIENT_ID,
                                                                                S["hub_env"]["HUBSPOT_REDIRECT_URI"]))
        self.assertEqual(q["scope"].split(), ["oauth", "crm.objects.contacts.read", "crm.objects.deals.read", "crm.objects.owners.read", "sales-email-read"])
        self.assertFalse([x for x in q["scope"].split() if "write" in x], "read-only scopes only")
        ZA_HubSpot.state = q["state"]
        # no bearer token on the callback: the signed state is the proof; a forged or swapped one is refused
        payload, sig = q["state"].split(".")
        forged = base64.urlsafe_b64encode(json.dumps({"ws": "sample", "return_to": None, "exp": 9e12}).encode()).decode().rstrip("=") + "." + sig
        for bad in (forged, payload + "." + sig[:-2] + "AA", "", "x.y"):
            st, out = call("GET", "/oauth/hubspot/callback?" + urllib.parse.urlencode({"state": bad, "code": f"code-{HUB}"}), token="", full=True)
            self.assertEqual(st, 400, (bad, out))
        st, _ = call("GET", "/oauth/hubspot/callback?" + urllib.parse.urlencode({"state": q["state"], "error": "access_denied"}), token="", full=True)
        self.assertEqual(st, 302)
        self.assertEqual(S["last_headers"]["location"], ORIGIN + "/settings?hubspot=error&reason=access_denied")
        self.assertFalse(get("/connectors/hubspot", "hub")["connected"])

    def test_b_callback_installs_and_the_backfill_equals_the_python_connector(self):
        st, _ = call("GET", "/oauth/hubspot/callback?" + urllib.parse.urlencode({"state": ZA_HubSpot.state, "code": f"code-{HUB}"}), token="", full=True)
        self.assertEqual(st, 302)
        self.assertEqual(S["last_headers"]["location"], ORIGIN + f"/settings?hubspot=connected&portal_id={HUB}")
        st, secs = hs_wait("hub", lambda x: x["backfill"] and x["backfill"]["phase"] == "done")
        self.assertEqual((st["connected"], st["portal_id"], st["backfill"]["errors"], st["backfill"]["skipped"]), (True, HUB, [], []), st)
        got = {r["id"]: r for r in hs_rows("hub")}
        want = {r["id"]: r for r in hs_expected(HUB, CLOCK)}
        self.assertEqual(set(got), set(want), "the Worker and the Python connector mapped different records")
        for i in want:
            self.assertEqual(got[i], want[i], i)
        self.assertEqual(st["backfill"]["rows_added"], len(want))
        self.assertEqual(shape_b_validate(read_log("hub")), [])
        writes = [x for x in HubSpotMock.seen if x[0] != "GET" and x[1] not in ("/oauth/v3/token", "/crm/v3/objects/companies/batch/read")]
        self.assertEqual(writes, [], "the connector only reads")
        # every lead with a HubSpot contact is a trace; the call notes and the canceled meeting are spans on them
        quarry = next(t for t in all_pages("/traces?q=quarry", ws="hub") if t["person"] == "lena@quarry.example")
        self.assertEqual(quarry["current_stage"], "deal")
        st, out = call("POST", "/connectors/hubspot/backfill", ws="hub")
        self.assertEqual(st, 202, out)
        st, _ = hs_wait("hub", lambda x: x["backfill"]["phase"] == "done")
        self.assertEqual((st["backfill"]["rows_added"], len(hs_rows("hub"))), (0, len(want)), "a second backfill adds nothing")

    def test_c_a_live_lifecycle_change_is_a_new_graded_span_within_a_minute(self):
        settle("hub")
        c = next(r for r in HubSpotMock.portals[HUB]["contacts"] if r["id"] == "501")
        at_ms = int(NOW.timestamp() * 1000) - 120_123  # two minutes before the server's fixed clock: a change she just made
        at = datetime.fromtimestamp(at_ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        c["properties"]["lifecyclestage"] = "salesqualifiedlead"
        c["propertiesWithHistory"]["lifecyclestage"].insert(0, {"value": "salesqualifiedlead", "timestamp": at, "sourceType": "CRM_UI",
                                                                "sourceId": "userId:9123", "sourceLabel": None, "updatedByUserId": 9123})
        ev = {"objectId": 501, "propertyName": "lifecyclestage", "propertyValue": "salesqualifiedlead", "changeSource": "CRM_UI", "eventId": 77,
              "subscriptionId": 1, "portalId": int(HUB), "appId": 1, "occurredAt": at_ms, "subscriptionType": "contact.propertyChange", "attemptNumber": 0}
        before = len(hs_rows("hub"))
        t0 = time.time()
        st, out = hs_webhook([ev, {**ev, "eventId": 78, "attemptNumber": 1}, {**ev, "portalId": 999}])  # a retry and a portal not here
        self.assertEqual((st, out), (204, None))
        ref = f"hubspot:contact:501:lifecyclestage:{at}:salesqualifiedlead"
        while time.time() - t0 < 60 and not any(r["source"]["source_ref"] == ref for r in hs_rows("hub")):
            time.sleep(0.5)
        new = [r for r in hs_rows("hub") if r["source"]["source_ref"] == ref]
        took = time.time() - t0
        self.assertEqual(len(new), 1, f"the change did not land once within 60 s ({took:.1f} s)")
        self.assertEqual(len(hs_rows("hub")), before + 1, "the retry and the duplicate added nothing")
        self.assertEqual((new[0]["fields"]["stage"], new[0]["occurred_at"], new[0]["person_key"]),
                         ("salesqualifiedlead", at[:19] + "Z", "priya.rao@northwind-labs.example"))
        self.assertIn(new[0]["id"], {r["id"] for r in hs_expected(HUB, CLOCK)}, "the live row is the row the Python connector makes")
        settle("hub")
        tr = next(t for t in all_pages("/traces?q=northwind", ws="hub") if t["person"] == "priya.rao@northwind-labs.example")
        spans, stack = [], [get(f"/traces/{tr['id']}", "hub")["root"]]
        while stack:
            n = stack.pop()
            spans.append(n)
            stack += n["children"]
        span = next((s for s in spans if s["id"] == new[0]["id"]), None)
        self.assertIsNotNone(span, "the change is not a span on her trace")
        # grade.ts: a result is due 10 minutes after its span was observed (LAG) and the 15-minute cron grades what came due.
        # The server's clock is fixed, so move it past that, run the cron, and put it back.
        due = d1("SELECT due_at FROM timers WHERE ws = 'hub' AND person = 'priya.rao@northwind-labs.example'").stdout
        self.assertIn("2026-12-07T09:40:00Z", due, "no grading scheduled for her lead")
        stop()
        start({"CLOCK": "2026-12-07T09:45:00Z"})
        try:
            scheduled()
            settle("hub")
            spans, stack = [], [get(f"/traces/{tr['id']}", "hub")["root"]]
            while stack:
                n = stack.pop()
                spans.append(n)
                stack += n["children"]
            res = [r for r in all_pages(f"/evaluators/stage_recorded/results?trace_id={tr['id']}", ws="hub") if r["span_id"] == new[0]["id"]]
        finally:
            stop()
            start()
        self.assertEqual([r["passed"] for r in res], [True], "the Worker did not grade the new span")
        self.assertIsNotNone(get("/connectors/hubspot", "hub")["last_webhook_at"])
        print(f"\n  hub: webhook -> span on her trace in {took:.1f} s (local queue); graded by the first cron 10 min later", file=sys.stderr)

    def test_d_webhook_signature_is_checked_before_anything(self):
        ev = [{"objectId": 504, "portalId": int(HUB), "subscriptionType": "contact.creation", "occurredAt": 1, "eventId": 1}]
        now = int(time.time() * 1000)
        for kw in ({"secret": "wrong"}, {"stamp": now - 301_000}, {"stamp": now + 301_000}, {"body": json.dumps(ev) + " "}):
            self.assertEqual(hs_webhook(ev, **kw)[0], 401, kw)
        st, _ = call("POST", "/webhooks/hubspot", raw=json.dumps(ev).encode(), token="", full=True)
        self.assertEqual(st, 401, "no signature")
        self.assertEqual(call("GET", "/webhooks/hubspot", token="", full=True)[0], 405)

    def test_e_an_expired_token_is_refreshed_before_the_read(self):
        r = d1(f"UPDATE hubspot_installs SET expires_at = '2000-01-01T00:00:00Z' WHERE ws = 'hub'")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        d = next(x for x in HubSpotMock.portals[HUB]["deals"] if x["id"] == "701")
        d["propertiesWithHistory"]["dealstage"].insert(0, {"value": "closedwon", "timestamp": "2026-12-07T09:00:00.000Z", "sourceType": "CRM_UI"})
        grants = len([x for x in HubSpotMock.seen if x[2] == "refresh_token"])
        st, _ = hs_webhook([{"objectId": 701, "portalId": int(HUB), "subscriptionType": "deal.propertyChange", "propertyName": "dealstage",
                             "propertyValue": "closedwon", "occurredAt": 1, "eventId": 5}])
        self.assertEqual(st, 204)
        ref = "hubspot:deal:701:dealstage:2026-12-07T09:00:00.000Z:closedwon"
        t = time.time()
        while time.time() - t < 60 and not any(r["source"]["source_ref"] == ref for r in hs_rows("hub")):
            time.sleep(0.5)
        self.assertTrue(any(r["source"]["source_ref"] == ref for r in hs_rows("hub")))
        self.assertEqual(len([x for x in HubSpotMock.seen if x[2] == "refresh_token"]), grants + 1)
        self.assertTrue(get("/connectors/hubspot", "hub")["connected"])

    def test_f_the_samples_hubspot_records_map_row_for_row(self):
        st, out = call("POST", "/connectors/hubspot/install", ws="hubs")
        state = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(out["authorize_url"]).query))["state"]
        st, out = call("GET", "/oauth/hubspot/callback?" + urllib.parse.urlencode({"state": state, "code": f"code-{HUB}"}), token="", full=True)
        self.assertEqual(st, 409, "one portal feeds one workspace")
        st, out = call("GET", "/oauth/hubspot/callback?" + urllib.parse.urlencode({"state": state, "code": f"code-{HUBS}"}), token="", full=True)
        self.assertEqual((st, out), (200, {"connected": True, "portal_id": HUBS, "ws": "hubs", "backfill": "started"}))
        st, _ = hs_wait("hubs", lambda x: x["backfill"]["phase"] == "done", timeout=300)
        self.assertEqual(st["backfill"]["errors"], [])
        self.assertEqual(st["backfill"]["skipped"], [], st)
        got = {r["id"]: r for r in hs_rows("hubs")}
        want = {r["id"]: r for r in hs_expected(HUBS, CLOCK)}
        self.assertEqual(len(want), len(hubspot_conn.rows(generate.OUT / "raw")))
        self.assertEqual(set(got), set(want))
        self.assertEqual([i for i in want if got[i] != want[i]], [])
        sample_ids = {e["id"] for e in sample_events() if e["source"]["system"] == "hubspot"}
        self.assertEqual(set(got), sample_ids, "same records, same mapping, same ids as the sample's own HubSpot rows")

    def test_g_service_key_reads_the_recorded_live_portal(self):
        self.assertIsNone(get("/connectors/hubspot", "hubt")["mode"])
        self.assertEqual(call("POST", "/connectors/hubspot/token", {"token": "unknown-key-" + secrets.token_hex(8)}, ws="hubt")[0], 400)
        st, out = call("POST", "/connectors/hubspot/token", {"token": WRITE_TOKEN}, ws="hubt")
        self.assertEqual((st, out["title"]), (400, "Token can write"))
        self.assertEqual(call("POST", "/connectors/hubspot/token", {"token": SERVICE_KEY, "more": 1}, ws="hubt")[0], 400)
        st, out = call("POST", "/connectors/hubspot/token", {"token": SERVICE_KEY}, ws="hubt")
        self.assertEqual((st, out["mode"], out["portal_id"], out["backfill"]), (200, "token", HUBT, "started"), out)
        st, _ = hs_wait("hubt", lambda x: x["backfill"]["phase"] == "done", timeout=300)
        self.assertEqual((st["mode"], st["status"], st["backfill"]["errors"], st["backfill"]["skipped"]), ("token", "active", [], []), st)
        got, want = {r["id"]: r for r in hs_rows("hubt")}, {r["id"]: r for r in hs_expected(HUBT, CLOCK)}
        self.assertEqual(set(got), set(want), "recorded live responses: the Worker's rows are the Python connector's")
        self.assertEqual([i for i in want if got[i] != want[i]], [])
        self.assertTrue(any(r["fields"].get("action") == "deal_created" for r in got.values()))
        api = all_pages("/traces?kind=deal,account", ws="hubt")
        self.assertEqual(rollup_view(api), rollup_view(py_rollups("hubt")))
        deal = next(t for t in api if t["kind"] == "deal")
        self.assertEqual((deal["deal"]["stage"], deal["outcome"], deal["members"]), ("appointmentscheduled", "open", ["emailmaria@hubspot.com"]))
        lead = next(t for t in all_pages("/traces", ws="hubt") if t["person"] == "emailmaria@hubspot.com")
        self.assertEqual(lead["name"], "Maria Johnson (Sample Contact)", "a HubSpot-only lead is named from its contact")
        # HubSpot refusing the key later: the connection turns revoked, no refresh is tried
        del HubSpotMock.tokens[SERVICE_KEY]
        try:
            self.assertEqual(call("POST", "/connectors/hubspot/backfill", ws="hubt")[0], 202)
            hs_wait("hubt", lambda x: x["status"] == "revoked")
        finally:
            HubSpotMock.tokens[SERVICE_KEY] = HUBT

    def test_h_free_mail_leads_get_an_account_only_through_a_company(self):
        acc = all_pages("/traces?kind=account", ws="hub")
        by = {t["account"]: t for t in acc}
        self.assertFalse([k for k in by if k in traces.FREE_MAIL], "no account trace for a free-mail domain")
        self.assertEqual((by["hubspot-company:601"]["members"], by["hubspot-company:601"]["name"]), (["sam.okafor@gmail.com"], "Brightline Tools"))
        self.assertFalse([t for t in acc if "kim.lee@gmail.com" in t["members"]], "no company: no account trace")
        self.assertTrue([t for t in all_pages("/traces", ws="hub") if t["person"] == "kim.lee@gmail.com"], "the lead keeps its lead trace")
        self.assertEqual(rollup_view(all_pages("/traces?kind=deal,account", ws="hub")), rollup_view(py_rollups("hub")))

    def test_z_no_hubspot_secret_or_token_anywhere(self):
        secrets_ = [HS_SECRET, *HubSpotMock.tokens, *HubSpotMock.refresh]
        stored = "\n".join(json.dumps(r) for ws in ("hub", "hubs", "hubt") for r in read_log(ws))
        stored += json.dumps([get("/connectors/hubspot", ws) for ws in ("hub", "hubs", "hubt")])
        stored += Path(S["devlog"]).read_text(encoding="utf-8", errors="replace")
        r = d1("SELECT tokens FROM hubspot_installs")
        stored += r.stdout
        self.assertEqual([x for x in secrets_ if x in stored], [], "a HubSpot secret or token leaked")
        self.assertIn("tokens", r.stdout)


class W_AgentBridge(unittest.TestCase):
    """Her agent reads any CRM through its own connector and writes through MCP: ingest_schema, then ingest_rows."""

    @classmethod
    def setUpClass(cls):
        put_settings("agent", grading="off")
        cls.schema = tool("ingest_schema", {}, ws="agent")["structuredContent"]
        cls.rows = [e["row"] for e in cls.schema["examples"]]

    def log_rows(self):
        return sum(get("/meta", "agent")["log_rows"].values())

    def test_a_the_schema_examples_ingest_and_show_in_the_audit(self):
        self.assertEqual(self.schema, get("/ingest/schema", "agent"), "the MCP tool is the REST answer")
        self.assertEqual([e["name"] for e in self.schema["examples"]],
                         ["lead created", "email sent", "email replied", "meeting booked", "stage change", "deal", "deal won",
                          "send stats (aggregate)", "signal"])
        r = tool("ingest_rows", {"rows": self.rows}, ws="agent")
        self.assertFalse(r["isError"], r)
        self.assertEqual((r["structuredContent"]["added"], r["structuredContent"]["duplicates"]), (9, 0))
        lead = next(t for t in all_pages("/traces", ws="agent") if t["person"] == "jane@acme.io")
        self.assertEqual([x["stage"] for x in lead["stages"]], ["entered", "email", "reply", "meeting", "deal"], lead)
        ids = {r["id"] for r in read_log("agent") if r["event_name"] not in ("send_stats", "signal")}  # those feed /channels, not traces
        self.assertEqual(len(ids), 7)
        ch = get("/channels", "agent")
        self.assertEqual(next(c for c in ch["channels"] if c["channel"] == "outbound")["health"]["sent"], 190, "the send_stats example counts")
        self.assertEqual([x["signal_type"] for x in ch["signals"]], ["job_change"], "the signal example counts")
        self.assertEqual({n["id"] for n in get("/traces/" + lead["id"], "agent")["root"]["children"]} & ids, ids, "every row is a span")
        self.assertEqual(shape_b_validate(read_log("agent")), [], "the Python validator accepts the completed rows")

    def test_b_the_same_rows_again_add_nothing(self):
        n = self.log_rows()
        r = tool("ingest_rows", {"rows": self.rows}, ws="agent")
        self.assertFalse(r["isError"], r)
        self.assertEqual((r["structuredContent"]["added"], r["structuredContent"]["duplicates"]), (0, 9))
        self.assertEqual(self.log_rows(), n)

    def test_c_a_bad_row_is_rejected_with_its_reason(self):
        n, good = self.log_rows(), {**self.rows[1], "source_ref": "attio:email:9001"}
        bad = {**self.rows[1], "source_ref": "attio:email:9002", "fields": {"subject": "x", "text": "y"}}
        r = tool("ingest_rows", {"rows": [good, bad, {**good, "stage": "won"}]}, ws="agent")
        self.assertTrue(r["isError"])
        p = json.loads(r["content"][0]["text"])
        self.assertEqual(p["status"], 422)
        self.assertTrue(any(e.startswith("draft: rows[2]: unexpected field stage") for e in p["errors"]), p)
        r = tool("ingest_rows", {"rows": [good, bad]}, ws="agent")
        p = json.loads(r["content"][0]["text"])
        self.assertTrue(any("rows[1]" in e and "missing action" in e for e in p["errors"]), p)
        self.assertEqual(self.log_rows(), n, "all or nothing")
        self.assertFalse(tool("ingest_rows", {"rows": [good]}, ws="agent")["isError"], "fixed, it goes in")

    def test_d_a_call_is_capped_at_the_api_batch_limit(self):
        rows = [{**self.rows[1], "source_ref": f"attio:email:cap{i}"} for i in range(1001)]
        r = tool("ingest_rows", {"rows": rows}, ws="agent")
        self.assertEqual((r["isError"], json.loads(r["content"][0]["text"])["status"]), (True, 413))

    def test_f_deals_from_any_crm_count_and_equal_the_python_engine(self):
        """briefs/real-data-tryout.md bugs 1a/1b: draft deals carry amount, stage, owner team and count in pipeline and won $
        under their contact's channel; a lead with no source is unattributed, never inbound."""
        def row(ref, person, at, **f):
            unit = "contact" if f["action"] == "contact_created" else "state"
            return {"event_name": "crm", "system": "pipedrive", "source_ref": ref, "person_key": person, "unit": unit, "occurred_at": at,
                    "fields": {"text": f["action"], "stage": None, "by": None, "campaign": None, **f}}
        rows = [row("pd:person:1", "ann@paidco.io", "2026-11-20T10:00:00Z", action="contact_created", channel="paid"),
                row("pd:deal:7", "ann@paidco.io", "2026-11-21T10:00:00Z", action="deal_created", deal="7", amount=5000, currency="EUR",
                    stage="proposal", owner_team="East"),
                row("pd:deal:7:won", "ann@paidco.io", "2026-11-28T10:00:00Z", action="stage_changed", deal="7", stage="Won"),
                row("pd:person:2", "bo@nosource.io", "2026-11-20T10:00:00Z", action="contact_created"),
                row("pd:deal:8", "bo@nosource.io", "2026-11-22T10:00:00Z", action="deal_created", deal="8", amount=700, stage="closedlost",
                    lost_reason="budget")]
        r = tool("ingest_rows", {"rows": rows}, ws="agent")
        self.assertFalse(r["isError"], r)
        ch = {c["channel"]: c for c in get("/channels", "agent")["channels"]}
        o = ch["paid"]["outcome"]
        self.assertEqual((o["leads"], o["deals"], o["won"], o["pipeline_usd"], o["won_usd"], o["currencies"]), (1, 1, 1, 5000, 5000, ["EUR"]))
        o = ch["unattributed"]["outcome"]
        self.assertEqual((o["leads"], o["deals"], o["lost"], o["pipeline_usd"]), (1, 1, 1, 700))
        self.assertEqual(ch["unattributed"]["lost_reasons"], [{"reason": "budget", "n": 1, "usd": 700}])
        self.assertEqual(next(c for c in get("/channels", "agent")["channels"] if c["channel"] == "outbound")["outcome"]["won_usd"], 12000,
                         "the schema's own deal example is won")
        deal = next(t for t in all_pages("/traces?kind=deal", ws="agent") if t["deal"]["id"] == "pipedrive:7")
        self.assertEqual((deal["outcome"], deal["team"], deal["funnel"], deal["members"]), ("won", "East", "paid", ["ann@paidco.io"]))
        _, ws = python_readout("agent")
        self.assertIsNone(approx(get("/channels", "agent"), ws["channels"]))
        self.assertIsNone(approx(sorted(all_pages("/traces?kind=deal", ws="agent"), key=lambda t: t["id"]),
                                 sorted([{**t, "alert_count": 0, "monitors": [], "failing_evaluators": []}  # grading is off here
                                         for t in ws["rollups"] if t["kind"] == "deal"], key=lambda t: t["id"])))
        bysys = Counter(r["source"]["system"] for r in read_log("agent") if r["kind"] == "event")
        self.assertEqual(get("/meta", "agent")["rows_by_source"], dict(bysys), "each Sources tile's own row count")
        self.assertEqual(bysys["pipedrive"], 5)

    def test_g_an_event_list_keeps_hot_team_and_qualified_and_equals_the_python_engine(self):
        """briefs/aws-list-readiness.md: a re:Invent scan list plus her CRM's follow-up as drafts. Hot on any scan stays Hot,
        the contact's owner_team is the lead's team, and a lead stage_changed draft (no deal) counts in Lead health."""
        scan = lambda ref, who, at, rating: {"event_name": "badge_scan", "system": "reinvent", "source_ref": ref, "person_key": who,
                                             "unit": "scan", "occurred_at": at, "fields": {"person_name": "Ana Abara", "title": "CTO",
                                             "company": "Acorn", "employees": None, "rating": rating, "campaign": "reinvent-2026-booth"}}
        crm_row = lambda ref, who, at, **f: {"event_name": "crm", "system": "hubspot-export", "source_ref": ref, "person_key": who,
                                             "unit": "state", "occurred_at": at, "fields": {"text": f["action"], "stage": None, "by": None,
                                                                                            "campaign": None, **f}}
        rows = [scan("reinvent:lead:1", "ana@acorn.example", "2026-12-01T17:00:00Z", None),
                scan("reinvent:lead:2", "ana@acorn.example", "2026-12-02T18:00:00Z", "Hot"),
                crm_row("hx:contact:7", "ana@acorn.example", "2026-12-05T09:00:00Z", action="contact_created", owner_team="Jordan Pike"),
                crm_row("hx:contact:7:lifecyclestage:salesqualifiedlead", "ana@acorn.example", None, action="stage_changed", stage="salesqualifiedlead"),
                scan("reinvent:lead:3", "bo@birch.example", "2026-12-01T18:00:00Z", None),
                crm_row("hx:contact:8:leadstatus:unqualified", "bo@birch.example", None, action="stage_changed", stage="Unqualified")]
        r = tool("ingest_rows", {"rows": rows}, ws="agent")
        self.assertFalse(r["isError"], r)
        people = lambda q: {t["person"] for t in all_pages("/traces?channel=events&" + q, ws="agent")}
        self.assertEqual(people("qualified=yes"), {"ana@acorn.example"})
        self.assertEqual(people("qualified=unqualified"), {"bo@birch.example"})
        self.assertEqual(people("rating=Hot"), {"ana@acorn.example"})
        ana = next(t for t in all_pages("/traces?channel=events", ws="agent") if t["person"] == "ana@acorn.example")
        self.assertEqual((ana["rating"], ana["team"], ana["funnel"]), ("Hot", "Jordan Pike", "events"))
        _, ws = python_readout("agent")
        py = next(t for t in ws["traces"] if t["person"] == "ana@acorn.example")
        self.assertEqual((py["rating"], py["team"]), (ana["rating"], ana["team"]), "the Python engine agrees")

    def test_e_writes_need_the_token_and_the_public_demo_stays_read_only(self):
        body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "ingest_rows", "arguments": {"rows": self.rows}}}
        h = {"MCP-Protocol-Version": "2025-11-25", "accept": "application/json, text/event-stream"}
        self.assertEqual(call("POST", "/mcp", body, headers=h, ws="agent", token="")[0], 401)
        n = sum(get("/meta", "live")["log_rows"].values())
        self.assertEqual(call("POST", "/mcp", body, headers=h, ws="live", token="")[0], 401, "public demo, no token")
        self.assertEqual(call("POST", "/mcp", body, headers=h, ws="live", token=TOKENS["agent"])[0], 401, "another workspace's token")
        self.assertEqual(sum(get("/meta", "live")["log_rows"].values()), n)
        self.assertEqual(call("GET", "/ingest/schema", ws="live", token="")[0], 200, "reading the shape needs no token")


class X_BringYourOwnEvals(unittest.TestCase):
    """byo: her context docs, labelled use cases, drafted/previewed/approved evaluators, versions, the MCP face."""

    @classmethod
    def setUpClass(cls):
        evs = sample_events()
        by = {}
        for e in evs:
            if e["person_key"]:
                by.setdefault(e["person_key"], []).append(e)
        # old leads only (every result due before the fixed clock), each with a sent email and an AI SDR draft
        people = [p for p, v in by.items() if max(x["observed_at"] for x in v) < "2026-12-06"
                  and any(x["event_name"] == "email" and x["fields"].get("action") == "sent" for x in v)
                  and any(x["event_name"] == "llm" and x["fields"].get("agent") == "ai-sdr" for x in v)][:8]
        cls.rows = [e for e in evs if e["person_key"] in people]
        put_settings("byo", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        st, out = call("POST", "/ingest", {"rows": cls.rows}, ws="byo")
        assert st == 200, out
        settle("byo")
        scheduled()
        settle("byo")
        cls.sent = [e for e in cls.rows if e["event_name"] == "email" and e["fields"]["action"] == "sent"]

    def grade_all(self):
        settle("byo")
        scheduled()
        settle("byo")

    def test_a_context_docs_and_datasets(self):
        docs = [{"name": "icp", "text": "ICP: platform teams of 50+ engineers; pain: review noise, agent cost."}, {"name": "pricing", "text": "Per seat."}]
        st, out = call("PUT", "/context-docs", {"docs": docs}, ws="byo")
        self.assertEqual(st, 200, out)
        self.assertEqual([(d["name"], d["text"]) for d in get("/context-docs", "byo")["docs"]], [(d["name"], d["text"]) for d in docs])
        for bad in ({"docs": docs + [docs[0]]}, {"docs": [{"name": "x"}]}, {"docs": [{"name": "x", "text": "y" * 20001}]}, {"docs": [], "x": 1}):
            self.assertEqual(call("PUT", "/context-docs", bad, ws="byo")[0], 400, bad)
        ex = [{"span_id": e["id"], "expected": "pass" if "your org" in e["fields"]["text"] else "fail", "note": None} for e in self.sent]
        ex[0]["expected"] = "fail" if ex[0]["expected"] == "pass" else "pass"  # one label the rule will disagree with
        st, out = call("PUT", "/eval-datasets/org-pitch", {"description": "first touches", "examples": ex}, ws="byo")
        self.assertEqual(st, 200, out)
        got = get("/eval-datasets/org-pitch", "byo")["examples"]
        self.assertEqual([{k: x[k] for k in ("span_id", "expected", "note")} for x in got], ex)
        names = {t["id"]: (t["name"], t["project"]) for t in all_pages("/traces", ws="byo")}
        self.assertTrue(all(x["trace_id"] in names and (x["lead"]["name"], x["lead"]["project"]) == names[x["trace_id"]] for x in got), got[:2])
        self.assertEqual([(d["name"], d["example_count"]) for d in all_pages("/eval-datasets", ws="byo")], [("org-pitch", len(ex))])
        self.assertEqual(call("PUT", "/eval-datasets/x", {"examples": [{"span_id": "ev_" + "0" * 20, "expected": "pass"}]}, ws="byo")[0], 422)
        self.assertEqual(call("PUT", "/eval-datasets/x", {"examples": [{"span_id": ex[0]["span_id"], "expected": "maybe"}]}, ws="byo")[0], 400)
        self.assertEqual(call("GET", "/eval-datasets/none", ws="byo")[0], 404)

    def test_b_draft_preview_approve_and_the_real_run_agree(self):
        st, d = call("POST", "/evaluators/drafts", {"requirement": 'Every first email says "your org".'}, ws="byo")
        self.assertEqual((st, d["drafted_by"]["provider"]), (200, "stub"), d)
        self.assertEqual(d["spec"]["checks"], ORG_RULE["checks"])
        before = (get("/meta", "byo")["log_rows"], read_log("byo"))
        st, pv = call("POST", "/evaluators/preview", {"spec": ORG_RULE, "dataset": "org-pitch"}, ws="byo")
        self.assertEqual(st, 200, pv)
        self.assertEqual((get("/meta", "byo")["log_rows"], read_log("byo")), before, "a preview appended something")
        self.assertEqual((pv["matched"], pv["graded"], pv["truncated"]), (len(self.sent), len(self.sent), False))
        self.assertTrue(0 < pv["passed"] < pv["graded"])
        self.assertEqual((pv["agreement"]["graded"], pv["agreement"]["agreed"], len(pv["agreement"]["disagreements"])), (len(self.sent), len(self.sent) - 1, 1))
        body = {"name": "org_pitch", "spec": ORG_RULE, "description": "First emails pitch the org", "requirement": d["requirement"], "by": "talia", "dataset": "org-pitch"}
        st, out = approve(body, "k-org-1")
        self.assertEqual((st, out["created"], out["version"], out["backfill_queued"]), (201, True, "1", True), out)
        st, again = approve(body, "k-org-1")
        self.assertEqual((st, again["created"], again["decision_id"]), (200, False, out["decision_id"]))
        self.assertEqual(approve({**body, "by": "someone else"}, "k-org-1")[0], 409, "same key, other body")
        self.assertEqual(approve(body, "k-org-2")[0], 409, "same spec as the latest version")
        self.grade_all()
        got = {r["span_id"]: r["passed"] for r in all_pages("/evaluators/org_pitch/results", ws="byo")}
        self.assertEqual(got, {r["span_id"]: r["passed"] for r in pv["results"]}, "the preview and the real run differ")
        ev = get("/evaluators/org_pitch", "byo")
        self.assertEqual((ev["version"], ev["kind"], ev["runs"], ev["passed"], ev["custom"]["approved_by"]), ("1", "code", pv["graded"], pv["passed"], "talia"))
        self.assertIn("org_pitch", [e["name"] for e in all_pages("/evaluators", ws="byo")])
        failing = {t["id"] for t in all_pages("/traces?evaluator_failing=org_pitch", ws="byo")}
        self.assertEqual(failing, {r["trace_id"] for r in pv["results"] if not r["passed"]})
        put_settings("byo", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None}, evaluators={"org_pitch": {"sample_rate": 1, "daily_cap": None}})
        self.assertEqual(shape_b_validate(read_log("byo")), [])
        dec = next(r for r in read_log("byo") if r["kind"] == "decision" and r["layer"] == "evaluator")
        self.assertEqual(sorted(dec["evidence"]), sorted(e["id"] for e in self.sent))

    def test_c_a_new_version_keeps_the_old_one(self):
        v1 = get("/evaluators/org_pitch", "byo")
        spec2 = {**ORG_RULE, "mode": "any", "checks": ORG_RULE["checks"] + [{"field": "fields.text", "op": "contains", "value": "workflow"}]}
        st, out = approve({"name": "org_pitch", "spec": spec2, "description": "Org or workflow pitch", "by": "talia"}, "k-org-3")
        self.assertEqual((st, out["version"]), (201, "2"), out)
        self.grade_all()
        after = get("/evaluators/org_pitch", "byo")
        vs = {v["version"]: v for v in after["versions"]}
        self.assertEqual((after["version"], set(vs)), ("2", {"1", "2"}))
        self.assertEqual(vs["1"], v1["versions"][0], "v1 results kept")
        self.assertEqual(vs["2"]["runs"], len(self.sent))

    def test_d_her_llm_judge_reads_her_docs_on_her_workspace_key_only(self):
        put_settings("byo", judge={"provider": "openai-compatible", "model": "judge-model", "base_url": S["mock_url"] + "/judge/v1"})
        n = len(Mock.seen)
        st, pv = call("POST", "/evaluators/preview", {"spec": SDR_JUDGE, "name": "icp_pain", "limit": 3}, ws="byo")
        self.assertEqual(st, 200, pv)
        self.assertEqual((pv["graded"], pv["failed"], pv["judge"]["prompt_id"], pv["judge"]["provider"]), (3, 3, "custom:icp_pain", "openai-compatible"))
        calls = Mock.seen[n:]
        self.assertEqual(len(calls), 3)
        for c in calls:
            prompt = c["body"]["messages"][0]["content"]
            self.assertIn("ICP: platform teams of 50+ engineers", prompt)
            self.assertIn("The draft must name a pain from our ICP doc.", prompt)
            self.assertEqual((c["auth"], c["path"]), ("Bearer " + KEYS[4], "/judge/v1/chat/completions"))
        Mock.fail_next = 1  # one provider outage during the backfill: that span is retried at the next tick, never dropped
        st, out = approve({"name": "icp_pain", "spec": SDR_JUDGE, "description": "Draft names an ICP pain", "by": "talia"}, "k-icp-1")
        self.assertEqual(st, 201, out)
        self.grade_all()
        self.assertEqual(Mock.fail_next, 0)
        res = all_pages("/evaluators/icp_pain/results", ws="byo")
        self.assertEqual((len(res), pv["matched"]), (pv["matched"], len([e for e in self.rows if e["event_name"] == "llm" and e["fields"]["agent"] == "ai-sdr"])))
        self.assertTrue(all(r["judge"] == {"provider": "openai-compatible", "model": "judge-model", "prompt_id": "custom:icp_pain", "prompt_version": "1"} and r["in_queue"] for r in res))
        # the live drafter reads her requirement, her docs and her labelled examples
        put_settings("byo", judge={"provider": "openai-compatible", "model": "draft-model", "base_url": S["mock_url"] + "/draft/v1"})
        n = len(Mock.seen)
        st, d = call("POST", "/evaluators/drafts", {"requirement": "First emails name the product.", "dataset": "org-pitch"}, ws="byo")
        self.assertEqual((st, d["spec"], d["drafted_by"]), (200, DRAFTED, {"provider": "openai-compatible", "model": "draft-model"}), d)
        prompt = Mock.seen[n]["body"]["messages"][0]["content"]
        self.assertIn("First emails name the product.", prompt)
        self.assertIn("Per seat.", prompt)
        self.assertIn("Labelled examples", prompt)
        put_settings("byo", judge={"provider": "openai-compatible", "model": "x", "base_url": S["mock_url"] + "/judge/v1"})
        self.assertEqual(call("POST", "/evaluators/drafts", {"requirement": "First emails name the product."}, ws="byo")[0], 502, "a judge answer is not a spec")
        put_settings("byo", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})

    def test_e_invalid_specs_and_built_in_names_are_refused(self):
        n = get("/meta", "byo")["log_rows"]
        ok = {"spec": ORG_RULE, "description": "d", "by": "a"}
        for name in ("reply_answered", "hot_no_reply_48h"):
            self.assertEqual(approve({**ok, "name": name}, "k-bad-" + name)[0], 409, name)
        bad_specs = [{**ORG_RULE, "checks": [{"field": "fields.n", "op": "gt", "value": "ten"}]}, {**ORG_RULE, "checks": []},
                     {**ORG_RULE, "kind": "python"}, {**ORG_RULE, "applies_to": {"event_name": "fax", "where": []}},
                     {**ORG_RULE, "checks": [{"field": "raw.row.email", "op": "exists", "value": None}]}]
        for i, spec in enumerate(bad_specs):
            st, out = approve({**ok, "name": "bad_one", "spec": spec}, f"k-bad-{i}")
            self.assertEqual(st, 422, spec)
            self.assertTrue(out["errors"], out)
            self.assertEqual(call("POST", "/evaluators/preview", {"spec": spec}, ws="byo")[0], 422)
        self.assertEqual(approve({**ok, "name": "X"}, "k-bad-x")[0], 400)
        self.assertEqual(approve({**ok, "name": "fine_name", "extra": 1}, "k-bad-y")[0], 400)
        self.assertEqual(call("POST", "/evaluators", {**ok, "name": "fine_name"}, ws="byo")[0], 400, "Idempotency-Key is required")
        self.assertEqual(call("POST", "/evaluators/preview", {"spec": ORG_RULE, "limit": 501}, ws="byo")[0], 400)
        self.assertEqual(get("/meta", "byo")["log_rows"], n, "a refused approval appended rows")

    def test_f_otel_export_is_501(self):
        st, out = call("GET", "/export/otel", ws="byo")
        self.assertEqual((st, out["status"]), (501, 501))

    def test_g_mcp_legacy_handshake(self):
        st, out = call("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25",
                       "capabilities": {}, "clientInfo": {"name": "contract-test", "version": "1"}}}, ws="byo",
                       headers={"accept": "application/json, text/event-stream"})
        self.assertEqual((st, out["result"]["protocolVersion"], out["result"]["capabilities"]), (200, "2025-11-25", {"tools": {}}), out)
        st, h, text = raw("POST", "/mcp", {"jsonrpc": "2.0", "method": "notifications/initialized"}, {"MCP-Protocol-Version": "2025-11-25"})
        self.assertEqual((st, text), (202, ""))
        st, out = rpc("tools/list", modern=False)
        self.assertEqual(st, 200, out)
        self.assertEqual([t["name"] for t in out["result"]["tools"]], [t["name"] for t in rpc("tools/list")[1]["result"]["tools"]])
        st, out = rpc("initialize", {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "old", "version": "0"}}, modern=False)
        self.assertEqual(out["result"]["protocolVersion"], "2025-11-25", "an unsupported legacy version gets our latest legacy one")
        self.assertEqual(out["result"]["serverInfo"]["name"], "plumb")
        self.assertEqual(rpc("tools/list", modern=False, legacy="2024-01-01")[0], 400)

    def test_h_mcp_modern_tools_equal_the_rest_answers(self):
        st, out = rpc("server/discover")
        self.assertEqual((st, out["result"]["resultType"], out["result"]["supportedVersions"][0]), (200, "complete", MODERN), out)
        tools = rpc("tools/list")[1]["result"]["tools"]
        names = [t["name"] for t in tools]
        for want in ("search_traces", "get_trace", "get_stage_legs", "list_alerts", "list_evaluators", "get_evaluator_results", "get_timeseries",
                     "draft_evaluator", "preview_evaluator", "approve_evaluator", "run_playground", "label_feedback", "get_experiment", "get_experiment_rows"):
            self.assertIn(want, names)
        self.assertTrue(all(t["inputSchema"]["type"] == "object" for t in tools))
        r = tool("search_traces", {"rating": ["Hot", "Warm"], "page_size": 5, "sort": "-start"})
        self.assertFalse(r["isError"])
        self.assertEqual(r["structuredContent"], get("/traces?rating=Hot&rating=Warm&page_size=5&sort=-start", "byo"))
        tid = r["structuredContent"]["items"][0]["id"]
        self.assertEqual(json.loads(tool("get_trace", {"trace_id": tid})["content"][0]["text"]), get(f"/traces/{tid}", "byo"))
        self.assertEqual(tool("get_evaluator_results", {"name": "org_pitch", "passed": False})["structuredContent"],
                         get("/evaluators/org_pitch/results?passed=false", "byo"))
        r = tool("get_trace", {"trace_id": "tr_" + "0" * 16})
        self.assertTrue(r["isError"])
        self.assertEqual(json.loads(r["content"][0]["text"])["status"], 404)
        self.assertTrue(tool("get_trace", {})["isError"], "missing argument")
        # writes: the same arguments twice act once
        spec = {**ORG_RULE, "checks": [{"field": "fields.text", "op": "contains", "value": "Lintwise"}]}
        args = {"name": "names_product", "spec": spec, "description": "First email names the product", "by": "talia via claude code"}
        a, b = tool("approve_evaluator", args), tool("approve_evaluator", args)
        self.assertEqual((a["structuredContent"]["created"], b["structuredContent"]["created"]), (True, False))
        fb = all_pages("/evaluators/persona_match/results", ws="byo")[0]
        r = tool("label_feedback", {"feedback_id": fb["id"], "right": True, "by": "talia"})
        self.assertEqual(r["structuredContent"]["feedback"]["label"]["right"], True)

    def test_i_mcp_transport_rules(self):
        st, out = rpc("tools/list", headers={"MCP-Protocol-Version": "2025-11-25"})
        self.assertEqual((st, out["error"]["code"]), (400, -32020))
        st, out = rpc("tools/call", {"name": "list_evaluators", "arguments": {}}, headers={"Mcp-Name": "get_trace"})
        self.assertEqual((st, out["error"]["code"]), (400, -32020))
        meta = {**META, "io.modelcontextprotocol/protocolVersion": "1900-01-01"}
        st, _, text = raw("POST", "/mcp", {"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {"_meta": meta}},
                          {"MCP-Protocol-Version": "1900-01-01", "Mcp-Method": "tools/list"})
        out = json.loads(text)
        self.assertEqual((st, out["error"]["code"], out["error"]["data"]["requested"]), (400, -32022, "1900-01-01"))
        self.assertIn(MODERN, out["error"]["data"]["supported"])
        st, out = rpc("resources/list")
        self.assertEqual((st, out["error"]["code"]), (404, -32601))
        st, out = rpc("tools/call", {"name": "no_such_tool", "arguments": {}})
        self.assertEqual(out["error"]["code"], -32602)
        self.assertEqual(rpc("tools/list", headers={"origin": "https://evil.example"})[0], 403)
        self.assertEqual(rpc("tools/list", headers={"origin": ORIGIN})[0], 200)
        self.assertEqual(raw("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "ping"}, token="")[0], 401)
        self.assertEqual(call("GET", "/mcp", ws="byo")[0], 405)
        self.assertEqual(raw("POST", "/mcp", [{"jsonrpc": "2.0", "id": 1, "method": "ping"}])[0], 400, "no batches")

    def test_j_dev_insecure_hosts_refused_outside_localhost(self):
        st, _, text = raw("GET", "/meta", headers={"host": "api.example.com"})
        self.assertEqual(st, 500, text)
        self.assertIn("DEV_INSECURE_HOSTS", json.loads(text)["detail"])
        self.assertEqual(raw("GET", "/meta")[0], 200)

    def test_k_traces_by_id(self):
        every = all_pages("/traces")
        want = sorted(t["id"] for t in every[:3])
        got = all_pages(f"/traces?id={want[0]}&id={want[1]},{want[2]}")
        self.assertEqual(sorted(t["id"] for t in got), want)
        self.assertEqual(got, [t for t in every if t["id"] in want], "same rows as the unfiltered list")
        self.assertEqual(get(f"/stats/stage-legs?id={want[0]}")["traces"], 1)
        self.assertEqual(call("GET", "/traces?id=tr_nothex")[0], 400)
        self.assertEqual(call("GET", "/traces?id=" + ",".join(t["id"] for t in every[:21]))[0], 400, "at most 20")

    def test_l_queue_items_name_their_lead(self):
        traces_by_id = {t["id"]: t for t in all_pages("/traces")}
        items = all_pages("/annotation-queues/judge-review/items")
        self.assertTrue(items)
        for it in items:
            t = traces_by_id[it["trace_id"]]
            self.assertEqual(it["lead"], {"name": t["name"], "company": t["company"], "project": t["project"]}, it["id"])

    def test_z_no_byo_key_anywhere(self):
        texts = {"log rows": json.dumps(read_log("byo")), "dev log": S["devlog"].read_text(encoding="utf-8", errors="replace")}
        for p in S["persist"].rglob("*"):
            if p.is_file():
                texts[str(p.name)] = p.read_bytes().decode("latin-1")
        for name, t in texts.items():
            self.assertNotIn(KEYS[4], t, name)
            self.assertNotIn(TOKENS["byo"], t, name)


def _ref_truth():
    import importlib.util
    spec = importlib.util.spec_from_file_location("byo_truth", BACKEND / "evals" / "byo_reference" / "truth.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class U_Accounts(unittest.TestCase):
    """GET /accounts, the Traces page's default unit: one row per account, its leads nested, filtered by the /traces params
    (an account is kept when one of its leads matches; its nested people are the leads that match)."""

    @classmethod
    def setUpClass(cls):
        cls.log, cls.ws = python_readout()
        cls.rows = all_pages("/accounts")

    def test_a_accounts_equal_the_python_readout(self):
        self.assertTrue(self.rows)
        self.assertIsNone(approx(self.rows, self.ws["accounts"]))
        usd = [a["pipeline_usd"] for a in self.rows]
        self.assertEqual(usd, sorted(usd, reverse=True), "pipeline $ high to low by default")

    def test_b_every_traces_filter_keeps_the_accounts_of_the_leads_it_keeps(self):
        whole = {a["id"]: {k: v for k, v in a.items() if k != "people"} for a in self.rows}
        w = get("/channels")["warnings"][0]["id"]
        for query in ("channel=events", "channel=outbound&funnel_stage=meeting", "funnel_stage=deal", "team=AE", "vertical=unknown",
                      "source_tool=apollo", "signal_type=intent_surge", "warning=" + w, "project=kubecon-2026&rating=Hot", "q=data"):
            leads = {t["id"] for t in all_pages("/traces?" + query) if t["person"]}
            got = all_pages("/accounts?" + query)
            self.assertTrue(got, query)
            self.assertEqual({p["id"] for a in got for p in a["people"]}, leads, query)
            for a in got:
                self.assertEqual({k: v for k, v in a.items() if k != "people"}, whole[a["id"]], (query, a["id"]))
        both = {p["id"] for a in all_pages("/accounts?channel=paid&channel=events") for p in a["people"]}
        self.assertEqual(both, {p["id"] for q in ("paid", "events") for a in all_pages("/accounts?channel=" + q) for p in a["people"]}, "values OR")

    def test_c_rows_say_what_matters(self):
        incidents = {i["id"]: i for i in get("/incidents")["items"]}
        funnels = {c["channel"] for c in get("/channels")["channels"]}
        for a in self.rows:
            self.assertEqual(a["people_total"], len(a["people"]))
            self.assertTrue(a["channels"] and set(a["channels"]) <= funnels, a["id"])
            if a["incident"]:
                self.assertNotEqual(incidents[a["incident"]["id"]]["status"], "resolved")
            self.assertEqual(a["lost_reason"] is not None, a["deal_outcome"] == "lost", a["id"])
            self.assertLessEqual(a["won_usd"], a["pipeline_usd"])
            self.assertEqual(get("/traces/" + a["id"])["trace"]["kind"], "account", "every row opens its account trace")
        self.assertTrue(any(a["incident"] for a in self.rows) and any(a["lost_reason"] for a in self.rows) and any(a["won_usd"] for a in self.rows))

    def test_d_sort_page_and_bad_params(self):
        last = [a["last_touch"] for a in all_pages("/accounts?sort=-last_touch")]
        self.assertEqual(last, sorted(last, reverse=True))
        names = [a["name"] for a in all_pages("/accounts?sort=name")]
        self.assertEqual(names, sorted(names))
        pg = get("/accounts?page_size=5&page=2")
        self.assertEqual((pg["total"], [a["id"] for a in pg["items"]]), (len(self.rows), [a["id"] for a in self.rows[5:10]]))
        for bad in ("kind=lead", "sort=pipeline", "channel=fax", "nope=1"):
            self.assertEqual(call("GET", "/accounts?" + bad)[0], 400, bad)
        self.assertEqual(call("GET", "/accounts", ws="sample", token="")[0], 401)


class V_PlainWordsReference(unittest.TestCase):
    """ref: the plain-words reference requirements (backend/evals/byo_reference) drafted through the live-drafter path
    (a stand-in provider returning the canned spec), previewed, approved with grading off, then graded by the cron once
    grading is on. Every verdict equals the Python engine's row and the hand-written truth, lead for lead."""

    @classmethod
    def setUpClass(cls):
        put_settings("ref", grading="off", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        cls.load = load.load(S["base"], "ref", TOKENS["ref"], events_only=True)
        events = sample_events()
        cls.person_of = {e["id"]: e["person_key"] for e in events}
        cls.truth = _ref_truth().table(events, NOW)
        cls.leads = traces.by_person(events)
        cls.drafts, cls.previews = {}, {}

    def name(self, case):
        return "ref_" + case["id"]

    def test_a_the_drafter_gets_her_real_data_and_returns_the_canned_spec(self):
        put_settings("ref", grading="off", judge={"provider": "openai-compatible", "model": "ref-model", "base_url": S["mock_url"] + "/ref/v1"})
        try:
            for c in REF_CASES:
                n = len(Mock.seen)
                st, d = call("POST", "/evaluators/drafts", {"requirement": c["requirement"]}, ws="ref")
                prompt = Mock.seen[n]["body"]["messages"][0]["content"]
                for want in ("- badge_scan (200 events)", "    fields.action: ", '"trial_started"', "    lead.rating: ", '"Cold"',
                             "dana.ortiz@lintwise.example", '"scope":"trace"', "unsupported"):
                    self.assertIn(want, prompt, c["id"])
                if c["spec"] is None:
                    self.assertEqual((st, out_title(d)), (422, "Not expressible"), (c["id"], d))
                    self.assertIn("cannot count", d["detail"])
                    continue
                self.assertEqual((st, d["spec"], d["repairs"]), (200, c["spec"], 0), (c["id"], d))
                self.drafts[c["id"]] = d["spec"]
            # made-up fields: one repair round fixes them; if it does not, 422 names each one
            n = len(Mock.seen)
            st, d = call("POST", "/evaluators/drafts", {"requirement": "Hot leads get mail fast [invented]"}, ws="ref")
            self.assertEqual((st, d["spec"], d["repairs"], len(Mock.seen) - n), (200, REF_CASES[0]["spec"], 1, 2), d)
            self.assertIn("fields.first_email_at: no such field", Mock.seen[n + 1]["body"]["messages"][0]["content"])
            st, d = call("POST", "/evaluators/drafts", {"requirement": "Hot leads get mail fast [invented-twice]"}, ws="ref")
            self.assertEqual((st, out_title(d)), (422, "Draft not grounded"), d)
            self.assertTrue(any("fields.first_email_at: no such field" in e for e in d["errors"]), d["errors"])
            self.assertTrue(any('lead.rating eq "hot": never seen "hot"' in e for e in d["errors"]), d["errors"])
            # a value from her docs that her words do not ask for (her AE on a requirement about any email) is sent back once
            self.assertEqual(call("PUT", "/context-docs", {"docs": [{"name": "team", "text": AE_DOC}]}, ws="ref")[0], 200)
            n = len(Mock.seen)
            st, d = call("POST", "/evaluators/drafts", {"requirement": "Hot leads get mail within 12 hours [from-docs]"}, ws="ref")
            self.assertEqual((st, d["spec"], d["repairs"]), (200, REF_CASES[0]["spec"], 1), d)
            self.assertIn("but her requirement does not ask for it", Mock.seen[n + 1]["body"]["messages"][0]["content"])
            st, d = call("POST", "/evaluators/drafts", {"requirement": next(c for c in REF_CASES if c["id"] == "r03")["requirement"]}, ws="ref")
            self.assertEqual((st, d["repairs"]), (200, 0), "her AE named in her words: the doc value stays")
        finally:
            call("PUT", "/context-docs", {"docs": []}, ws="ref")
            put_settings("ref", grading="off", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})

    def test_b_previews_equal_the_hand_truth_lead_for_lead(self):
        for c in REF_CASES:
            if not c["spec"]:
                continue
            st, pv = call("POST", "/evaluators/preview", {"spec": c["spec"], "limit": 500}, ws="ref")
            self.assertEqual(st, 200, pv)
            got = {self.person_of[r["span_id"]]: r["passed"] for r in pv["results"]}
            self.assertEqual((pv["unit"], pv["warning"], pv["truncated"]), ("lead", None, False))
            self.assertEqual(got, self.truth[c["id"]], c["requirement"])
            self.assertEqual(pv["matched"], len(got) + pv["pending"])
            self.assertTrue(all(r["lead"] and r["trace_id"] for r in pv["results"]))
            self.previews[c["id"]] = pv

    def test_c_a_spec_that_matches_nothing_warns_and_approve_needs_force(self):
        st, pv = call("POST", "/evaluators/preview", {"spec": INVENTED}, ws="ref")
        self.assertEqual((st, pv["matched"], pv["graded"]), (200, 0, 0), pv)
        self.assertIn("matches nothing", pv["warning"])
        body = {"name": "ref_nothing", "spec": INVENTED, "description": "made-up fields", "by": "talia"}
        st, out = call("POST", "/evaluators", body, headers={"Idempotency-Key": "k-ref-nothing"}, ws="ref")
        self.assertEqual((st, out_title(out)), (409, "Matches nothing"), out)
        st, out = call("POST", "/evaluators", {**body, "force": True}, headers={"Idempotency-Key": "k-ref-nothing-f"}, ws="ref")
        self.assertEqual((st, out["created"], out["backfill_queued"]), (201, True, False), out)
        self.assertEqual(call("POST", "/evaluators", {**body, "force": "yes"}, headers={"Idempotency-Key": "k-ref-x"}, ws="ref")[0], 400)
        # the MCP tool passes force through like the REST route
        args = {**body, "name": "ref_nothing_mcp"}
        r = tool("approve_evaluator", args, ws="ref")
        self.assertEqual((r["isError"], json.loads(r["content"][0]["text"])["title"]), (True, "Matches nothing"), r)
        r = tool("approve_evaluator", {**args, "force": True}, ws="ref")
        self.assertEqual((r["isError"], r["structuredContent"]["created"]), (False, True), r)
        bad = {**REF_CASES[0]["spec"], "anchor": None}
        st, out = call("POST", "/evaluators/preview", {"spec": bad}, ws="ref")
        self.assertEqual(st, 422, out)
        self.assertTrue(any("order and within_h must be null" in e for e in out["errors"]), out)

    def test_d_approved_with_grading_off_then_the_cron_backfills_them(self):
        for c in REF_CASES:
            if c["spec"]:
                st, out = call("POST", "/evaluators", {"name": self.name(c), "spec": c["spec"], "description": c["requirement"][:200],
                                                       "requirement": c["requirement"], "by": "talia"},
                               headers={"Idempotency-Key": "k-" + c["id"]}, ws="ref")
                self.assertEqual((st, out["backfill_queued"]), (201, False), out)
        scheduled()  # grading is off: nothing happens
        self.assertEqual([r for r in read_log("ref") if r["kind"] == "decision" and r["layer"] == "eval"], [])
        put_settings("ref", grading="on", judge={"provider": "stub", "model": "stub-rules-v1", "base_url": None})
        scheduled()  # backfills every approved version that has no results yet
        settle("ref")
        n = len(read_log("ref"))
        scheduled()
        settle("ref")
        self.assertEqual(len(read_log("ref")), n, "the backfill runs once")
        log = read_log("ref")
        strip = lambda r: {k: v for k, v in r.items() if k not in ("observed_at", "content_hash")}  # noqa: E731
        agree = []
        for c in REF_CASES:
            if not c["spec"]:
                continue
            got = {r["id"]: r for r in log if r["kind"] == "decision" and r["layer"] == "eval" and r["decided_by"]["name"] == self.name(c)}
            want = {r["id"]: r for p, evs in self.leads.items() if (r := evaluators.custom_trace(self.name(c), "1", c["spec"], evs))}
            self.assertEqual(set(got), set(want), c["id"])
            for i, w in want.items():
                self.assertIsNone(approx(strip(got[i]), strip(w)), (c["id"], i))
            verdicts = {self.person_of[r["target_event"]]: r["passed"] for r in got.values()}
            self.assertEqual(verdicts, self.truth[c["id"]], c["requirement"])
            results = {r["span_id"]: r["passed"] for r in all_pages(f"/evaluators/{self.name(c)}/results", ws="ref")}
            if c["id"] in self.previews:
                self.assertEqual(results, {r["span_id"]: r["passed"] for r in self.previews[c["id"]]["results"]}, "the preview and the real run differ")
            agree.append(c["id"])
        self.assertGreaterEqual(len(agree), 12)
        self.assertEqual(shape_b_validate(log), [])
        ev = next(e for e in all_pages("/evaluators", ws="ref") if e["name"] == "ref_r01")
        self.assertEqual(ev["target"], 'lead where lead.rating eq "Hot"')


def out_title(problem):
    return problem.get("title")


class Y_NewEvaluatorVersion(unittest.TestCase):
    def test_a_new_version_backfills_and_keeps_the_old_results(self):
        before = get("/evaluators/reply_answered", "live")
        self.assertEqual([v["version"] for v in before["versions"]], ["1"])
        stop()
        start({"EVALUATOR_VERSIONS": json.dumps({"reply_answered": "2"})})
        scheduled()  # notices the new version and queues every lead
        settle("live")
        after = get("/evaluators/reply_answered", "live")
        self.assertEqual(after["version"], "2")
        v = {x["version"]: x for x in after["versions"]}
        self.assertEqual(v["1"], before["versions"][0], "old results kept")
        self.assertEqual((v["2"]["runs"], v["2"]["passed"]), (v["1"]["runs"], v["1"]["passed"]))
        n = len(read_log("live"))
        scheduled()
        settle("live")
        self.assertEqual(len(read_log("live")), n, "the backfill runs once")


class S_Channels(unittest.TestCase):
    """GET /channels equals the Python readout (channels.py) on the sample and on the public demo with no token, and
    every number on it drills to a filtered Traces list (briefs/channel-funnels.md)."""

    @classmethod
    def setUpClass(cls):
        cls.log, cls.ws = python_readout()
        cls.api = get("/channels")

    def test_sample_channels_equal_the_python_readout(self):
        self.assertIsNone(approx(self.api, self.ws["channels"]))
        self.assertEqual([c["channel"] for c in self.api["channels"]], ["email_marketing", "outbound", "events", "paid", "inbound", "unattributed"])
        self.assertEqual({w["id"] for w in self.api["warnings"]}, {"outbound:bounce_rate", "email_marketing:open_rate", "paid:ctr", "inbound:signup_rate"},
                         "the sample's four causes in the week from Nov 30, nothing else")
        self.assertEqual([f["rank"] for f in self.api["fixes"]], list(range(1, len(self.api["fixes"]) + 1)))
        usd = [f["usd_at_stake"] for f in self.api["fixes"]]
        self.assertEqual(usd, sorted(usd, reverse=True), "fixes rank by pipeline $ at stake")
        self.assertTrue(all(c["health"] is None or c["health"]["inbox_placement"] is None for c in self.api["channels"]), "never estimated")

    def test_the_public_demo_reads_channels_with_no_token(self):
        st, out = call("GET", "/channels", ws="live", token="")
        self.assertEqual(st, 200)
        _, ws = python_readout("live")
        self.assertIsNone(approx(out, ws["channels"]))
        self.assertEqual(call("GET", "/channels", ws="sample", token="")[0], 401, "a private workspace still needs its token")

    def ids(self, query):
        return {t["id"] for t in all_pages("/traces?" + query)}

    def test_every_number_drills_to_its_traces(self):
        leads = [t for t in self.ws["traces"] if t["person"]]
        want = lambda pred: {t["id"] for t in self.ws["traces"] if pred(t)}  # noqa: E731
        for c in self.api["channels"]:
            ch = c["channel"]
            for s in c["stages"]:
                if s["kind"] in ("leads", "reached"):
                    got = self.ids(f"channel={ch}&funnel_stage={s['key']}") - {t["id"] for t in self.ws["traces"] if not t["person"]}
                    self.assertEqual(len(got), s["value"], (ch, s["key"]))
            self.assertEqual(len(self.ids(f"kind=deal&channel={ch}")), c["outcome"]["deals"], ch)
            for sp in c["splits"]["team"]:
                q = urllib.parse.quote(sp["key"] or "unknown")
                n = {t["id"] for t in leads if t["funnel"] == ch and t["team"] == sp["key"]}
                self.assertEqual(self.ids(f"channel={ch}&team={q}") & {t["id"] for t in leads}, n, (ch, sp["key"]))
        self.assertEqual(self.ids("vertical=unknown"), want(lambda t: t["vertical"] is None))
        self.assertEqual(self.ids("source_tool=apollo"), want(lambda t: t["source_tool"] == "apollo"))
        self.assertTrue(self.ids("source_tool=apollo"))
        for sig in self.api["signals"]:
            accts = {e["account_key"] for e in self.log if e["kind"] == "event" and e["event_name"] == "signal"
                     and e["fields"]["signal_type"] == sig["signal_type"]}
            self.assertEqual(self.ids("signal_type=" + sig["signal_type"]), want(lambda t: t["account"] in accts), sig["signal_type"])
        w = self.api["warnings"][0]
        lo, hi = w["window"]["week"]
        got = self.ids("warning=" + w["id"])
        self.assertTrue(got)
        self.assertEqual(got, want(lambda t: t["funnel"] == w["channel"] and lo <= t["start"][:10] < hi))
        self.assertEqual(call("GET", "/traces?warning=nope:bounce_rate")[0], 400)
        for t in all_pages("/traces?channel=outbound&funnel_stage=meeting"):
            self.assertEqual(get("/traces/" + t["id"])["trace"]["id"], t["id"], "every lead row resolves to its trace")

    def test_deal_traces_carry_team_vertical_and_lost_reason(self):
        deals = all_pages("/traces?kind=deal&outcome=lost")
        self.assertTrue(deals)
        self.assertTrue(all(d["deal"]["lost_reason"] for d in deals), "every lost sample deal has a reason")
        self.assertTrue(all(d["deal"]["lost_reason"] is None for d in all_pages("/traces?kind=deal&outcome=open")))
        self.assertEqual({d["team"] for d in all_pages("/traces?kind=deal")} - {None}, {"AE", "SDR East", "SDR West"})


    def test_every_leak_has_its_cost_and_an_action_that_drills(self):
        loose = {t["id"] for t in self.ws["traces"] if not t["person"]}
        for c in self.api["channels"]:
            lk = c["leak"]
            self.assertEqual(lk is None, c["leak_note"] is not None, c["channel"])
            if lk is None:
                continue  # the sample's unattributed channel has no leads: a note says so, never a silent blank
            k = lk["cost"]
            self.assertTrue(lk["actions"] and lk["actions"][0]["kind"] == "drill", c["channel"])
            if lk["status"] == "ranked":
                self.assertAlmostEqual(k["pipeline_usd"], k["conversions"] * k["meetings_per_conversion"] * k["usd_per_meeting"], delta=0.011)
            self.assertAlmostEqual(k["meetings"], k["conversions"] * k["meetings_per_conversion"], delta=0.006)
            drill = lk["actions"][0]
            got = self.ids("kind=lead&" + urllib.parse.urlencode(drill["params"])) - loose
            self.assertEqual(len(got), drill["n"], (c["channel"], drill))
        self.assertEqual(next(s for c in self.api["channels"] for s in c["stages"] if s["key"] == "opened")["reliability"], "inflated (Apple MPP)")
        self.assertTrue(all(s["reliability"] is None for c in self.api["channels"] for s in c["stages"] if s["key"] != "opened"))

    def test_a_drop_below_the_noise_says_why_it_is_not_a_warning(self):
        watch = [(c["channel"], w) for c in self.api["channels"] for w in c["watch"]]
        self.assertTrue(watch, "the sample has drops past 25% that are not significant yet")
        warned = {w["id"] for w in self.api["warnings"]}
        for ch, w in watch:
            sg = w["significance"]
            self.assertFalse(sg["significant"])
            self.assertNotIn(f"{ch}:{w['metric']}", warned)
            self.assertGreaterEqual(abs(w["change_pct"]), 25)
            self.assertGreater(sg["needed"], sg["n"], "needs more volume before it can fire")
        self.assertTrue(all(w["significance"]["significant"] for w in self.api["warnings"]))

    def test_every_dollar_figure_is_its_returned_inputs_multiplied(self):
        for w in self.api["warnings"]:
            self.assertAlmostEqual(w["usd_at_stake"], w["units_lost"] * w["usd_per_unit"], delta=0.011, msg=w["id"])
        for f in self.api["fixes"]:
            self.assertAlmostEqual(f["usd_at_stake"], f["units"] * f["usd_per_unit"], delta=0.011, msg=f["id"])
        for g in self.api["signals"]:
            lb = g["lift_basis"]
            if g["status"] == "ranked":
                self.assertAlmostEqual(g["usd_at_stake"], lb["pipeline_conversions"] * lb["usd_per_conversion"], delta=0.011, msg=g["signal_type"])
            self.assertAlmostEqual(lb["pipeline_conversions"], lb["ignored"] * lb["lift"], delta=0.011, msg=g["signal_type"])
            self.assertAlmostEqual(lb["lift"], max(0, lb["rate_acted"] - lb["rate_ignored"]), delta=0.0002, msg=g["signal_type"])
            self.assertEqual(g["small_sample"], lb["acted"] < 5 or lb["ignored"] < 5)
            self.assertAlmostEqual(g["usd_per_100"], 100 * g["pipeline_usd"] / g["fired"], delta=0.011, msg=g["signal_type"])
        self.assertFalse({"signal:" + g["signal_type"] for g in self.api["signals"] if g["small_sample"]} & {f["id"] for f in self.api["fixes"]},
                         "a small-sample signal never ranks as a fix")
        for i in get("/incidents")["items"]:
            self.assertAlmostEqual(i["usd_at_stake"], i["units"] * i["usd_per_unit"], delta=0.011, msg=i["id"])


    def test_no_speed_to_first_email_premise_anywhere_in_the_api(self):
        # owner 2026-12-07: "sending emails early almost makes no diff": no grader, column, experiment or fix built on it
        _, ws = python_readout()
        for fixes in (self.api["fixes"], ws["channels"]["fixes"]):
            self.assertFalse([f for f in fixes if f["kind"] not in ("warning", "signal") or f["id"].startswith("speed:")
                              or "first email" in f["title"].lower() or "first touch" in f["title"].lower()], fixes)
        self.assertNotIn("followup_24h", {e["name"] for e in all_pages("/evaluators")})
        self.assertEqual(call("GET", "/evaluators/followup_24h")[0], 404)
        self.assertEqual(call("GET", "/traces?evaluator_failing=followup_24h")[0], 400)
        bodies = [get(p) for p in ("/channels", "/incidents", "/meta")] + [all_pages(p) for p in ("/projects",
            "/evaluators", "/experiments", "/datasets", "/accounts", "/traces", "/traces?kind=account", "/traces?kind=deal",
            "/evaluators/persona_match/results", "/monitors", "/alerts")]
        text = json.dumps(bodies).lower()
        for bad in ("followup_24h", "first_touch_h", "hours to first email", "within 24 h of the scan", "speed:"):
            self.assertNotIn(bad, text)
        self.assertNotIn("followup_24h", json.dumps(get("/meta", "live")).lower() + json.dumps(all_pages("/evaluators", ws="live")))

    def test_a_signal_ranks_only_past_the_noise(self):
        """Same gate as a warning: >= 3 acted-on cold accounts converted and |z| >= 3; else watching, with n and n needed."""
        for g in self.api["signals"]:
            lb, sg = g["lift_basis"], g["significance"]
            ok = lb["acted_converted"] >= 3 and sg["significant"] and lb["rate_acted"] > lb["rate_ignored"]
            self.assertEqual((g["status"], g["usd_at_stake"] is None), ("ranked" if ok else "watching", not ok), g["signal_type"])
            self.assertEqual(sg["n"], lb["acted"])
            if not ok and sg["needed"] is not None:
                self.assertGreater(sg["needed"], 0)
        job = next(g for g in self.api["signals"] if g["signal_type"] == "job_change")
        self.assertEqual((job["status"], job["usd_at_stake"]), ("watching", None), "acting on a job change moved nothing")
        for f in self.api["fixes"]:  # a signal fix links the experiment that tests it
            self.assertEqual(f["experiment"], {"signal:pricing_page_visit": "ex_pricing_followup"}.get(f["id"]), f["id"])
        ranked = {"signal:" + g["signal_type"] for g in self.api["signals"] if g["status"] == "ranked"}
        self.assertEqual({f["id"] for f in self.api["fixes"] if f["kind"] == "signal"}, ranked)
        self.assertEqual({i["id"] for i in get("/incidents")["items"] if i["kind"] == "signal"}, ranked)

    def test_no_leak_or_warning_carries_dollars_unless_it_fell_past_the_noise(self):
        """Coordinator 12-08: Paid clicks-to-leads ROSE (z +5.25) and showed as significant at $0; events $142k, outbound $71k
        and email $27k carried $ at |z| < 1. A leak ranks with $ only when it fell with |z| >= 3; a rise never warns."""
        for c in [c for c in self.api["channels"] if c["leak"]]:
            lk, sg = c["leak"], c["leak"]["significance"]
            ranked = sg["z"] is not None and sg["z"] <= -3 and lk["cost"]["conversions"] > 0
            self.assertEqual(lk["status"], "ranked" if ranked else "watching", c["channel"])
            self.assertEqual(sg["significant"], ranked, c["channel"])
            self.assertEqual(lk["cost"]["pipeline_usd"] is None, not ranked, c["channel"])
            if not ranked and sg["z"] is not None and sg["z"] < 0:
                self.assertGreater(sg["needed"], sg["n"], c["channel"])
        self.assertEqual(next(c for c in self.api["channels"] if c["channel"] == "paid")["leak"]["status"], "watching")
        for w in self.api["warnings"]:  # bounce/spam/unsub are bad going up; every other rate is bad going down
            self.assertTrue(w["z"] >= 3 if w["metric"] in ("bounce_rate", "spam_rate", "unsub_rate") else w["z"] <= -3, w["id"])
            self.assertGreater(w["usd_at_stake"], 0, w["id"])

    def test_no_figure_exceeds_the_pipeline_it_is_part_of(self):
        total = sum(c["outcome"]["pipeline_usd"] for c in self.api["channels"])
        for c in self.api["channels"]:
            self.assertLessEqual((c["leak"] or {"cost": {}})["cost"].get("pipeline_usd") or 0, c["outcome"]["pipeline_usd"], c["channel"])
        for w in self.api["warnings"]:
            self.assertLessEqual(w["usd_at_stake"], next(c for c in self.api["channels"] if c["channel"] == w["channel"])["outcome"]["pipeline_usd"], w["id"])
        for x in self.api["signals"] + self.api["fixes"] + get("/incidents")["items"]:
            if x["usd_at_stake"] is not None:
                self.assertLessEqual(x["usd_at_stake"], total, x.get("id") or x.get("signal_type"))


class T_Incidents(unittest.TestCase):
    """Incidents (briefs/incidents.md): GET /incidents and /incidents/{id} equal the Python readout (incidents.py),
    filters work, each affected lead opens its trace, and POST .../status needs a token and moves the status."""
    SUMMARY_DROP = ("leads", "series", "history")

    def summary(self, i):
        return {k: v for k, v in i.items() if k not in self.SUMMARY_DROP}

    def test_a_incidents_equal_the_python_readout(self):
        _, ws = python_readout()
        api = get("/incidents")["items"]
        self.assertIsNone(approx(api, [self.summary(i) for i in ws["incidents"]]))
        self.assertTrue(6 <= len(api) <= 10, len(api))
        self.assertEqual([i["id"] for i in api if i["status"] == "regressed"], ["outbound:bounce_rate"])
        self.assertTrue({"open", "acknowledged", "resolved"} <= {i["status"] for i in api})
        self.assertEqual({i["kind"] for i in api}, {"warning", "monitor", "signal"}, "pricing visits pass the gate (synth.PLAYS)")
        self.assertGreater(len({i["owner_team"] for i in api} - {None}), 1, "mixed owners")
        self.assertTrue(all(i["actions"] for i in api))
        for i in ws["incidents"]:
            d = get("/incidents/" + urllib.parse.quote(i["id"]))
            self.assertIsNone(approx(d, i), i["id"])
        d = get("/incidents/outbound:bounce_rate")
        self.assertEqual([h["status"] for h in d["history"]], ["acknowledged", "resolved"])
        self.assertGreater(d["last_seen"], d["history"][-1]["at"], "seen again after it was resolved")
        for lead in d["leads"]:
            self.assertEqual(get("/traces/" + lead["id"])["trace"]["id"], lead["id"], "every affected lead opens its trace")
        self.assertEqual(call("GET", "/incidents/nope:nothing")[0], 404)

    def test_b_filters(self):
        api = get("/incidents")["items"]
        for q, pred in (("channel=outbound", lambda i: i["channel"] == "outbound"), ("channel=unknown", lambda i: i["channel"] is None),
                        ("source_tool=apollo", lambda i: i["source_tool"] == "apollo"), ("status=open,regressed", lambda i: i["status"] in ("open", "regressed")),
                        ("team=" + urllib.parse.quote("SDR East"), lambda i: i["owner_team"] == "SDR East")):
            got = [i["id"] for i in get("/incidents?" + q)["items"]]
            self.assertEqual(got, [i["id"] for i in api if pred(i)], q)
            self.assertTrue(got or q == "channel=unknown", q)  # unknown = signal incidents; none rank on the sample
        self.assertEqual(call("GET", "/incidents?status=closed")[0], 400)

    def test_c_the_public_demo_reads_but_cannot_write(self):
        st, out = call("GET", "/incidents", ws="live", token="")
        self.assertEqual(st, 200)
        _, ws = python_readout("live")
        self.assertIsNone(approx(out["items"], [self.summary(i) for i in ws["incidents"]]))
        self.assertEqual(call("POST", "/incidents/outbound:bounce_rate/status", {"status": "resolved", "by": "x"}, ws="live", token="")[0], 401)

    def test_d_status_moves_and_stays_equal_to_python(self):
        path = "/incidents/paid:ctr/status"
        self.assertEqual(call("POST", path, {"status": "regressed", "by": "kim"})[0], 400, "regressed is derived, never set")
        self.assertEqual(call("POST", path, {"status": "resolved"})[0], 400)
        self.assertEqual(call("POST", path, {"status": "resolved", "by": "kim", "extra": 1})[0], 400)
        self.assertEqual(call("POST", "/incidents/nope:nothing/status", {"status": "resolved", "by": "kim"})[0], 404)
        st, out = call("POST", path, {"status": "acknowledged", "by": "kim@lintwise.example", "note": "checking the ad group"})
        self.assertEqual((st, out["status"]), (200, "acknowledged"))
        st, out = call("POST", path, {"status": "resolved", "by": "kim@lintwise.example"})
        self.assertEqual((st, out["status"], [h["status"] for h in out["history"]]), (200, "resolved", ["acknowledged", "resolved"]))
        _, ws = python_readout()
        self.assertIsNone(approx(get("/incidents/paid:ctr"), next(i for i in ws["incidents"] if i["id"] == "paid:ctr")))
        self.assertEqual(get("/incidents")["items"][-1]["status"], "resolved", "resolved ones sort last")


class Z_Coverage(unittest.TestCase):
    def test_every_endpoint_in_the_contract_was_exercised(self):
        self.assertEqual({(m, p) for m, p, _, _ in OPS} - COVERED, set())


if __name__ == "__main__":
    unittest.main()
