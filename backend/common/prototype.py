"""The prototype's data and the numbers it puts on screen.

prototype.json is written by extract.cjs from portal/triage/index.html. load() re-hashes the same slice of
index.html and refuses a stale snapshot, so the tests always compare against the page as it is now.
screen_numbers() applies the page's own formulas (worth, pct, pplCount, the so-far gap) to that data.
"""
import hashlib
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
INDEX = HERE.parents[1] / "portal" / "triage" / "index.html"
SNAPSHOT = HERE / "prototype.json"
START, END = "const VIEWS = [", "const sheet = document.getElementById('sheet');"


def load():
    html = INDEX.read_text(encoding="utf-8").replace("\r\n", "\n")
    block = html[html.index(START):html.index(END)]
    data = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    if hashlib.sha256(block.encode("utf-8")).hexdigest() != data["source_sha256"]:
        raise RuntimeError("prototype.json is stale: run `node common/extract.cjs "
                           "../portal/triage/index.html common/prototype.json` from backend/")
    return data


def pct(k, n):
    return int(k / n * 100 + 0.5)  # JS Math.round on positive numbers


def _num(text):
    return float(re.search(r"[+-]?\d+(?:\.\d+)?", text).group())


def screen_numbers(p=None):
    p = p or load()
    out = {}
    head, rules = p["header_html"], p["rules_html"]
    hb = lambda label: int(re.search(rf"<b>(\d+)</b>{label}", head).group(1))  # noqa: E731
    out.update({"reinvent.scoreboard.scanned": hb("scanned"), "reinvent.scoreboard.push": hb("Push"),
                "reinvent.scoreboard.keep": hb("Keep warm"), "reinvent.scoreboard.drop": hb("Drop"),
                "reinvent.scoreboard.converted": hb("converted so far")})
    m = re.search(r"(\d+)</b> Push became (\d+) replies and (\d+) meetings", head)
    out.update({"reinvent.held.push": int(m[1]), "reinvent.held.push_replied": int(m[2]),
                "reinvent.held.push_meetings": int(m[3])})
    m = re.search(r"(\d+)</b> Keep warm, (\d+) came back", head)
    out.update({"reinvent.held.keep": int(m[1]), "reinvent.held.keep_came_back": int(m[2])})
    m = re.search(r"(\d+)</b> Drop, (\d+) replied later", head)
    out.update({"reinvent.held.drop": int(m[1]), "reinvent.held.drop_replied_later": int(m[2])})
    m = re.search(r"(\d+) people handled by your rules</strong><span>(\d+) Drop: (\d+) closed .*?and (\d+) moved .*?"
                  r"(\d+) nurture", rules)
    out.update({"reinvent.rules.handled": int(m[1]), "reinvent.rules.drop": int(m[2]),
                "reinvent.rules.closed": int(m[3]), "reinvent.rules.moved": int(m[4]),
                "reinvent.rules.nurture": int(m[5])})

    for fid in ("reinvent", "selfserve"):
        d = p["D"][fid]
        accts = d["accounts"]
        for a in accts:
            k = f"{fid}.queue.{a['company']}"
            out.update({k + ".worth": a["worth"], k + ".now": a["now"], k + ".act": a["act"], k + ".deal": a["deal"],
                        k + ".days": a["days"]})
        for t in accts + d["extraTraces"]:
            if t["steps"] and all("at" in s for s in t["steps"]) and not any(s["src"] == "Rule" for s in t["steps"]):
                out[f"{fid}.traces.{t['company']}.gaps_h"] = [round(b["at"] - a["at"], 2)
                                                             for a, b in zip(t["steps"], t["steps"][1:])]
        out[f"{fid}.queue.count"] = len(accts)
        out[f"{fid}.queue.top"] = [a["company"] for a in sorted(accts, key=lambda a: -a["worth"])][:7]
        out[f"{fid}.traces.stalled"] = sum(1 for t in accts + d["extraTraces"] if t["status"] == "stalled")
        out[f"{fid}.traces.total"] = d["traceTotal"]
        out[f"{fid}.traces.shown"] = len(accts) + len(d["extraTraces"])
        out[f"{fid}.leaks.count"] = len(d["leaks"])
        out[f"{fid}.leaks.total_money"] = sum(l["money"] for l in d["leaks"])
        for l in d["leaks"]:
            k = f"{fid}.leaks.{l['name']}"
            out.update({k + ".money": l["money"], k + ".leads": l["leads"], k + ".accounts": l["accounts"],
                        k + ".series": l["series"], k + ".more": l["leads"] - len(l["members"]),
                        k + ".flagged": bool(l.get("disagree"))})
        offs = [row[3] for row in d["done"]]
        for name, _, _, off in d["done"]:
            out[f"{fid}.experiments.done.{name}.off_by"] = off
        changes = d["changes"]
        out[f"{fid}.changes.kept"] = [int(x) for x in re.match(r"(\d+) of (\d+)", d["changeCheck"]).groups()]
        for c in changes:
            out[f"{fid}.changes.{c['name']}.alarm"] = bool(c.get("alarm"))
        rows = {r[0]: r for r in d["record"]["rows"]}
        out[f"{fid}.record.experiments.off_by"] = _num(rows["Experiments"][2])
        if offs:
            out[f"{fid}.experiments.mean_off_by"] = round(sum(offs) / len(offs), 1)
        if fid == "reinvent":
            out[f"{fid}.record.queue.k_n"] = [int(x) for x in re.match(r"(\d+) of (\d+)", rows["Queue"][3]).groups()]
            out[f"{fid}.record.queue.pct"] = _num(rows["Queue"][2])
            out[f"{fid}.record.queue.by_period"] = [_num(x) for x in rows["Queue"][4]]
            out[f"{fid}.record.traces.k_n"] = [int(x) for x in re.match(r"(\d+) of (\d+)", rows["Traces"][3]).groups()]
            out[f"{fid}.record.traces.by_period"] = [_num(x) for x in rows["Traces"][4]]
            out[f"{fid}.record.leaks.k_n"] = [int(x) for x in re.match(r"(\d+) of (\d+)", rows["Leaks"][3]).groups()]
            out[f"{fid}.record.leaks.by_period"] = [_num(x) for x in rows["Leaks"][4]]
            out[f"{fid}.record.experiments.by_period"] = [_num(x) for x in rows["Experiments"][4]]
            out[f"{fid}.record.changes.by_period"] = rows["Changes"][4]
            out[f"{fid}.record.cal"] = [[s, n, k, pct(k, n)] for s, n, k in d["record"]["cal"]]
            ml = re.match(r"(\d+) misses out of (\d+): (\d+) Push .*?(\d+) Keep warm .*?(\d+) Drop", d["record"]["missLead"])
            out[f"{fid}.record.misses"] = [int(x) for x in ml.groups()]
            out[f"{fid}.record.missed_named"] = len(d["record"]["misses"])

    # Queue people (the page's pplCount and its console.assert)
    accts = p["ACCOUNTS"]
    ppl = lambda v=None: sum(len(a["people"]) + (a.get("more") or 0) for a in accts if not v or a["verdict"] == v)  # noqa: E731
    out.update({"reinvent.queue.people": ppl(), "reinvent.queue.people_push": ppl("push"),
                "reinvent.queue.people_keep": ppl("keep")})

    # Experiments (armRows, exp-read, replay metrics)
    r = p["D"]["reinvent"]["running"]
    out["reinvent.experiments.running.arms"] = [[a["n"], a["k"], pct(a["k"], a["n"])] for a in r["arms"]]
    out["reinvent.experiments.running.so_far_pts"] = pct(r["arms"][0]["k"], r["arms"][0]["n"]) - pct(r["arms"][1]["k"], r["arms"][1]["n"])
    out["reinvent.experiments.running.predicted_pts"] = r["predicted"]
    out["reinvent.experiments.running.funnels"] = sorted(k for k, d in p["D"].items() if d["running"] and d["running"]["id"] == r["id"])
    rp = {m[0]: m for m in p["D"]["reinvent"]["replay"]["metrics"]}
    out["reinvent.experiments.replay.meetings"] = [int(rp["Meetings"][1]), int(rp["Meetings"][2])]
    out["reinvent.experiments.replay.replies"] = [int(rp["Replies"][1]), int(rp["Replies"][2])]
    out["reinvent.experiments.replay.rate_pct"] = [_num(rp["Meeting rate"][1]), _num(rp["Meeting rate"][2])]
    flips = p["D"]["reinvent"]["replay"]["flips"]
    out["reinvent.experiments.replay.flips"] = [sum(f[2] == "win" for f in flips), sum(f[2] == "loss" for f in flips)]
    out["reinvent.experiments.replay.leads"] = int(re.search(r"the (\d+) leads", p["D"]["reinvent"]["replay"]["scope"])[1])
    return out
