"""api/openapi.yaml parses as written: an unquoted comma in a flow-style description splits it into a stray key, which
the contract suite only finds after a 16-minute run (2026-12-08, `agreed: {..., description: Of those, steps ...}`)."""
import unittest
from pathlib import Path

import yaml

SPEC = Path(__file__).resolve().parents[2] / "api" / "openapi.yaml"
NAMED = {"properties", "paths", "examples", "responses"}  # maps whose keys are names, where a space is legal


def stray_keys(x, parent=""):
    if isinstance(x, dict):
        for k, v in x.items():
            if isinstance(k, str) and " " in k and parent not in NAMED:
                yield k
            yield from stray_keys(v, str(k))
    elif isinstance(x, list):
        for v in x:
            yield from stray_keys(v, parent)


class TestOpenapiSpec(unittest.TestCase):
    def test_no_description_split_into_a_stray_key(self):
        self.assertEqual(list(stray_keys(yaml.safe_load(SPEC.read_text(encoding="utf-8")))), [])

    def test_the_check_catches_an_unquoted_comma(self):
        self.assertEqual(list(stray_keys(yaml.safe_load("a: {type: integer, description: Of those, steps here}"))), ["steps here"])


if __name__ == "__main__":
    unittest.main()
