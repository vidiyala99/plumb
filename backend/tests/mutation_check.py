"""Switch off one validator rule at a time and confirm the behaviour tests notice.

Run from backend/: python -m tests.mutation_check. Exit code 1 if any rule can be removed with every test still passing.
"""
import io
import sys
import unittest

from shape_a import validate as val_a
from shape_b import validate as val_b
from tests import test_shapes

REJECT_RULES = ["evidence_exists", "no_duplicate_row", "no_edit", "outcome_after_decision", "outcome_rule_matches",
                "correction_target_exists", "appended_in_time_order", "outcome_kind_matches_rule"]
SHAPES = {"A": (val_a, test_shapes.TestShapeA), "B": (val_b, test_shapes.TestShapeB)}


def failures(case):
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(case)
    result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)
    return sorted(t.id().rsplit(".", 1)[1] for t, _ in result.failures + result.errors)


def main():
    survived = []
    for shape, (val, case) in SHAPES.items():
        base = failures(case)
        print(f"shape {shape}, nothing disabled: {len(base)} failing")
        for rule in [r for r in REJECT_RULES if r in val.RULES]:
            kept = val.RULES[rule]
            val.RULES[rule] = lambda *a: []
            try:
                failed = failures(case)
            finally:
                val.RULES[rule] = kept
            print(f"shape {shape}, {rule} disabled: {len(failed)} failing -> {', '.join(failed) or 'NONE (rule untested)'}")
            if not failed:
                survived.append((shape, rule))
    return 1 if survived else 0


if __name__ == "__main__":
    sys.exit(main())
