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
from workspace import annotations, calibrate, channels, evaluators, experiments, incidents, monitors, outcomes, prompts, providers, readout, synth, traces  # noqa: E402
from workspace.connectors import CONNECTED  # noqa: E402
from workspace.synth import OUR_DOMAIN  # noqa: E402

OUT = API / "worker" / "src" / "registry.json"


def build():
    return {
        "generated_from": "backend/workspace (scripts/export_registry.py)",
        "sample_now": iso(NOW), "connected": iso(CONNECTED), "our_domain": OUR_DOMAIN,
        "limits": readout.LIMITS,
        "experiments": experiments.EXPERIMENTS, "experiment_limits": experiments.LIMITS,
        "experiment_rules": {"outcome_days": experiments.OUTCOME_DAYS, "deal_days": experiments.DEAL_DAYS},
        "evaluators": [{"name": n, **r} for n, r in evaluators.REGISTRY.items()],
        "evaluator_versions": evaluators.VERSION_HISTORY, "icp_tiers": synth.ICP_TIERS, "promises": list(synth.PROMISES), "tools": synth.TOOLS,
        "monitors": [{"name": n, **r} for n, r in monitors.REGISTRY.items()],
        "annotation_queue": annotations.QUEUE,
        "rules": {"push": RULES["push"], "drop": RULES["drop"]},
        "playground_prompts": prompts.PLAYGROUND["followup-draft"],
        "judges": {n: {"prompt_id": pid, "version": v, "template": tpl} for n, (pid, v, tpl) in prompts.JUDGES.items()},
        "judge_answer": prompts.ANSWER, "calibrate_prompt": prompts.CALIBRATE, "stub_drafts": providers.STUB_DRAFTS, "stub_buying": providers.BUYING,
        "calibration": {"min_labels": calibrate.MIN_LABELS, "trust_pct": calibrate.TRUST_PCT, "held_out_pct": calibrate.HELD_OUT_PCT,
                        "seed": calibrate.SEED, "gain_pts": calibrate.GAIN_PTS, "min_held_out": calibrate.MIN_HELD_OUT,
                        "max_examples": calibrate.MAX_EXAMPLES, "loop": calibrate.LOOP},
        "review_rule": evaluators.REVIEW, "stall_rule": STALL_RULE, "lag_s": int(evaluators.LAG.total_seconds()),
        "topics": list(evaluators.TOPICS), "pain_words": list(providers.PAIN_WORDS), "leader_words": list(providers.LEADER_WORDS),
        "stages": list(outcomes.STAGES), "stage_of": outcomes.STAGE_OF, "stall_after_h": outcomes.STALL_AFTER_H,
        "outcomes": list(outcomes.OUTCOMES),
        "funnels": channels.FUNNELS, "funnel_of_source": traces.FUNNEL_OF_SOURCE, "source_tool": traces.SOURCE_TOOL, "untraced": list(traces.UNTRACED), "incident_actions": incidents.ACTIONS,
        "channel_rates": channels.RATES, "channel_rules": {"week_days": channels.WEEK_DAYS, "base_days": channels.BASE_DAYS, "drop": channels.DROP,
                                                           "z": channels.Z, "small": channels.SMALL, "min_acted": channels.MIN_ACTED, "min_converted": channels.MIN_CONVERTED,
                                                           "signal_act_days": channels.SIGNAL_ACT_DAYS, "signal_outcome_days": channels.SIGNAL_OUTCOME_DAYS,
                                                           "signal_deal_days": channels.SIGNAL_DEAL_DAYS},
        "deal_stages": list(outcomes.DEAL_STAGES), "deal_outcomes": list(outcomes.DEAL_OUTCOMES), "free_mail": list(traces.FREE_MAIL),
    }


def text():
    return json.dumps(build(), indent=1, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    OUT.write_text(text(), encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")
