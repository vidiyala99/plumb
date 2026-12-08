"""Write worker/src/registry.json from the Python engine's own registries, so the Worker never holds a hand copy.

Run from api/: python scripts/export_registry.py   (the contract tests fail if the file is stale)
"""
import json
import sys
from pathlib import Path

API = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(API.parent / "backend"))

from common.canon import NOW, iso  # noqa: E402
from common.facts import RULES, STALL_RULE  # noqa: E402
from workspace import annotations, evaluators, experiment, monitors, outcomes, prompts, providers, readout, traces  # noqa: E402
from workspace.connectors import CONNECTED  # noqa: E402
from workspace.synth import AE, OUR_DOMAIN  # noqa: E402

OUT = API / "worker" / "src" / "registry.json"


def build():
    return {
        "generated_from": "backend/workspace (scripts/export_registry.py)",
        "sample_now": iso(NOW), "connected": iso(CONNECTED), "our_domain": OUR_DOMAIN,
        "limits": readout.LIMITS,
        "experiment_limits": [readout.LIMITS[2], "AE daily capacity is the most first emails the AE sent on one day in the "
                                                 "dataset; overflow slips one day."],
        "evaluators": [{"name": n, **r} for n, r in evaluators.REGISTRY.items()],
        "monitors": [{"name": n, **r} for n, r in monitors.REGISTRY.items()],
        "annotation_queue": annotations.QUEUE,
        "dataset": experiment.DATASET, "change": experiment.CHANGE, "ae_email": AE["email"],
        "rules": {"push": RULES["push"], "drop": RULES["drop"]},
        "playground_prompts": prompts.PLAYGROUND["followup-draft"],
        "judges": {n: {"prompt_id": pid, "version": v, "template": tpl} for n, (pid, v, tpl) in prompts.JUDGES.items()},
        "review_rule": evaluators.REVIEW, "stall_rule": STALL_RULE, "lag_s": int(evaluators.LAG.total_seconds()),
        "topics": list(evaluators.TOPICS), "pain_words": list(providers.PAIN_WORDS), "leader_words": list(providers.LEADER_WORDS),
        "stages": list(outcomes.STAGES), "stage_of": outcomes.STAGE_OF, "stall_after_h": outcomes.STALL_AFTER_H,
        "outcomes": list(outcomes.OUTCOMES),
        "deal_stages": list(outcomes.DEAL_STAGES), "deal_outcomes": list(outcomes.DEAL_OUTCOMES), "free_mail": list(traces.FREE_MAIL),
    }


def text():
    return json.dumps(build(), indent=1, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    OUT.write_text(text(), encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
