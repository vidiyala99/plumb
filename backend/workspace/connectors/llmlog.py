"""LLM-call logs: her AI SDR's agents (llm/calls.jsonl) and our playground runs (playground/runs.jsonl), one shape.
A call names its prompt id + version, usage, cost, latency, status, its parent call, and the CRM contact or Gmail
message it worked on. `byok` is the provider the user chose for a playground run; no key is ever in a record."""
from . import event, load, seen_at

SYSTEMS = ("llm-log", "playground")
FILES = {"llm-log": ("llm", "calls.jsonl"), "playground": ("playground", "runs.jsonl")}


def rows(raw):
    email_of = {c["id"]: c["properties"]["email"].lower() for c in load(raw / "hubspot" / "contacts.json")["results"]}
    out = []
    for system, (folder, name) in FILES.items():
        path = raw / folder / name
        for c in load(path) if path.exists() else []:
            out.append(event("llm", {
                "agent": c["agent"], "provider": c["provider"], "model": c["model"], "prompt_id": c["prompt"]["id"],
                "prompt_version": c["prompt"]["version"], "inputs": c["input"], "output": c["output"],
                "tokens_in": c["usage"]["input_tokens"], "tokens_out": c["usage"]["output_tokens"], "cost_usd": c["cost_usd"],
                "latency_ms": c["latency_ms"], "status": c["status"], "error": c["error"], "byok": c.get("byok")},
                system=system, source_ref=f"{system}:{c['id']}", unit="activity", raw_row=c, occurred=c["created_at"],
                observed=seen_at(c["created_at"], 1),
                person=None if system == "playground" else email_of.get(c["links"]["hubspot_contact_id"])))
    return out


def keys(ev):
    c = ev["raw"]["row"]
    return [f"llm:{c['id']}"] + ([f"drafted:gmail:{c['links']['gmail_message_id']}"] if c["links"].get("gmail_message_id") else [])


def parents(ev):
    c = ev["raw"]["row"]
    return [f"llm:{c['parent_call_id']}"] if c.get("parent_call_id") else [f"hs:contact:{c['links']['hubspot_contact_id']}"]
