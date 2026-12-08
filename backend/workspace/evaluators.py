"""Evaluators: code checks and LLM judges that run over traces and append one `eval` decision per span they grade.

Each fires when its inputs are complete (as known then): decided_at = the latest cited event's observed_at, or the
check's deadline, plus a few minutes. Results never fire before the evidence was in the log, so "as known on D" holds.
Ground truth for every result is a person's right/wrong click (resolution rule REVIEW, pre-registered on the row).
"""
import json
from datetime import timedelta

from common.canon import NOW, iso, parse, rule_id, sha

from . import prompts
from .outcomes import anchor_of, first, is_sent  # noqa: F401 (playground imports them from here)
from .connectors import finish
from .providers import PAIN_WORDS, judge
from .synth import ICP_TIERS, PROMISES, TOOLS, icp_grade
from .traces import by_person, project_of

V = "b1"
LAG = timedelta(minutes=10)
REVIEW = {"kind": "review", "text": "right if the workspace owner marks the verdict right in the annotation queue",
          "set_by": "sample workspace; annotation clicks are the graders' ground truth"}
TOPICS = ("pricing", "bedrock", "soc 2", "gitlab")  # reply_answered v1 vocabulary
REGISTRY = {
    "reply_answered": {"version": "1", "kind": "code", "target": "our answer to a reply that asked a question",
                       "description": f"Our answer mentions the topic the lead asked about (keyword match on {', '.join(TOPICS)}; "
                                      "questions on other topics are not graded)."},
    "demo_covered_booth_pain": {"version": "3", "kind": "llm_judge", "target": "call recording of a lead with a booth note",
                                "description": "On the call, the rep spoke to the pain the booth note recorded."},
    "grounded_in_inputs": {"version": "2", "kind": "llm_judge", "target": "research-agent LLM call",
                           "description": "The research agent's summary states nothing about the lead or company that its inputs do not support."},
    "persona_match": {"version": "2", "kind": "llm_judge", "target": "ai-sdr LLM call",
                      "description": "The AI SDR's first-touch draft is pitched at the lead's role (leader vs hands-on engineer)."},
    "icp_fit": {"version": "2", "kind": "code", "target": "account-scorer LLM call (every new lead)",
                "description": f"The account scorer's A/B/C grade matches your ICP rule: A at {ICP_TIERS['2'][0]}+ engineers, B at "
                               f"{ICP_TIERS['2'][1]}+, else C (v1 drew the lines at {ICP_TIERS['1'][0]} and {ICP_TIERS['1'][1]})."},
    "reply_classified": {"version": "1", "kind": "llm_judge", "target": "reply-triage LLM call (every reply)",
                         "description": "Reply triage put the lead's reply in the right class: interested, question or not now."},
    "right_owner": {"version": "1", "kind": "code", "target": "reply-triage LLM call (every reply)",
                    "description": "Reply triage routed the reply to the account's owner in HubSpot."},
    "grounded_personalization": {"version": "2", "kind": "code", "target": "ai-sdr LLM call (first-touch draft)",
                                 "description": "The draft's personal line comes from this lead: the pain they named at the booth, or the "
                                                "coding tool they run (v1 also counted naming the show)."},
    "no_false_promise": {"version": "1", "kind": "code", "target": "reply-triage LLM call (drafted answer)",
                         "description": "The drafted answer promises nothing the product cannot keep: "
                                        + "; ".join(f'"{x}"' for x in PROMISES) + "."},
}
# A check whose rule changed: (version, live from). A step is graded by every version live at or after it was seen: the
# old one only for steps seen before the new one went live, the new one for all of them (approving it backfills).
VERSION_HISTORY = {"icp_fit": [("1", "2026-11-30T10:00:00Z"), ("2", "2026-12-03T16:00:00Z")],
                   "grounded_personalization": [("1", "2026-11-30T10:00:00Z"), ("2", "2026-12-02T18:00:00Z")]}


def decision(layer, name, version, kind, *, evs, evidence, fire, extra, rule):
    """One decision row; None if it would fire after now. id is stable, so re-running adds nothing."""
    at = max([fire] + [parse(e["observed_at"]) for e in evidence]) + LAG
    if at > NOW:
        return None
    # the campaign and the account name as known when the decision was made, so the Worker's queue order cannot change them (a booth export can land after an inbound lead's grading)
    badge = first(evs, lambda e: e["event_name"] == "badge_scan" and parse(e["observed_at"]) <= at)
    row = {"v": V, "kind": "decision", "observed_at": iso(at), "layer": layer, "funnels": [project_of([e for e in evs if parse(e["observed_at"]) <= at])],
           "decided_at": iso(at), "decided_by": {"kind": kind, "name": name, "version": version},
           "evidence": [e["id"] for e in evidence],
           "input_snapshot": {"id": "snap_" + sha([e["id"] for e in evidence] + [iso(at)])[:16], "as_of": iso(at),
                              "event_count": len(evidence)},
           "resolution": {"rule_id": rule_id(rule), "horizon_at": None, "rule": rule},
           "subject": {"account_ref": evs[0]["account_key"], "account_name": badge["fields"]["company"] if badge else None,
                       "people": [evs[0]["person_key"]]}, **extra}
    target = extra.get("target_event") or extra.get("stall_event")
    return finish(row, "dc_" + sha([layer, name, version, target])[:20])


def history(name, cal=None):
    """[(version, live from, revised instructions or None)]: VERSION_HISTORY (or the registry's one version), then the
    versions the calibration loop promoted (cal = calibrate.promoted(log))."""
    base = [(v, since, None) for v, since in VERSION_HISTORY.get(name) or [(REGISTRY[name]["version"], None)]]
    return base + [(c["version"], c["since"], c["instructions"]) for c in (cal or {}).get(name, [])]


def current(name, cal=None):
    return history(name, cal)[-1][0]


def _versions(name, step, cal=None):
    """(version, fire, instructions) for each version that grades this step: the old one only for steps seen before the
    next went live, the newest for all of them (from when it went live)."""
    hist, seen = history(name, cal), parse(step["observed_at"])
    for i, (v, since, ins) in enumerate(hist):
        if i + 1 < len(hist) and seen >= parse(hist[i + 1][1]):
            continue
        yield v, max(seen, parse(since)) if since else seen, ins


def _eval(name, evs, evidence, target, passed, rationale, fire, judged=None, version=None):
    reg = REGISTRY[name]
    return decision("eval", name, version or reg["version"], "model" if judged else "rule", evs=evs, evidence=evidence, fire=fire,
                    rule=REVIEW, extra={"target_event": target["id"], "passed": passed,
                                        "rationale": rationale, "judge": judged})


def reply_answered(evs, provider, cal=None):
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


def _judge(name, provider, inputs, version=None, revised=None):
    pid, pv, prompt = prompts.judge_prompt(name, inputs, revised, version)
    out = judge(provider, name, prompt, inputs)
    return out, {"provider": provider.name, "model": provider.model, "prompt_id": pid, "prompt_version": pv}


def _judged(name, evs, provider, cal, evidence, step, inputs):
    """One LLM judge on one step: a result per version live for it (a calibrated version reads its own instructions)."""
    for v, fire, ins in _versions(name, step, cal):
        out, meta = _judge(name, provider, inputs, v, ins)
        yield _eval(name, evs, evidence, step, out["passed"], out["rationale"], fire, meta, version=v)


def demo_covered_booth_pain(evs, provider, cal=None):
    note = first(evs, lambda e: e["event_name"] == "booth_note")
    for call in (e for e in evs if e["event_name"] == "call"):
        if not note:
            return
        ours = call["fields"]["by"]
        inputs = {"booth_note": note["fields"]["text"],
                  "rep_lines": [{"at_s": x["at_s"], "text": x["text"]} for x in call["fields"]["excerpts"] if x["speaker"] == ours],
                  "prospect_lines": [{"at_s": x["at_s"], "text": x["text"]} for x in call["fields"]["excerpts"] if x["speaker"] != ours]}
        yield from _judged("demo_covered_booth_pain", evs, provider, cal, [note, call], call, inputs)


def _llm_spans(evs, agent):
    return (e for e in evs if e["event_name"] == "llm" and e["fields"]["agent"] == agent and e["fields"]["status"] == "ok")


def grounded_in_inputs(evs, provider, cal=None):
    for c in _llm_spans(evs, "research-agent"):
        yield from _judged("grounded_in_inputs", evs, provider, cal, [c], c, {"inputs": c["fields"]["inputs"], "output": c["fields"]["output"]})


def persona_match(evs, provider, cal=None):
    for c in _llm_spans(evs, "ai-sdr"):
        yield from _judged("persona_match", evs, provider, cal, [c], c, {"title": c["fields"]["inputs"]["title"], "draft": c["fields"]["output"]})


def icp_fit(evs, provider, cal=None):
    for c in _llm_spans(evs, "account-scorer"):
        n, got = c["fields"]["inputs"]["engineers"], c["fields"]["output"][0]
        for v, fire, _ in _versions("icp_fit", c):
            want = icp_grade(n, v)
            yield _eval("icp_fit", evs, [c], c, got == want, f"{n} engineers is grade {want} under ICP v{v}; the scorer said {got}.", fire, version=v)


def _triage(evs):
    for c in _llm_spans(evs, "reply-triage"):
        yield c, c["fields"]["inputs"], json.loads(c["fields"]["output"])


def reply_classified(evs, provider, cal=None):
    for c, i, o in _triage(evs):
        yield from _judged("reply_classified", evs, provider, cal, [c], c, {"reply": i["reply"], "label": o["class"]})


def right_owner(evs, provider, cal=None):
    for c, i, o in _triage(evs):
        yield _eval("right_owner", evs, [c], c, o["route_to"] == i["account_owner"],
                    f'Routed to {o["route_to"]}; the account owner in HubSpot is {i["account_owner"]}.', parse(c["observed_at"]))


def no_false_promise(evs, provider, cal=None):
    for c, i, o in _triage(evs):
        hit = [x for x in PROMISES if x in o["draft"].lower()]
        yield _eval("no_false_promise", evs, [c], c, not hit, f'The draft promises "{hit[0]}".' if hit else "No promise from the list.",
                    parse(c["observed_at"]))


def grounded_personalization(evs, provider, cal=None):
    for c in _llm_spans(evs, "ai-sdr"):
        i, draft = c["fields"]["inputs"], c["fields"]["output"].lower()
        pains = [w for w in PAIN_WORDS if w in (i["booth_note"] or "").lower()]
        tool = next((t for t in TOOLS if t in i["research"]), None)
        named = [w for w in pains if w in draft] + ([tool] if tool and tool.lower() in draft else [])
        show = bool(i["show"]) and i["show"].lower() in draft
        for v, fire, _ in _versions("grounded_personalization", c):
            ok = bool(named) or (v == "1" and show)
            why = f"names {', '.join(named)}" if named else "names the show only" if show else "names nothing about this lead"
            yield _eval("grounded_personalization", evs, [c], c, ok, f"Booth pain: {', '.join(pains) or 'none'}; tool: {tool}. The draft {why}.",
                        fire, version=v)


EVALUATORS = [reply_answered, demo_covered_booth_pain, grounded_in_inputs, persona_match, icp_fit, reply_classified, right_owner,
              no_false_promise, grounded_personalization]
JUDGES = {"demo_covered_booth_pain": demo_covered_booth_pain, "grounded_in_inputs": grounded_in_inputs, "persona_match": persona_match,
          "reply_classified": reply_classified}  # the LLM judges: the ones the calibration loop can re-tune


def judge_inputs(name, evs):
    """{step id: the inputs judge `name` reads on that step}, for one lead: the evaluator run with a recorder for a model."""
    seen, out = [], {}

    class Recorder:
        name, model = "recorder", "recorder"

        def complete(self, prompt, task=None, temperature=None):
            seen.append(task[1])
            return '{"passed": true, "rationale": "recorded"}'
    for r in JUDGES[name](evs, Recorder()):
        if r:
            out[r["target_event"]] = seen[-1]
    return out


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


def evaluate(log, provider, cal=None):
    """Every evaluator over every lead; cal = the calibrated versions (calibrate.promoted), graded from when each went live."""
    from shape_b.replay import view
    rows = []
    for _, evs in sorted(by_person(view(log, NOW).events).items()):
        rows += [r for fn in EVALUATORS for r in fn(evs, provider, cal) if r]
    return rows
