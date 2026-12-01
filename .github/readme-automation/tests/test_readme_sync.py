#!/usr/bin/env python3
"""Unit tests for README asset validation and monthly sync workflow guard."""

from __future__ import annotations

import email.message
import io
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

AUTOMATION_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = Path(__file__).resolve().parents[3]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "sync-readme.yml"

if str(AUTOMATION_DIR) not in sys.path:
    sys.path.insert(0, str(AUTOMATION_DIR))

import decide_sync_run  # noqa: E402
import validate_readme_assets as validator  # noqa: E402


class _FakeResponse:
    def __init__(self, status: int = 200) -> None:
        self.status = status

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        return False


def _make_http_error(
    url: str,
    code: int,
    msg: str = "HTTP Error",
    headers: dict[str, str] | None = None,
) -> urllib.error.HTTPError:
    hdrs = email.message.Message()
    if headers:
        for k, v in headers.items():
            hdrs[k] = v
    return urllib.error.HTTPError(url, code, msg, hdrs, None)


class TestValidateReadmeAssets(unittest.TestCase):
    def test_1_head_returns_200(self) -> None:
        calls: list[str] = []

        def fake_opener(request, timeout=12):
            calls.append(request.get_method())
            return _FakeResponse(200)

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/ok",
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertTrue(result.ok)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.category, "ok")
        self.assertEqual(result.attempts, 1)
        self.assertEqual(calls, ["HEAD"])
        self.assertEqual(sleeps, [])

    def test_2_head_405_falls_back_to_get_200(self) -> None:
        calls: list[str] = []

        def fake_opener(request, timeout=12):
            method = request.get_method()
            calls.append(method)
            if method == "HEAD":
                raise _make_http_error(request.full_url, 405, "Method Not Allowed")
            return _FakeResponse(200)

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/no-head",
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertTrue(result.ok)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.category, "ok")
        self.assertEqual(calls, ["HEAD", "GET"])
        self.assertEqual(sleeps, [])

    def test_3_head_503_then_retry_succeeds(self) -> None:
        attempts = 0

        def fake_opener(request, timeout=12):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise _make_http_error(request.full_url, 503, "Service Unavailable")
            return _FakeResponse(200)

        sleeps: list[float] = []
        result = validator.check_url(
            "https://github.com/rajghosh06-dev/programming-related/blob/main/LICENSE",
            max_attempts=3,
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertTrue(result.ok)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.attempts, 2)
        self.assertEqual(len(sleeps), 1)
        self.assertGreater(sleeps[0], 0)

    def test_4_repeated_503_produces_non_blocking_warning(self) -> None:
        def fake_opener(request, timeout=12):
            raise _make_http_error(request.full_url, 503, "Service Unavailable")

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/flaky",
            max_attempts=3,
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.status, 503)
        self.assertEqual(result.category, "warning_temporary")
        self.assertEqual(result.attempts, 3)
        self.assertEqual(len(sleeps), 2)

        with tempfile.TemporaryDirectory() as tmp:
            readme = Path(tmp) / "README.md"
            readme.write_text("See [License](https://example.com/flaky)\n", encoding="utf-8")
            with mock.patch.object(validator, "README_PATHS", [readme]), mock.patch.object(
                validator, "check_url", return_value=result
            ):
                exit_code = validator.main()
        self.assertEqual(exit_code, 0)

    def test_5_http_429_respects_retry_after(self) -> None:
        attempts = 0

        def fake_opener(request, timeout=12):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise _make_http_error(
                    request.full_url,
                    429,
                    "Too Many Requests",
                    headers={"Retry-After": "4"},
                )
            return _FakeResponse(200)

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/rate-limited",
            max_attempts=3,
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertTrue(result.ok)
        self.assertEqual(result.attempts, 2)
        self.assertEqual(sleeps, [4.0])

    def test_5b_retry_after_is_bounded(self) -> None:
        delay = validator.parse_retry_after("9999")
        self.assertEqual(delay, validator.MAX_RETRY_AFTER_SECONDS)

    def test_6_http_404_remains_blocking_failure(self) -> None:
        def fake_opener(request, timeout=12):
            raise _make_http_error(request.full_url, 404, "Not Found")

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/missing",
            max_attempts=4,
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.status, 404)
        self.assertEqual(result.category, "permanent")
        self.assertEqual(result.attempts, 1)
        self.assertEqual(sleeps, [])

        with tempfile.TemporaryDirectory() as tmp:
            readme = Path(tmp) / "README.md"
            readme.write_text("See [Missing](https://example.com/missing)\n", encoding="utf-8")
            with mock.patch.object(validator, "README_PATHS", [readme]), mock.patch.object(
                validator, "check_url", return_value=result
            ):
                exit_code = validator.main()
        self.assertEqual(exit_code, 1)

    def test_7_http_410_remains_blocking_failure(self) -> None:
        def fake_opener(request, timeout=12):
            raise _make_http_error(request.full_url, 410, "Gone")

        sleeps: list[float] = []
        result = validator.check_url(
            "https://example.com/gone",
            max_attempts=4,
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.status, 410)
        self.assertEqual(result.category, "permanent")
        self.assertEqual(result.attempts, 1)
        self.assertEqual(sleeps, [])

    def test_8_timeout_and_network_errors_retried_then_warn(self) -> None:
        attempts = 0

        def fake_opener_recovers(request, timeout=12):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise TimeoutError("timed out")
            if attempts == 2:
                raise urllib.error.URLError("temporary failure in name resolution")
            return _FakeResponse(200)

        sleeps: list[float] = []
        ok_result = validator.check_url(
            "https://example.com/slow",
            max_attempts=3,
            opener=fake_opener_recovers,
            sleep_fn=sleeps.append,
        )
        self.assertTrue(ok_result.ok)
        self.assertEqual(ok_result.attempts, 3)
        self.assertEqual(len(sleeps), 2)

        def fake_opener_always_timeout(request, timeout=12):
            raise TimeoutError("timed out")

        sleeps_fail: list[float] = []
        warn_result = validator.check_url(
            "https://example.com/unreachable",
            max_attempts=3,
            opener=fake_opener_always_timeout,
            sleep_fn=sleeps_fail.append,
        )
        self.assertFalse(warn_result.ok)
        self.assertIsNone(warn_result.status)
        self.assertEqual(warn_result.category, "warning_temporary")
        self.assertEqual(warn_result.attempts, 3)

    def test_9_linkedin_soft_failure_preserved(self) -> None:
        def fake_opener(request, timeout=12):
            raise _make_http_error(request.full_url, 999, "Request denied")

        sleeps: list[float] = []
        result = validator.check_url(
            "https://www.linkedin.com/in/example/",
            opener=fake_opener,
            sleep_fn=sleeps.append,
        )
        self.assertFalse(result.ok)
        self.assertEqual(result.status, 999)
        self.assertEqual(result.category, "warning_soft_fail")

        with tempfile.TemporaryDirectory() as tmp:
            readme = Path(tmp) / "README.md"
            readme.write_text("See [LI](https://www.linkedin.com/in/example/)\n", encoding="utf-8")
            with mock.patch.object(validator, "README_PATHS", [readme]), mock.patch.object(
                validator, "check_url", return_value=result
            ):
                exit_code = validator.main()
        self.assertEqual(exit_code, 0)

    def test_10_missing_relative_markdown_link_is_blocking_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            readme = Path(tmp) / "README.md"
            readme.write_text("See [Missing File](docs/does-not-exist.md)\n", encoding="utf-8")
            with mock.patch.object(validator, "README_PATHS", [readme]), mock.patch.object(
                validator, "ROOT", Path(tmp)
            ):
                exit_code = validator.main()
        self.assertEqual(exit_code, 1)

    def test_11_duplicate_urls_checked_once(self) -> None:
        checked_urls: list[str] = []

        def fake_checker(url: str) -> validator.UrlCheckResult:
            checked_urls.append(url)
            return validator.UrlCheckResult(url, True, 200, None, "ok", 1)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            r1 = root / "README.md"
            r2 = root / "PROFILE.md"
            r1.write_text(
                "https://example.com/a https://example.com/a https://example.com/b\n",
                encoding="utf-8",
            )
            r2.write_text(
                "https://example.com/a https://example.com/b\n",
                encoding="utf-8",
            )
            validator.validate_readmes([r1, r2], root=root, checker=fake_checker)

        self.assertEqual(checked_urls, ["https://example.com/a", "https://example.com/b"])

    def test_12_malformed_or_unsupported_urls_handled_safely(self) -> None:
        for bad_url in ["", "not-a-url", "ftp://example.com/file", "https://"]:
            result = validator.check_url(bad_url)
            self.assertFalse(result.ok)
            self.assertEqual(result.category, "invalid")
            self.assertEqual(result.attempts, 0)


class TestWorkflowScheduleAndGuard(unittest.TestCase):
    def test_monthly_schedule_runs_even_with_zero_commits(self) -> None:
        should_run, reason = decide_sync_run.decide_run("schedule", "29 18 1 * *")
        self.assertTrue(should_run)
        self.assertEqual(reason, "monthly-run")

    def test_manual_dispatch_runs(self) -> None:
        should_run, reason = decide_sync_run.decide_run("workflow_dispatch", "")
        self.assertTrue(should_run)
        self.assertEqual(reason, "manual-dispatch")

    def test_unlisted_cron_does_not_silently_skip(self) -> None:
        should_run, reason = decide_sync_run.decide_run("schedule", "0 12 * * 0")
        self.assertTrue(should_run)
        self.assertEqual(reason, "scheduled-unlisted-cron")

    def test_workflow_cron_matches_documented_schedule(self) -> None:
        workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn('cron: "29 18 1 * *"', workflow_text)
        self.assertNotIn('cron: "00 00 1 * *"', workflow_text)
        self.assertNotIn("monthly-run-no-commits", workflow_text)
        self.assertIn("decide_sync_run.py", workflow_text)


if __name__ == "__main__":
    unittest.main()
