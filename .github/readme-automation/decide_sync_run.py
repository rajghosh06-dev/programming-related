#!/usr/bin/env python3
"""Determine whether the README sync workflow should execute for the current trigger."""

from __future__ import annotations

import os
import sys

# Map explicit cron expressions from .github/workflows/sync-readme.yml to run reasons.
# 18:29 UTC on the 1st of every month = 23:59 IST.
SCHEDULED_CRONS: dict[str, str] = {
    "29 18 1 * *": "monthly-run",
}


def decide_run(event_name: str, schedule: str = "") -> tuple[bool, str]:
    """Return (should_run, reason) for a GitHub Actions event trigger."""
    normalized_event = event_name.strip()
    normalized_schedule = schedule.strip()

    if normalized_event != "schedule":
        reason = "manual-dispatch" if normalized_event == "workflow_dispatch" else f"event-{normalized_event or 'unknown'}"
        return True, reason

    if normalized_schedule in SCHEDULED_CRONS:
        return True, SCHEDULED_CRONS[normalized_schedule]

    # Never skip a scheduled run due to zero commits; surface unexpected crons explicitly.
    return True, "scheduled-unlisted-cron"


def main() -> int:
    event_name = os.environ.get("GITHUB_EVENT_NAME", "")
    schedule = os.environ.get("GITHUB_EVENT_SCHEDULE", "")
    should_run, reason = decide_run(event_name, schedule)
    print(f"should_run={'true' if should_run else 'false'}")
    print(f"reason={reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
