# Judge calibration (2026-12-07, Runware anthropic:claude@haiku-5.5)

96 hand-labelled cases (32 per judge, 16 pass / 16 fail), splits tune 50 / heldout 22 / heldout_b 24 (heldout_b written
after first held-out run). Real path: providers.OpenAICompatible + judge() + prompts.judge_prompt. `python run.py summary`
rebuilds every number without calls (orchestrator re-ran it 13:33). 345 calls, 259,597 tokens.

| Judge | v1 all (FP/FF) | v2 sample 1 | v2 repeat | Bar 90% |
|---|---|---|---|---|
| demo_covered_booth_pain (v2 -> v3) | 1 false pass | 32/32 | 31/32 | yes |
| grounded_in_inputs (v1 -> v2) | 18/32 (0/12)* | 30/32 (0/2) | 27/32 (0/5) | not reliably |
| persona_match (v1 -> v2) | 32/32 | 32/32 | 32/32 | yes (v1 also) |
| All 96 | 86.5% (1/12) | 97.9% (0/2) | 93.8% (0/6) | |

*v1 grounded per split: tune 56%, heldout 75%, heldout_b 62.5%.
v2: 0 false passes in 192 verdicts; every remaining error is a false fail (stricter than a human).
Noise: 2 samples per case; 4 of 96 verdicts flipped between samples, so per-judge differences under ~2 cases are noise.

Remaining: grnd-03/07/19 ("about 120 engineers on Copilot" from "team uses Copilot"): root cause is the research agent's
source string; fix the string, not the prompt. pain-05: v3's "main pain" sentence likely over-splits. Labels are one
labeller's; cases are written, not from her data. Replacement prompt text: prompts_v2.py lines 4-38; version bumps
demo 2->3, grounded 1->2, persona 1->2.
