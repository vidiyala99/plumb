"""Loop 1 (briefs/judge-calibration-loop.md): an LLM judge that disagrees with her labels re-tunes itself.

  trigger  agreement with her labels < 80% on >= 20 labels (the current version's verdicts on the steps she labelled)
  split    each labelled step is tune or held-out by a seeded hash of its id: stable across runs and machines
  draft    a model revises the judge's instructions from up to 8 tune-split disagreements
  score    the current version's stored verdicts and the draft's verdicts on the held-out steps, against her labels
  promote  only if held-out agreement rises >= 5 points, nothing she marked right goes wrong, and >= 10 are held out

Everything but draft and score's judge calls is pure. Those calls run at temperature 0 and are recorded by
sha(provider, model, temperature, prompt) in `calls`: a rerun replays them, so a replayed loop decides byte for byte the
same. One run appends one `calibration` decision row per attempt; a promoted row IS the new version (old kept; a
correction row reverts it), so nothing is live until that single row is written. The row id is the attempt (check,
version, her labels): a rerun on the same labels adds nothing, and a run that crashed before the row resumes from the
recorded calls. The Worker's api/worker/src/calibrate.ts is a port; the contract tests compare both.
"""
import json

from common.canon import iso, rule_id, sha

from . import evaluators, prompts
from .traces import by_person

MIN_LABELS, TRUST_PCT = 20, 80
HELD_OUT_PCT, SEED = 40, "calibration-v1"
GAIN_PTS, MIN_HELD_OUT, MAX_EXAMPLES = 5, 10, 8
LOOP = {"kind": "rule", "name": "calibration", "version": "1"}


def labelled(decisions, outcomes, name, version):
    """Her labels carried to `version`: one row per step she labelled that `version` graded, sorted by step id.
    expected = the verdict her label says is right (the labelled verdict if she marked it right, else its opposite);
    passed = this version's verdict on that step. A step labelled more than once keeps its latest label."""
    labels = {o["decision_id"]: o for o in outcomes if o["result"]["kind"] == "review"}  # later rows win, as in readout
    mine = [d for d in decisions if d["layer"] == "eval" and d["decided_by"]["name"] == name]
    want = {}
    for d in mine:
        o = labels.get(d["id"])
        k = o and (o["resolved_at"], d["id"])
        if o and (d["target_event"] not in want or k > want[d["target_event"]][0]):
            want[d["target_event"]] = (k, d["passed"] == o["result"]["right"])
    cur = {d["target_event"]: d for d in mine if d["decided_by"]["version"] == version}
    return [{"span_id": s, "expected": want[s][1], "passed": cur[s]["passed"], "rationale": cur[s]["rationale"]}
            for s in sorted(want) if s in cur]


def agreed(rows):
    return sum(r["passed"] == r["expected"] for r in rows)


def trigger(rows):
    return len(rows) >= MIN_LABELS and 100 * agreed(rows) < TRUST_PCT * len(rows)


def held_out(span_id):
    return int(sha([SEED, span_id])[:8], 16) * 100 < HELD_OUT_PCT * 2 ** 32


def gate(rows):
    """rows: held-out steps with expected, before (current verdict) and after (draft verdict). -> (promote, reason)."""
    n, before, after = len(rows), sum(r["before"] == r["expected"] for r in rows), sum(r["after"] == r["expected"] for r in rows)
    broke = sum(r["before"] == r["expected"] != r["after"] for r in rows)
    if n < MIN_HELD_OUT:
        return False, f"Only {n} of her labels were held out; judging a change needs {MIN_HELD_OUT}."
    if broke:
        return False, f"It got {broke} held-out {'label' if broke == 1 else 'labels'} wrong that the current version gets right."
    if 100 * (after - before) < GAIN_PTS * n:
        return False, f"It agreed on {after} of {n} held-out labels, against {before} now; a change needs {GAIN_PTS} points more."
    return True, f"It agreed on {after} of {n} held-out labels, up from {before}, and got none wrong that the current version gets right."


def change(old, new):
    """What the draft changed, in one line."""
    return new[len(old):].strip() if new.startswith(old) else "Rewrote the instructions."


def call(provider, calls, prompt, task):
    """One model call at temperature 0, recorded by hash; a recorded call is replayed, never re-run."""
    h = sha([provider.name, provider.model, 0, prompt])
    if h not in calls:
        calls[h] = provider.complete(prompt, task, temperature=0)
    return h, calls[h]


def promoted(log, now=None):
    """{check: [{version, since, instructions}]}: the versions the loop promoted, oldest first (corrected rows excluded)."""
    from common.canon import NOW
    from shape_b.replay import view
    out = {}
    for d in sorted((d for d in view(log, now or NOW).decisions if d["layer"] == "calibration" and d["promoted"]),
                    key=lambda d: (d["decided_at"], d["id"])):
        out.setdefault(d["name"], []).append({"version": d["version"], "since": d["decided_at"], "instructions": d["candidate"]["instructions"]})
    return out


def attempt(name, version, rows):
    """The row id of one attempt: this check, this version, these labels."""
    return "dc_" + sha(["calibration", name, version, [[r["span_id"], r["expected"]] for r in rows]])[:20]


def run(log, provider, now, calls):
    """Calibrate every LLM judge that needs it, as known at `now`. -> new calibration rows (none if nothing changed)."""
    from shape_b.replay import view
    from .connectors import finish
    v = view(log, now)
    cal, done = promoted(log, now), {d["id"] for d in v.decisions if d["layer"] == "calibration"}
    people = by_person(v.events)
    person_of = {e["id"]: e["person_key"] for e in v.events}
    out = []
    for name in evaluators.JUDGES:
        hist = evaluators.history(name, cal)
        ver = hist[-1][0]
        rows = labelled(v.decisions, v.outcomes, name, ver)
        rid = attempt(name, ver, rows)
        if not trigger(rows) or rid in done:
            continue
        ins = hist[-1][2] if hist[-1][2] is not None else prompts.instructions(name)
        inputs = {}
        for s in {person_of[r["span_id"]] for r in rows}:
            inputs.update(evaluators.judge_inputs(name, people[s]))
        tune = [r for r in rows if not held_out(r["span_id"])]
        held = [r for r in rows if held_out(r["span_id"])]
        verdict = lambda b: "pass" if b else "fail"  # noqa: E731
        examples = [{"inputs": inputs[r["span_id"]], "judge_said": verdict(r["passed"]), "judge_why": r["rationale"],
                     "she_says": verdict(r["expected"])} for r in tune if r["passed"] != r["expected"]][:MAX_EXAMPLES]
        prompt = prompts.CALIBRATE.replace("{examples}", json.dumps(examples, indent=1, ensure_ascii=False)).replace("{instructions}", ins)
        h, draft = call(provider, calls, prompt, ("calibrate_draft", {"name": name, "instructions": ins, "examples": examples}))
        draft = draft.strip()
        new = str(max(int(x[0]) for x in hist) + 1)
        same = next((x[0] for x in hist if (x[2] if x[2] is not None else prompts.instructions(name)) == draft), None)
        scored = []
        if same is None:
            for r in held:
                _, _, p = prompts.judge_prompt(name, inputs[r["span_id"]], draft, new)
                ch, text = call(provider, calls, p, (name, inputs[r["span_id"]]))
                got = json.loads(text)
                if not isinstance(got.get("passed"), bool) or not got.get("rationale"):
                    raise ValueError(f"calibration judge {name}: answer missing passed/rationale")  # no silent verdict
                scored.append({"span_id": r["span_id"], "expected": r["expected"], "before": r["passed"], "after": got["passed"], "call": ch})
            ok, reason = gate(scored)
        else:
            ok, reason = False, (f"The draft is version {same}'s instructions; nothing to change." if same == ver else
                                 f"The draft is version {same}'s instructions again.")
        at = iso(now)
        ev = sorted(r["span_id"] for r in rows)
        row = {"v": "b1", "kind": "decision", "observed_at": at, "layer": "calibration", "funnels": ["all"], "decided_at": at,
               "decided_by": LOOP, "evidence": ev,
               "input_snapshot": {"id": "snap_" + sha(ev + [at])[:16], "as_of": at, "event_count": len(ev)},
               "resolution": {"rule_id": rule_id(evaluators.REVIEW), "horizon_at": None, "rule": evaluators.REVIEW},
               "name": name, "from_version": ver, "version": new if ok else None, "promoted": ok, "reason": reason,
               "labels": {"n": len(rows), "agreed": agreed(rows)},
               "split": {"seed": SEED, "held_out_pct": HELD_OUT_PCT, "tune": [r["span_id"] for r in tune], "held_out": [r["span_id"] for r in held]},
               "candidate": {"hash": sha([draft])[:16], "instructions": draft, "change": change(ins, draft),
                             "model": {"provider": provider.name, "model": provider.model, "temperature": 0}, "call": h},
               "held_out": {"n": len(held), "before": sum(r["passed"] == r["expected"] for r in held),
                            "after": sum(r["after"] == r["expected"] for r in scored) if scored else None, "steps": scored}}
        out.append(finish(row, rid))
    return out


def summary(d):
    """The latest attempt as GET /evaluators shows it: the gate's numbers and the steps that changed."""
    h = d["held_out"]
    return {"id": d["id"], "at": d["decided_at"], "from_version": d["from_version"], "version": d["version"], "promoted": d["promoted"],
            "reason": d["reason"], "change": d["candidate"]["change"], "model": d["candidate"]["model"],
            "labels": d["labels"]["n"], "tune": len(d["split"]["tune"]), "held_out": h["n"], "before": h["before"], "after": h["after"],
            "changed": [{"span_id": s["span_id"], "right": s["after"] == s["expected"]} for s in h["steps"] if s["before"] != s["after"]]}
