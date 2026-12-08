"""Evaluators: code checks and LLM judges that run over traces and append one `eval` decision per span they grade.

Each fires when its inputs are complete (as known then): decided_at = the latest cited event's observed_at, or the
check's deadline, plus a few minutes. Results never fire before the evidence was in the log, so "as known on D" holds.
Ground truth for every result is a person's right/wrong click (resolution rule REVIEW, pre-registered on the row).
"""
from datetime import timedelta

from common.canon import NOW, iso, parse, rule_id, sha

from . import prompts
from .outcomes import anchor_of, first, is_sent  # noqa: F401 (experiment and playground import them from here)
from .connectors import finish
from .providers import judge
from .traces import by_person, project_of

V = "b1"
LAG = timedelta(minutes=10)
REVIEW = {"kind": "review", "text": "right if the workspace owner marks the verdict right in the annotation queue",
          "set_by": "sample workspace; annotation clicks are the graders' ground truth"}
TOPICS = ("pricing", "bedrock", "soc 2", "gitlab")  # reply_answered v1 vocabulary
REGISTRY = {
    "followup_24h": {"version": "1", "kind": "code", "target": "first email we sent, or the scan / demo request when none went out in time",
                     "description": "First email to the lead within 24 h of the badge scan or demo request."},
    "reply_answered": {"version": "1", "kind": "code", "target": "our answer to a reply that asked a question",
                       "description": f"Our answer mentions the topic the lead asked about (keyword match on {', '.join(TOPICS)}; "
                                      "questions on other topics are not graded)."},
    "demo_covered_booth_pain": {"version": "3", "kind": "llm_judge", "target": "call recording of a lead with a booth note",
                                "description": "On the call, the rep spoke to the pain the booth note recorded."},
    "grounded_in_inputs": {"version": "2", "kind": "llm_judge", "target": "research-agent LLM call",
                           "description": "The research agent's summary states nothing about the lead or company that its inputs do not support."},
    "persona_match": {"version": "2", "kind": "llm_judge", "target": "ai-sdr LLM call",
                      "description": "The AI SDR's first-touch draft is pitched at the lead's role (leader vs hands-on engineer)."},
}


def decision(layer, name, version, kind, *, evs, evidence, fire, extra, rule):
    """One decision row; None if it would fire after now. id is stable, so re-running adds nothing."""
    at = max([fire] + [parse(e["observed_at"]) for e in evidence]) + LAG
    if at > NOW:
        return None
    badge = first(evs, lambda e: e["event_name"] == "badge_scan")
    row = {"v": V, "kind": "decision", "observed_at": iso(at), "layer": layer, "funnels": [project_of(evs)],
           "decided_at": iso(at), "decided_by": {"kind": kind, "name": name, "version": version},
           "evidence": [e["id"] for e in evidence],
           "input_snapshot": {"id": "snap_" + sha([e["id"] for e in evidence] + [iso(at)])[:16], "as_of": iso(at),
                              "event_count": len(evidence)},
           "resolution": {"rule_id": rule_id(rule), "horizon_at": None, "rule": rule},
           "subject": {"account_ref": evs[0]["account_key"], "account_name": badge["fields"]["company"] if badge else None,
                       "people": [evs[0]["person_key"]]}, **extra}
    target = extra.get("target_event") or extra.get("stall_event")
    return finish(row, "dc_" + sha([layer, name, version, target])[:20])


def _eval(name, evs, evidence, target, passed, rationale, fire, judged=None):
    reg = REGISTRY[name]
    return decision("eval", name, reg["version"], "model" if judged else "rule", evs=evs, evidence=evidence, fire=fire,
                    rule=REVIEW, extra={"target_event": target["id"], "passed": passed,
                                        "rationale": rationale, "judge": judged})


def followup_24h(evs, provider):
    a = anchor_of(evs)
    if not a or not a["occurred_at"]:
        return
    t0 = parse(a["occurred_at"])
    deadline = t0 + timedelta(hours=24)
    sent = first(evs, lambda e: is_sent(e) and e["occurred_at"] and parse(e["occurred_at"]) >= t0)
    what = "badge scan" if a["event_name"] == "badge_scan" else "demo request"
    if sent and parse(sent["occurred_at"]) <= deadline:
        h = (parse(sent["occurred_at"]) - t0).total_seconds() / 3600
        yield _eval("followup_24h", evs, [a, sent], sent, True,
                    f"{what} {a['occurred_at']}; first email {sent['occurred_at']} by {sent['fields']['by']}, {h:.1f} h (limit 24 h).",
                    parse(sent["observed_at"]))
    else:
        yield _eval("followup_24h", evs, [a], a, False, f"{what} {a['occurred_at']}; no email by {iso(deadline)} (limit 24 h).", deadline)


def reply_answered(evs, provider):
    for r in evs:
        if r["event_name"] != "email" or r["fields"]["action"] not in ("replied", "received") or "?" not in r["fields"]["text"]                 or not r["occurred_at"]:
            continue
        topic = next((t for t in TOPICS if t in r["fields"]["text"].lower()), None)
        ans = first(evs, lambda e: is_sent(e) and e["occurred_at"] and e["occurred_at"] > r["occurred_at"])
        if topic and ans:
            ok = topic in ans["fields"]["text"].lower()
            q = next(s.strip() for s in r["fields"]["text"].split(". ") if "?" in s)
            yield _eval("reply_answered", evs, [r, ans], ans, ok,
                        f'Asked: "{q}" Answer {"names" if ok else "does not name"} "{topic}".', parse(ans["observed_at"]))


def _judge(name, provider, inputs):
    pid, version, prompt = prompts.judge_prompt(name, inputs)
    out = judge(provider, name, prompt, inputs)
    return out, {"provider": provider.name, "model": provider.model, "prompt_id": pid, "prompt_version": version}


def demo_covered_booth_pain(evs, provider):
    note = first(evs, lambda e: e["event_name"] == "booth_note")
    for call in (e for e in evs if e["event_name"] == "call"):
        if not note:
            return
        ours = call["fields"]["by"]
        inputs = {"booth_note": note["fields"]["text"],
                  "rep_lines": [{"at_s": x["at_s"], "text": x["text"]} for x in call["fields"]["excerpts"] if x["speaker"] == ours],
                  "prospect_lines": [{"at_s": x["at_s"], "text": x["text"]} for x in call["fields"]["excerpts"] if x["speaker"] != ours]}
        out, meta = _judge("demo_covered_booth_pain", provider, inputs)
        yield _eval("demo_covered_booth_pain", evs, [note, call], call, out["passed"], out["rationale"], parse(call["observed_at"]), meta)


def _llm_spans(evs, agent):
    return (e for e in evs if e["event_name"] == "llm" and e["fields"]["agent"] == agent and e["fields"]["status"] == "ok")


def grounded_in_inputs(evs, provider):
    for c in _llm_spans(evs, "research-agent"):
        out, meta = _judge("grounded_in_inputs", provider, {"inputs": c["fields"]["inputs"], "output": c["fields"]["output"]})
        yield _eval("grounded_in_inputs", evs, [c], c, out["passed"], out["rationale"], parse(c["observed_at"]), meta)


def persona_match(evs, provider):
    for c in _llm_spans(evs, "ai-sdr"):
        out, meta = _judge("persona_match", provider, {"title": c["fields"]["inputs"]["title"], "draft": c["fields"]["output"]})
        yield _eval("persona_match", evs, [c], c, out["passed"], out["rationale"], parse(c["observed_at"]), meta)


EVALUATORS = [followup_24h, reply_answered, demo_covered_booth_pain, grounded_in_inputs, persona_match]


# ---- bring-your-own trace-scope rules (shape B $defs.evaluator_spec, scope "trace"); the Worker's dsl.ts traceCheck is a
# port of this, and the contract tests compare both on the reference requirements (evals/byo_reference).
def _same(a, b):
    return isinstance(a, bool) == isinstance(b, bool) and a == b


def _pick(row, path):
    v = row
    for k in path.split("."):
        v = v.get(k) if isinstance(v, dict) else None
    return v


def holds(row, c):
    """One eval_cond on a row (an event, or {"lead": attributes}): dsl.ts test()."""
    v, x, op = _pick(row, c["field"]), c.get("value"), c["op"]
    num = isinstance(v, (int, float)) and not isinstance(v, bool)
    ln = len(v) if isinstance(v, (str, list)) else None
    if op in ("contains", "not_contains"):
        has = str(x).lower() in v.lower() if isinstance(v, str) else isinstance(v, list) and any(_same(y, x) for y in v)
        return has if op == "contains" else not has
    return {"exists": lambda: v is not None, "missing": lambda: v is None, "eq": lambda: _same(v, x), "ne": lambda: not _same(v, x),
            "in": lambda: isinstance(x, list) and any(_same(y, v) for y in x),
            "gt": lambda: num and v > x, "gte": lambda: num and v >= x, "lt": lambda: num and v < x, "lte": lambda: num and v <= x,
            "len_lte": lambda: ln is not None and ln <= x, "len_gte": lambda: ln is not None and ln >= x}[op]()


def lead_of(evs):
    """The lead attributes a trace-scope spec filters on (applies_to.lead): rating, title, company, project, stages."""
    from .outcomes import stages
    s = first(evs, lambda e: e["event_name"] == "badge_scan")
    f = s["fields"] if s else {}
    return {"lead": {"rating": f.get("rating"), "title": f.get("title"), "company": f.get("company"), "project": project_of(evs),
                     "stages": [k for k, _ in stages(evs)]}}


def trace_check(spec, evs):
    """One lead under a trace-scope rule -> None (not about this lead) or (target, evidence, passed, fire, rationale).
    fire is when the verdict is known: the first hit, else the window's close; the caller holds it until then."""
    from .outcomes import event_time
    if not all(holds(lead_of(evs), c) for c in spec["applies_to"]["lead"]):
        return None
    hit = lambda e, m: e["event_name"] == m["event_name"] and all(holds(e, c) for c in m["where"])  # noqa: E731
    t = lambda e: parse(event_time(e))  # noqa: E731
    anchor, target, h, order = spec["anchor"], spec["target"], spec["within_h"], spec["order"]
    a = first(evs, lambda e: hit(e, anchor)) if anchor else None
    if anchor and not a:
        return None
    last = max(parse(e["observed_at"]) for e in evs)
    if not a:
        lo = hi = None
        close, where = last, "on this lead"
    elif order == "after":
        lo, hi = t(a), (t(a) + timedelta(hours=h) if h is not None else None)
        close, where = hi or last, f"within {h:g} h after" if h is not None else "after it"
    else:
        lo, hi = (t(a) - timedelta(hours=h) if h is not None else None), t(a)
        close, where = t(a), f"within {h:g} h before" if h is not None else "before it"
    found = next((e for e in evs if e is not a and hit(e, target) and (lo is None or lo <= t(e)) and (hi is None or t(e) <= hi)), None)
    tgt = a or evs[0]
    passed = (found is not None) == (spec["expect"] == "exists")
    head = f"{a['event_name']} {event_time(a)}; " if a else ""
    seen = f"yes, {found['event_name']} {event_time(found)}" + (f" ({abs((t(found) - t(a)).total_seconds()) / 3600:.1f} h from it)" if a else "") \
        if found else "none"
    rationale = f"{head}{target['event_name']} {where}: {seen}. Expected {'one' if spec['expect'] == 'exists' else 'none'}."
    evidence = [tgt] + ([found] if found else [])
    return tgt, evidence, passed, parse(found["observed_at"]) if found else close, rationale


def custom_trace(name, version, spec, evs):
    """Her approved trace-scope rule on one lead -> the eval decision row, or None (not about this lead, or not due)."""
    r = trace_check(spec, evs)
    if not r:
        return None
    tgt, evidence, passed, fire, rationale = r
    return decision("eval", name, version, "rule", evs=evs, evidence=evidence, fire=fire, rule=REVIEW,
                    extra={"target_event": tgt["id"], "passed": passed, "rationale": rationale, "judge": None})


def evaluate(log, provider):
    from shape_b.replay import view
    rows = []
    for _, evs in sorted(by_person(view(log, NOW).events).items()):
        rows += [r for fn in EVALUATORS for r in fn(evs, provider) if r]
    return rows
