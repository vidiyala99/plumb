"""Versioned prompts: the LLM-judge evaluators' and the playground's. A judge must answer JSON {"passed", "rationale"}."""
import json

ANSWER = '\n\nINPUT\n{inputs}\n\nAnswer only JSON: {{"passed": true|false, "rationale": "..."}}'

JUDGES = {
    "demo_covered_booth_pain": ("judge-demo-pain", "v3",
        "You grade a sales call. The booth note records the pain the prospect named at the booth. Did the rep, in their "
        "own lines, speak to that pain: say or show how we address it? Paraphrase counts, and so does answering it "
        "after the prospect raised it again. It does not count to restate the note and move on, to mention it in "
        "passing with nothing about how, to defer it to a later call, or to address a different problem that shares "
        "words or a product area with it. If the note names more than one pain, the main one must be covered. "
        "Quote the booth note and the rep line you relied on." + ANSWER),
    "grounded_in_inputs": ("judge-grounded", "v2",
        "You check a research agent's summary of a sales lead before a rep uses it in an email. The inputs are "
        "everything the agent was given: booth_note is what this lead told our rep at our booth (at show, when given), "
        "title is the lead's title, sources are what the agent read. A source like 'careers page: 85 engineers listed' "
        "gives the company's engineer headcount; 'N open roles' gives openings.\n\n"
        "Fail the summary only if it states something about the lead or their company that the inputs do not support: "
        "a name, number, date, vendor, tool, event, title or quote that is missing from the inputs or different; a "
        "field misread (for example openings read as headcount, or a date moved); something in progress stated as done; or an "
        "inference stated as fact.\n\n"
        "These are supported and must not fail it: paraphrase and pronouns (their, the team); rounding marked with "
        "about or ~; saying we met the lead at the show or that the lead said the booth note; plainly joining two "
        "inputs about the same company (Acme runs Cursor with about 85 engineers); a hedged inference (likely, suggests) that names its grounds; a generic "
        "description of a well-known tool; advice to our rep.\n\n"
        "Quote each unsupported claim, or say there is none." + ANSWER),
    "persona_match": ("judge-persona", "v2",
        "You check a first-touch sales email against the recipient's title. Leaders (titles with VP, Director, Head, "
        "CTO, Chief or Manager) buy for a team: the draft should pitch what their team or org gets (speed, quality, "
        "cost, risk, control) and ask about the team or org. Every other title is a hands-on engineer: the draft "
        "should pitch what changes in their own PRs, editor, terminal or CI, and ask them to try it.\n\n"
        "Judge the framing (whose outcome, and what the ask is), not the topic. Naming what the product does or "
        "catches (regressions, null checks, review comments) is fine for a leader when the payoff is the team's, and "
        "so is offering that they or their engineers can try it first. Judge the main pitch, not one clause. Fail when "
        "a leader's main pitch is personal tool use (your own workflow, editor setup, a side project), when an "
        "engineer is pitched org budgets, rollout or reporting, or when the draft pitches no one." + ANSWER),
    "reply_classified": ("judge-reply-class", "v1",
        "You check how an AI SDR's reply triage classified a lead's reply to our email. The classes: interested (they "
        "want a call, a pilot, times or a price), question (they ask about the product before going further), not_now "
        "(they decline or defer). Judge the reply's intent, not its punctuation. Pass when the label is the class the "
        "reply belongs to; fail otherwise, and say which class it is." + ANSWER),
}

PLAYGROUND = {
    "followup-draft": {
        "v1": "Write a short follow-up email to {first_name} ({title}, {company}). Our last email ({last_sent_at}): "
              "{last_subject}. They have not replied. Ask if they want a quick look.",
        "v2": "Write a short follow-up email to {first_name} ({title}, {company}). At the booth they said: \"{booth_note}\". "
              "Our last email ({last_sent_at}) got no reply. Quote their own words, ask one question about that pain, "
              "no meeting ask.",
    }
}


# The calibration loop (workspace/calibrate.py): a model drafts revised judge instructions from her labels.
CALIBRATE = ("You maintain the instructions of an LLM judge that grades an AI SDR's work. The workspace owner labelled "
             "some of its verdicts wrong. Revise the instructions so the judge agrees with her on cases like these, "
             "without changing how it judges other cases. Keep every rule that still holds; add or change as little as "
             "you can.\n\nCURRENT INSTRUCTIONS\n{instructions}\n\nWHERE SHE DISAGREED (the judge's inputs, its verdict, "
             "and the verdict she says is right)\n{examples}\n\nAnswer only the revised instructions, as plain text.")


def instructions(name):
    """A built-in judge's instructions: its template without the answer format."""
    return JUDGES[name][2].removesuffix(ANSWER)


def judge_prompt(name, inputs, revised=None, version=None):
    """revised: a calibrated version's instructions (calibrate.py), graded as prompt v<version>."""
    pid, v, template = JUDGES[name]
    if revised is not None:
        v, template = "v" + version, revised.replace("{", "{{").replace("}", "}}") + ANSWER
    return pid, v, template.format(inputs=json.dumps(inputs, indent=1, ensure_ascii=False))
