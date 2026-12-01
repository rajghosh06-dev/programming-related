#!/usr/bin/env python3
"""Validate external URLs and relative links used in README markdown/image links."""

from __future__ import annotations

import email.utils
import http.client
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[2]
README_PATHS = [ROOT / "README.md", ROOT / ".github" / "profile" / "README.md"]
TIMEOUT_SECONDS = 12
MAX_ATTEMPTS = 4
BASE_BACKOFF_SECONDS = 1.0
MAX_BACKOFF_SECONDS = 15.0
MAX_RETRY_AFTER_SECONDS = 30.0

URL_PATTERN = re.compile(r"https?://[^\s)\"]+")
MD_LINK_PATTERN = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
SOFT_FAIL_HOSTS = {"linkedin.com", "www.linkedin.com"}
SOFT_FAIL_STATUSES = {403, 429, 999}
TRANSIENT_STATUSES = {408, 425, 429, 500, 502, 503, 504}
HEAD_FALLBACK_STATUSES = {400, 403, 405, 501}
USER_AGENT = "programming-related-readme-validator"


@dataclass(frozen=True)
class UrlCheckResult:
    """Structured result for a single URL validation."""

    url: str
    ok: bool
    status: int | None
    error: str | None
    category: str  # "ok", "warning_soft_fail", "warning_temporary", "permanent", "invalid"
    attempts: int


def extract_urls(text: str) -> list[str]:
    urls = URL_PATTERN.findall(text)
    unique: list[str] = []
    for url in urls:
        if url not in unique:
            unique.append(url)
    return unique


def extract_relative_links(text: str) -> list[str]:
    links = MD_LINK_PATTERN.findall(text)
    relative: list[str] = []
    for link in links:
        target = link.strip()
        if not target:
            continue
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        if target.startswith("<") and target.endswith(">"):
            target = target[1:-1].strip()
        if target not in relative:
            relative.append(target)
    return relative


def parse_retry_after(
    header_value: str | None,
    *,
    now: float | None = None,
    max_seconds: float = MAX_RETRY_AFTER_SECONDS,
) -> float | None:
    """Parse a Retry-After header (seconds or HTTP-date) into a bounded delay."""
    if not header_value:
        return None
    raw = header_value.strip()
    if not raw:
        return None

    try:
        seconds = float(raw)
        return max(0.0, min(seconds, max_seconds))
    except ValueError:
        pass

    try:
        target_dt = email.utils.parsedate_to_datetime(raw)
        if target_dt.tzinfo is None:
            target_dt = target_dt.replace(tzinfo=timezone.utc)
        current_ts = time.time() if now is None else now
        delta = target_dt.timestamp() - current_ts
        return max(0.0, min(delta, max_seconds))
    except (TypeError, ValueError, OverflowError):
        return None


def compute_backoff(attempt: int, retry_after_header: str | None = None) -> float:
    """Compute bounded delay before the next retry attempt (1-indexed)."""
    parsed_retry = parse_retry_after(retry_after_header)
    if parsed_retry is not None:
        return parsed_retry
    exponential = BASE_BACKOFF_SECONDS * (2 ** max(0, attempt - 1))
    return min(exponential, MAX_BACKOFF_SECONDS)


def _is_soft_fail(host: str, status: int | None) -> bool:
    return host in SOFT_FAIL_HOSTS and status in SOFT_FAIL_STATUSES


def _send_request(
    url: str,
    method: str,
    timeout: float,
    opener: Callable[..., object],
) -> tuple[bool, int | None, str | None, str | None]:
    """Perform a single HTTP request; returns (ok, status, error, retry_after)."""
    headers = {"User-Agent": USER_AGENT}
    request = urllib.request.Request(url, headers=headers, method=method)
    with opener(request, timeout=timeout) as response:
        status = getattr(response, "status", 200)
        return 200 <= status < 400, status, None, None


def check_url(
    url: str,
    *,
    max_attempts: int = MAX_ATTEMPTS,
    timeout: float = TIMEOUT_SECONDS,
    sleep_fn: Callable[[float], None] = time.sleep,
    opener: Callable[..., object] = urllib.request.urlopen,
) -> UrlCheckResult:
    """Validate an HTTP/HTTPS URL with HEAD-first, GET fallback, and bounded retries."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return UrlCheckResult(
            url=url,
            ok=False,
            status=None,
            error=f"Unsupported or malformed URL: {url}",
            category="invalid",
            attempts=0,
        )

    host = parsed.netloc.lower()
    attempts_limit = max(1, max_attempts)
    last_status: int | None = None
    last_error: str | None = None

    for attempt in range(1, attempts_limit + 1):
        retry_after_header: str | None = None
        should_retry = False

        for method in ("HEAD", "GET"):
            try:
                ok, status, err, _ = _send_request(url, method, timeout, opener)
                if ok:
                    return UrlCheckResult(
                        url=url,
                        ok=True,
                        status=status,
                        error=None,
                        category="ok",
                        attempts=attempt,
                    )
                last_status = status
                last_error = err or f"Unexpected HTTP status: {status}"
                return UrlCheckResult(
                    url=url,
                    ok=False,
                    status=last_status,
                    error=last_error,
                    category="permanent",
                    attempts=attempt,
                )
            except urllib.error.HTTPError as error:
                last_status = error.code
                last_error = str(error)

                if method == "HEAD" and error.code in HEAD_FALLBACK_STATUSES:
                    continue

                if _is_soft_fail(host, error.code):
                    return UrlCheckResult(
                        url=url,
                        ok=False,
                        status=error.code,
                        error=str(error),
                        category="warning_soft_fail",
                        attempts=attempt,
                    )

                if error.code in TRANSIENT_STATUSES:
                    retry_after_header = error.headers.get("Retry-After") if error.headers else None
                    should_retry = True
                    break

                return UrlCheckResult(
                    url=url,
                    ok=False,
                    status=error.code,
                    error=str(error),
                    category="permanent",
                    attempts=attempt,
                )
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as error:
                last_status = None
                last_error = str(error)
                should_retry = True
                break
            except ValueError as error:
                return UrlCheckResult(
                    url=url,
                    ok=False,
                    status=None,
                    error=str(error),
                    category="invalid",
                    attempts=attempt,
                )

        if should_retry and attempt < attempts_limit:
            delay = compute_backoff(attempt, retry_after_header)
            if delay > 0:
                sleep_fn(delay)
            continue

        if should_retry:
            return UrlCheckResult(
                url=url,
                ok=False,
                status=last_status,
                error=last_error or "Temporary availability error",
                category="warning_temporary",
                attempts=attempt,
            )

    return UrlCheckResult(
        url=url,
        ok=False,
        status=last_status,
        error=last_error or "Unknown error",
        category="warning_temporary",
        attempts=attempts_limit,
    )


def validate_readmes(
    readme_paths: list[Path] | None = None,
    *,
    root: Path = ROOT,
    checker: Callable[[str], UrlCheckResult] | None = None,
) -> tuple[
    list[UrlCheckResult],
    list[UrlCheckResult],
    list[UrlCheckResult],
    list[UrlCheckResult],
    list[tuple[Path, str]],
]:
    """Collect and validate URLs and relative links across target README files."""
    paths = README_PATHS if readme_paths is None else readme_paths
    active_checker = check_url if checker is None else checker
    all_urls: list[str] = []
    relative_failures: list[tuple[Path, str]] = []

    for readme_path in paths:
        if not readme_path.exists():
            continue
        text = readme_path.read_text(encoding="utf-8")
        for url in extract_urls(text):
            if url not in all_urls:
                all_urls.append(url)

        for rel in extract_relative_links(text):
            normalized = rel.split("#", 1)[0].split("?", 1)[0].strip()
            if not normalized:
                continue
            resolved = (readme_path.parent / normalized).resolve()
            if not resolved.exists():
                relative_failures.append((readme_path, rel))

    succeeded: list[UrlCheckResult] = []
    warnings: list[UrlCheckResult] = []
    permanent_failures: list[UrlCheckResult] = []
    invalid_failures: list[UrlCheckResult] = []

    for url in all_urls:
        result = active_checker(url)
        if result.ok:
            succeeded.append(result)
        elif result.category in {"warning_soft_fail", "warning_temporary"}:
            warnings.append(result)
        elif result.category == "invalid":
            invalid_failures.append(result)
        else:
            permanent_failures.append(result)

    return succeeded, warnings, permanent_failures, invalid_failures, relative_failures


def main() -> int:
    succeeded, warnings, permanent_failures, invalid_failures, relative_failures = validate_readmes()
    total_urls = len(succeeded) + len(warnings) + len(permanent_failures) + len(invalid_failures)

    if warnings:
        print("README asset validation warnings (non-blocking):")
        for item in warnings:
            print(
                f"- [{item.category}] {item.url} | status={item.status} "
                f"| attempts={item.attempts} | error={item.error}"
            )

    if relative_failures:
        print("README relative-link validation failed:")
        for readme_path, rel in relative_failures:
            try:
                display_path = readme_path.relative_to(ROOT)
            except ValueError:
                display_path = readme_path
            print(f"- {display_path} | broken target={rel}")

    if invalid_failures:
        print("README invalid or unsupported URLs detected:")
        for item in invalid_failures:
            print(f"- {item.url} | attempts={item.attempts} | error={item.error}")

    if permanent_failures:
        print("README asset validation failed (permanent HTTP errors):")
        for item in permanent_failures:
            print(
                f"- {item.url} | status={item.status} "
                f"| attempts={item.attempts} | error={item.error}"
            )

    if relative_failures or invalid_failures or permanent_failures:
        return 1

    if warnings:
        print(
            f"README asset validation passed with {len(warnings)} warning(s) "
            f"({len(succeeded)}/{total_urls} URLs verified)."
        )
    else:
        print(f"README asset validation passed ({len(succeeded)}/{total_urls} URLs verified).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
