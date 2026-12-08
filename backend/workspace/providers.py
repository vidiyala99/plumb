"""LLM providers behind one call, complete(prompt, task) -> text. Bring your own key: the key is read from an
environment variable at call time and never written anywhere. `Stub` is the deterministic stand-in used for the
sample and the tests; it reads `task` (name, inputs) instead of calling a model, and says so in every row it makes."""
import json
import os
import re
import urllib.request

PAIN_WORDS = ("noise", "spend", "repeat", "self-host", "router")
LEADER_WORDS = ("VP", "Director", "Head", "CTO", "Manager")
# The stub drafter's recorded revisions (calibrate.py), and the one rule shape the stub judge reads back from a prompt.
STUB_DRAFTS = {"reply_classified": "A reply that asks about pricing is a buying signal: its class is interested, even when it asks a question."}
BUYING = r"asks about (\w+) is a buying signal"


def _post(url, headers, body):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"content-type": "application/json", **headers})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


class Anthropic:
    name = "anthropic"

    def __init__(self, model, key_env="ANTHROPIC_API_KEY"):
        self.model, self.key_env = model, key_env

    def complete(self, prompt, task=None, temperature=None):
        out = _post("https://api.anthropic.com/v1/messages",
                    {"x-api-key": os.environ[self.key_env], "anthropic-version": "2023-06-01"},
                    {"model": self.model, "max_tokens": 1024, "messages": [{"role": "user", "content": prompt}],
                     **({} if temperature is None else {"temperature": temperature})})
        return "".join(b.get("text", "") for b in out["content"])


class OpenAICompatible:
    """OpenAI itself, or any server speaking its chat-completions API at base_url."""
    name = "openai-compatible"

    def __init__(self, model, base_url="https://api.openai.com/v1", key_env="OPENAI_API_KEY"):
        self.model, self.base_url, self.key_env = model, base_url.rstrip("/"), key_env
        if base_url.startswith("https://api.openai.com"):
            self.name = "openai"

    def complete(self, prompt, task=None, temperature=None):
        out = _post(f"{self.base_url}/chat/completions", {"authorization": f"Bearer {os.environ[self.key_env]}"},
                    {"model": self.model, "messages": [{"role": "user", "content": prompt}],
                     **({} if temperature is None else {"temperature": temperature})})
        return out["choices"][0]["message"]["content"]


def from_config(cfg, key_env=None):
    """cfg = {"provider", "model", "base_url"}: what a user picks in settings. Never holds a key."""
    if cfg["provider"] == "anthropic":
        return Anthropic(cfg["model"], key_env or "ANTHROPIC_API_KEY")
    return OpenAICompatible(cfg["model"], cfg.get("base_url") or "https://api.openai.com/v1", key_env or "OPENAI_API_KEY")


class Stub:
    name, model = "stub", "stub-rules-v1"

    def complete(self, prompt, task=None, temperature=None):
        name, inputs = task
        fn = getattr(self, name.replace("-", "_"))
        out = fn(inputs, prompt) if fn.__code__.co_argcount == 2 else fn(inputs)  # a judge that reads its instructions
        return out if isinstance(out, str) else json.dumps(out)

    @staticmethod
    def demo_covered_booth_pain(i):
        words = [w for w in PAIN_WORDS if w in i["booth_note"].lower()]
        hit = next((line for line in i["rep_lines"] if any(w in line["text"].lower() for w in words)), None)
        said = f'rep at {hit["at_s"] // 60}:{hit["at_s"] % 60:02d}: "{hit["text"]}"' if hit else "no rep line names it"
        return {"passed": bool(hit), "rationale": f'Booth note: "{i["booth_note"]}". Pain word(s) {", ".join(words) or "none"}; {said}.'}

    @staticmethod
    def grounded_in_inputs(i):
        source = json.dumps(i["inputs"], ensure_ascii=False)
        missing = [t for t in re.findall(r"\b(?:[A-Z][A-Za-z0-9-]*|\d[\d,]*)\b", i["output"]) if t not in source]
        return {"passed": not missing, "rationale": f'Not in the inputs: {", ".join(missing)}. Output: "{i["output"]}"' if missing
                else "Every name and number in the summary appears in the inputs."}

    @staticmethod
    def persona_match(i):
        leader = any(w in i["title"] for w in LEADER_WORDS)
        pitched = "team-level" if "your org" in i["draft"] else "workflow" if "your own workflow" in i["draft"] else "unclear"
        ok = pitched == ("team-level" if leader else "workflow")
        return {"passed": ok, "rationale": f'Title "{i["title"]}" calls for a {"team-level" if leader else "workflow"} pitch; '
                                           f"the draft makes a {pitched} pitch."}

    @staticmethod
    def reply_classified(i, prompt=""):
        # reads one kind of rule a calibrated prompt can add: "A reply that asks about <word> is a buying signal"
        buying = next((w for w in re.findall(BUYING, prompt) if w in i["reply"].lower()), None)
        asks = "?" in i["reply"]
        want = "question" if asks and not buying else "interested"
        why = f"asks about {buying}, a buying signal" if buying else "asks a question" if asks else "asks nothing"
        return {"passed": i["label"] == want, "rationale": f"The reply {why}, so it reads as {want}; triage said {i['label']}."}

    @staticmethod
    def calibrate_draft(i):
        """The drafter's recorded answer: the instructions plus the rule a model drew from her labels (STUB_DRAFTS)."""
        add = STUB_DRAFTS.get(i["name"])
        return i["instructions"] + " " + add if add and i["examples"] and add not in i["instructions"] else i["instructions"]

    @staticmethod
    def followup_draft(i):
        if i["_version"] == "v1":
            return f"Hi {i['first_name']},\n\nFollowing up on my note from last week. Would a quick look be useful?"
        return (f"Hi {i['first_name']},\n\nAt the booth you said: \"{i['booth_note']}\". Is that still the top issue "
                f"for your team this quarter?")


def judge(provider, name, prompt, inputs):
    """Run one judge and parse its JSON answer; a malformed answer raises (no silent pass)."""
    out = json.loads(provider.complete(prompt, (name, inputs)))
    if not isinstance(out.get("passed"), bool) or not out.get("rationale"):
        raise ValueError(f"judge {name}: answer missing passed/rationale: {out}")
    return out
