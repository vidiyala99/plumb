# Shape A vs shape B: facts for the judge

Goal: a storage format that every number on the prototype's screen (`portal/triage/index.html`) can be computed from,
and whose track record cannot be quietly rewritten. This file states facts measured on 2026-12-07; it makes no pick.

- **A**: `shape_a/`. Two stores. `events.jsonl` is the event log, a view you can rebuild from raw. `decisions.jsonl` is
  append-only and holds four row kinds: decision, action, outcome, correction.
- **B**: `shape_b/`. One append-only `log.jsonl` with five row kinds: event, decision, action, outcome, correction.

Both are built from the same converter output (`common/facts.py`). Both reuse the same arithmetic (`common/numbers.py`)
and the same schema engine (`common/jsonschema_lite.py`). Each shape owns only its schema, validator, converter and
replay view.

Rerun everything from `backend/`:
`python -m unittest discover -s . -t .`, `python -m tests.mutation_check`, `python -m shape_a.replay`,
`python -m shape_b.replay [YYYY-MM-DD]`.

## Size

| | A | B |
|---|---|---|
| Rows in the fixture | 417 event + 553 decision-log (249 decision, 170 action, 134 outcome) = 970 | 970 (417 event, 249 decision, 170 action, 134 outcome) |
| Fixture bytes | 809,295 | 788,244 |
| Schema lines | 261 | 261 (63 lines differ after normalising) |
| Validator lines, code only | 99 | 91 |
| Cross-row rules | 13 | 13 |
| Replay view lines, code only | 26 | 22 |
| Converter lines, code only | 86 | 85 |

A's fixture is larger because every cited event is stored as `{event_id, content_hash}`. B stores only the id.

## Rules: where each is enforced

| Rule | A | B |
|---|---|---|
| Evidence points at an existing event | Looks the id up in the other store | Looks the id up in the same log and checks the row is an event |
| Duplicate re-import (same record, same id, no new row) | Event id = hash(system, source_ref, unit, raw hash) | Same, plus `mapping_version` in the hash |
| Edited decision (same id, new content) | `no_edit` over the decision log | `no_edit` over the one log |
| Outcome dated before its decision | Same check in both shapes | Same check in both shapes |
| Outcome judged by another rule than the pre-registered one | `rule_id` = hash of the rule body, stored on the decision; the outcome must carry it | Same |
| Correction must reference an existing row | Corrections can target decision-log rows only. Events are fixed by a rebuild, not by corrections | Corrections can target any row, events included |
| A row may only point at rows above it | Not expressible across the two stores. A uses time instead (`evidence_known_at_decision`: cited event observed by the decision time) | `refs_point_backwards`, by position, plus the same time check |
| Event log uses one mapping at a time | `one_mapping_version` | Not a rule: old and new mappings sit side by side, the old ones cancelled |

Mutation check (`tests/mutation_check.py`): each of the six reject rules was switched off in turn, in each shape.
Each time, exactly the test for that rule failed (12 of 12 mutations caught). With nothing switched off, 0 tests fail.

**Same gap in both shapes.** Neither validator detects a single row rewritten in place inside the file. Only a write
made through `append()` is checked against what is already there. This was measured: rewrite one decision's verdict
and recompute its hash, and validation returns `[]` in A and in B. The same is true for one event row. In A, an
in-place event edit does show up in `drift()`, because the evidence pins no longer match. In B it shows up nowhere.
"Cannot be quietly rewritten" therefore depends on how the file is stored (an append-only table or permissions, or a
hash chain across rows). Neither shape provides that today.

## Replay "as known on date D"

- Both replay views keep rows with `observed_at` on or before D, then apply the corrections known by D.
  `test_as_known_on_a_past_date` asks for 2026-07-01 and gets the same answer in both: 38 scored verdicts (Platform
  Summit only) and an empty current queue.
- **A**: the event log has no history of its own. On date D it shows the raw rows observed by D, mapped by **today's**
  mapping. If the mapping changed after D, A cannot show the event content a decision saw on D. To get it back you
  must keep the old mapping code and re-run it on the raw rows. The pinned hash tells you the content changed, not what
  it was.
- **B**: event rows are never rewritten, so on date D it shows exactly the rows, under the mapping, that existed on D.
  `test_remapping_appends_new_events_and_cancels_the_old` checks that the view before the remap holds only `m1` events.
- Correction test, both shapes: cancelling Grayline's outcome one hour after now leaves the record at 58 of 125 as
  known now, and moves it to 57 of 124 from then on.

## A wrong event format, rebuilt from raw

Test mapping fix: strip the quote marks from booth notes (`unquote_notes`). It changes 8 events.

| | A (`convert.rebuild`) | B (`convert.remap`) |
|---|---|---|
| Rows written | All 417 event rows rewritten under `m2`, because `one_mapping_version` requires the whole log to move | 16 rows appended: 8 re-mapped events with new ids, and 8 corrections that cancel the old ones and name the replacement |
| Event ids | Unchanged, because the mapping is not part of the id | New for the 8 re-mapped events |
| Decisions | Untouched. All 268 decision-to-event citations now show as drift, because the pin includes `mapping_version`, so a rebuild cannot tell a changed event from an unchanged one | Untouched. They keep citing the old rows, which can still be read |
| Numbers after | Same as before (tested) | Same as before (tested) |

## Numbers the rows cannot reproduce (identical in both shapes)

254 of the page's 299 numbers recompute exactly in both shapes. The two shapes produce the same output dict (292
keys). The other 45 are listed with reasons in `common/gaps.py`. The tests fail if a listed gap starts matching
(the list is stale) or if a difference appears that no gap explains. None of the 45 is "the format cannot hold it".

1. **Contradiction: the track record's "right" rules.** The page shows 109 of 125 (87%), per-event 84/87/89%, and 16
   misses. It scores verdicts by different rules from owner call 2:
   - **Push.** The page counts any reply as right (22 of 31). The call needs a meeting within 14 days (12 of 31).
   - **Keep warm.** The page counts the 6 who came back on their own as misses. The call counts engaging within 30
     days as right, and the other 48 never engaged.
   - **Drop.** Grayline replied 32 days after the verdict, outside the 30-day window, so the call scores that Drop
     as right.

   Under the pre-registered rules, the same outcomes give **58 of 125 (46%)**, per event 50/52/41%, and 67 misses
   (19 Push, 48 Keep warm, 0 Drop).
2. **Contradiction: the replay baseline.** It says 12 meetings (9.6%). Three Keep warm leads on the page's own miss
   list booked calls (Marrow Finance, Oakline, Kestrel Cloud), so the 125 leads had at least 15 meetings (12.0%).
3. **Undefined: what the odds are odds of.** The calibration rows count replies with no time limit. The fixture
   registers "reply within 30 days", so the 5% row is 1 of 40 (3%), not 2 of 40.
4. **Undefined: "9 converted so far".** No owner call defines "converted", and the sample names no converted lead.
5. **Sample gives totals only: leak money, leads, accounts, "and N more", and the daily series** (both funnels). The
   leak decisions do hold their members. But the page names only 2 of 14, 1 of 11 and 2 of 9 members (self-serve: 1
   of 64, 1 of 23), and it has no deal sizes or stall times for the rest.
6. **No rule set: track record for Traces (38 of 48) and Leaks (31 of 34), and their per-event figures.** Owner call
   2 covers Queue verdicts only. Both layers carry the page's own wording as their rule, and the sample has no past
   stall or leak rows.
7. **Sample gives totals only: the per-event split of Experiments and Changes, and 311 self-serve trials.**
8. **Display choice: how many traces the list shows.**

Also found (the page's own numbers match, but the events disagree with them): for Hollis Freight, Tern Analytics,
Slate Harbor and Dunmore Tech, cold-by recomputed from the cited pricing visit plus the 10-day curve gives 5, 5, 5 and
4 days left. The page shows 6, 7, 9 and 8. The `cold_by` stored on each decision reproduces the page.

## Choices the converter made

These are listed in `common/facts.py` `ASSUMPTIONS` and apply to both shapes:
- **Import times.** Badge scans arrive as one CSV import on Thu 18:00.
- **Odds target.** The odds are odds of a reply within 30 days.
- **"Engage".** For Keep warm, "engage" means any inbound reply, meeting, page view or product use.
- **Past events.** Their dates, the verdict mix per event, and the reply and meeting days not stated by the page.
- **Synthetic rows.** Rows standing in for stated counts are marked `{"synthetic": true}` in `raw.row`, with
  `occurred_at` null.
