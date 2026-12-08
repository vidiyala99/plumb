"""Canonical JSON, hashes and times shared by both shapes."""
import hashlib
import json
from datetime import datetime, timedelta, timezone

UTC = timezone.utc
# The prototype's "now": Monday after re:Invent, 09:30 (index.html comments). Booth week started Tue 2026-12-01.
NOW = datetime(2026, 12, 7, 9, 30, tzinfo=UTC)
REINVENT_T0 = datetime(2026, 12, 1, tzinfo=UTC)


def canonical(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha(obj) -> str:
    return hashlib.sha256((obj if isinstance(obj, str) else canonical(obj)).encode("utf-8")).hexdigest()


def content_hash(row: dict) -> str:
    """Hash of everything except the id and the hash itself."""
    return "sha256:" + sha({k: v for k, v in row.items() if k not in ("id", "content_hash")})


def iso(dt: datetime) -> str:
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse(ts: str) -> datetime:
    return datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)


def hours_after(t0: datetime, h: float) -> datetime:
    return t0 + timedelta(hours=h)


def rule_id(rule_body: dict) -> str:
    """A resolution rule is named by its own content, so its window cannot change under the same name."""
    return "rule_" + sha(rule_body)[:16]
