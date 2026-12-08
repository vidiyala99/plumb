"""Every on-screen number a shape does not reproduce, and why. Tests fail if this list is wrong in either direction.

Kinds:
  undefined     - the number needs a term no owner call defines
  sample        - the prototype states a total; the rows behind it are not in the sample
  no-rule       - the layer has no owner-set rule for 'right', and no past rows
  contradiction - the rows compute a different number, because the page's number disagrees with the owner's
                  rules or with the page's own data
  display       - a page layout choice, not a fact
None of the gaps is 'the format cannot hold it'; each says what is missing instead.
"""
import re

GAPS = [
    (r"^reinvent\.scoreboard\.converted$", "undefined",
     "'converted so far' is defined by none of the four owner calls and the sample names no converted lead. "
     "A defined outcome kind would make it a count of outcome rows."),
    (r"^(reinvent|selfserve)\.traces\.shown$", "display",
     "How many traces the page samples into its list; the rows hold every traced account."),
    (r"^selfserve\.traces\.total$", "sample", "311 trials is a stated total; the sample has 5 trial traces."),
    (r"^(reinvent|selfserve)\.leaks\.(total_money|.*\.(money|leads|accounts|more))$", "sample",
     "Money, lead and account counts need every member and its deal size. The leak decisions hold their members, "
     "but the page names 2 of 14, 1 of 11 and 2 of 9 members (self-serve 1 of 64, 1 of 23)."),
    (r"^(reinvent|selfserve)\.leaks\..*\.series$", "sample",
     "The daily size needs a leak decision per day (or each member's stall time); the sample has one decision per leak."),
    (r"^reinvent\.record\.(traces|leaks)\.", "no-rule",
     "Owner call 2 defines 'right' for Queue verdicts only. The stall and leak layers carry the page's own wording as "
     "their rule, and the sample gives totals (38 of 48, 31 of 34) with no past stall or leak rows."),
    (r"^reinvent\.record\.(experiments|changes)\.by_period$", "sample",
     "The page pairs shipped tests with event periods by list position. All three shipped after the last event and "
     "no row ties a change to a period."),
    (r"^reinvent\.record\.(queue\.(k_n|pct|by_period)|misses|missed_named)$", "contradiction",
     "The page scores verdicts by other rules than owner call 2. Push: the page counts any reply as right (22 of 31), "
     "the call needs a meeting within 14 days (12 of 31). Keep warm: the page counts the 6 who came back on their own "
     "as misses, the call counts engaging within 30 days as right, and the other 48 never engaged. Drop: Grayline "
     "replied 32 days after the verdict, outside the 30-day window, so the call scores that Drop right. Under the "
     "pre-registered rules the same outcomes give 58 of 125 (46%), 67 misses (19 Push, 48 Keep warm, 0 Drop)."),
    (r"^reinvent\.record\.cal$", "undefined",
     "Nothing says what the odds are odds of. The fixture registers 'reply within 30 days'; the page's 5% row counts "
     "Grayline's reply at day 32, so under the registered target that row is 1 of 40 (3%), not 2 of 40."),
    (r"^reinvent\.experiments\.replay\.(meetings|rate_pct)$", "contradiction",
     "The replay's baseline of 12 meetings counts Push meetings only. Three Keep warm leads in the page's own miss "
     "list booked calls (Marrow Finance, Oakline, Kestrel Cloud), so the 125 leads had at least 15 meetings (12.0%)."),
]

# Cold-by recomputed from the cited event + the cooling curve, where the page's 'days left' disagrees.
# Sample-data inconsistency: these four rows show a pricing visit 1 hour after the scan, yet more days left than
# that visit + 10 days gives. The stored cold_by (the scorer's output) still reproduces the page.
COLD_BY_DISAGREES = {"Hollis Freight": (5, 6), "Tern Analytics": (5, 7), "Slate Harbor": (5, 9), "Dunmore Tech": (4, 8)}


def gap_for(key):
    for pattern, kind, reason in GAPS:
        if re.search(pattern, key):
            return kind, reason
    return None
