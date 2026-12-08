"""Playground: re-run the follow-up prompt on one stalled lead with a chosen provider and prompt version. Each run is
written as an LLM-call record (same shape as her AI SDR's log) and ingested like any other source. `byok` keeps the
provider and model the user picked; the key stays in her environment and is never in a record."""
import time

from common.canon import NOW, iso, sha

from . import prompts
from .evaluators import first, is_sent
from .providers import from_config
from .traces import by_person

CHOICES = [  # (prompt version, the provider she picked for it)
    ("v1", {"provider": "anthropic", "model": "claude-sonnet-4-5", "base_url": None}),
    ("v2", {"provider": "openai-compatible", "model": "llama-3.3-70b-instruct", "base_url": "https://llm.internal.example/v1"}),
]


def stalled_lead(log, people):
    """The earliest Hot-lead-no-reply alert whose lead has still not written back: the lead the playground opens on."""
    alerts = sorted((r for r in log if r["kind"] == "decision" and r["decided_by"]["name"] == "monitor:hot_no_reply_48h"),
                    key=lambda r: (r["decided_at"], r["id"]))
    return next(p for p in (a["subject"]["people"][0] for a in alerts)
                if not any(e["event_name"] == "email" and e["fields"]["action"] != "sent" for e in people[p]))


def run(log, at, provider=None):
    from shape_b.replay import view
    people = by_person(view(log, NOW).events)
    person = stalled_lead(log, people)
    evs = people[person]
    badge = first(evs, lambda e: e["event_name"] == "badge_scan")["fields"]
    note = first(evs, lambda e: e["event_name"] == "booth_note")
    last = [e for e in evs if is_sent(e)][-1]
    contact = first(evs, lambda e: e["event_name"] == "crm" and e["fields"]["action"] == "contact_created")
    out = []
    for version, cfg in CHOICES:
        p = provider or from_config(cfg)
        variables = {"first_name": badge["person_name"].split()[0], "title": badge["title"], "company": badge["company"],
                     "booth_note": note["fields"]["text"] if note else "(no booth note)",
                     "last_subject": last["fields"]["subject"], "last_sent_at": last["occurred_at"]}
        prompt = prompts.PLAYGROUND["followup-draft"][version].format(**variables)
        t = time.monotonic()
        text = p.complete(prompt, ("followup-draft", {**variables, "_version": version}))
        ms = 0 if p.name == "stub" else int(1000 * (time.monotonic() - t))
        out.append({"id": "pg_" + sha([person, version, cfg])[:16], "created_at": iso(at), "agent": "playground",
                    "provider": p.name, "model": p.model, "prompt": {"id": "followup-draft", "version": version},
                    "input": variables, "output": text,
                    "usage": {"input_tokens": len(prompt) // 4, "output_tokens": len(text) // 4},
                    "cost_usd": 0.0,  # shortcut: live providers are not priced yet; add a per-model price table when one runs
                    "latency_ms": ms, "status": "ok", "error": None,
                    "parent_call_id": None, "links": {"hubspot_contact_id": contact["raw"]["row"]["id"], "gmail_message_id": None},
                    "byok": cfg})
    return out
