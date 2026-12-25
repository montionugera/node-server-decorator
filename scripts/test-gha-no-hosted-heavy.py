#!/usr/bin/env python3
"""Regression guard for GitHub Actions workflows in montionugera/node-server-decorator.

Enforces:
1. Every workflow under .github/workflows/*.{yml,yaml} is valid YAML.
2. Zero workflows trigger on `pull_request_target` or `workflow_run`.
3. Zero non-allowlisted jobs run on GitHub-hosted runners (`ubuntu-*`, `macos-*`, `windows-*`).
4. Every self-hosted / `vars.CI_RUNNER` job in a `pull_request`-triggered workflow
   carries a fail-closed fork-PR guard preventing untrusted fork PRs from executing
   on self-hosted runners in this PUBLIC repository.
"""

from __future__ import annotations

import pathlib
import re
import sys
from typing import Any

import yaml

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"

# Strictly lightweight publish/release-only jobs (zero compile/test/build) explicitly
# allowlisted to remain on GitHub-hosted runners. Currently empty because every job
# in all 8 workflows (including ci-node.yml publish, smoke, and release) performs
# install/build/compile/pack/smoke work.
ALLOWLISTED_HOSTED_LIGHT_JOBS: set[tuple[str, str]] = set()

FORBIDDEN_TRIGGERS = {"pull_request_target", "workflow_run"}
HOSTED_RUNNER_RE = re.compile(r"\b(?:ubuntu|macos|windows)-[a-z0-9._-]+\b", re.IGNORECASE)
FORK_GUARD_CLAUSE = (
    "github.event_name != 'pull_request' || "
    "github.event.pull_request.head.repo.full_name == github.repository"
)


def extract_triggers(doc: dict[str, Any]) -> set[str]:
    """Return trigger event names from a parsed GitHub Actions workflow."""
    # PyYAML (YAML 1.1) parses bare `on:` as boolean True.
    raw_on = doc["on"] if "on" in doc else doc.get(True)
    if isinstance(raw_on, str):
        return {raw_on}
    if isinstance(raw_on, list):
        return {str(item) for item in raw_on}
    if isinstance(raw_on, dict):
        return {str(k) for k in raw_on.keys()}
    return set()


def flatten_runs_on(runs_on: Any) -> list[str]:
    if isinstance(runs_on, str):
        return [runs_on]
    if isinstance(runs_on, list):
        return [str(item) for item in runs_on]
    if isinstance(runs_on, dict):
        values: list[str] = []
        for v in runs_on.values():
            values.extend(flatten_runs_on(v))
        return values
    return []


def uses_self_hosted_or_ci_runner(runs_on: Any) -> bool:
    tokens = flatten_runs_on(runs_on)
    joined = " ".join(tokens)
    return "vars.CI_RUNNER" in joined or "self-hosted" in joined


def has_hosted_runner(runs_on: Any) -> str | None:
    for token in flatten_runs_on(runs_on):
        match = HOSTED_RUNNER_RE.search(token)
        if match:
            return match.group(0)
    return None


def _split_top_level(expr: str, operator: str) -> list[str]:
    """Split a GHA expression on a top-level binary operator (outside parens/quotes)."""
    parts: list[str] = []
    depth = 0
    in_single = False
    buf: list[str] = []
    i = 0
    n = len(expr)
    op_len = len(operator)

    while i < n:
        ch = expr[i]
        if ch == "'":
            in_single = not in_single
            buf.append(ch)
            i += 1
            continue
        if not in_single:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth = max(0, depth - 1)
            elif depth == 0 and expr[i : i + op_len] == operator:
                parts.append("".join(buf).strip())
                buf = []
                i += op_len
                continue
        buf.append(ch)
        i += 1
    parts.append("".join(buf).strip())
    return parts


def _strip_outer_parens(expr: str) -> str:
    s = expr.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        in_single = False
        wraps_all = True
        for idx, ch in enumerate(s):
            if ch == "'":
                in_single = not in_single
            elif not in_single:
                if ch == "(":
                    depth += 1
                elif ch == ")":
                    depth -= 1
                    if depth == 0 and idx != len(s) - 1:
                        wraps_all = False
                        break
        if wraps_all:
            s = s[1:-1].strip()
        else:
            break
    return s


def is_fork_pr_fail_closed(if_expr: Any) -> bool:
    """Verify that `if:` requires the fork-PR guard on every evaluation path.

    Rejects missing `if:`, bypass via top-level `||` outside the guard, and
    expressions missing `github.event.pull_request.head.repo.full_name == github.repository`.
    """
    if not isinstance(if_expr, str):
        return False
    expr = if_expr.strip()
    if expr.startswith("${{") and expr.endswith("}}"):
        expr = expr[3:-2].strip()
    if not expr:
        return False

    # Normalize whitespace for matching the exact guard clause.
    def norm(s: str) -> str:
        return re.sub(r"\s+", " ", _strip_outer_parens(s))

    # A top-level `||` outside the guard itself could bypass the fork check.
    # If the entire expression IS the guard, it is fail-closed.
    if norm(expr) == FORK_GUARD_CLAUSE:
        return True

    # Otherwise, split on top-level `&&`: at least one top-level conjunct must
    # be the fail-closed fork-PR guard (and there must be no unparenthesized
    # top-level `||` that short-circuits around the `&&` chain).
    if len(_split_top_level(expr, "||")) > 1:
        return False

    conjuncts = _split_top_level(expr, "&&")
    for conjunct in conjuncts:
        if norm(conjunct) == FORK_GUARD_CLAUSE:
            return True
    return False


def main() -> int:
    workflow_files = sorted(
        p for p in WORKFLOWS_DIR.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
    )
    if not workflow_files:
        print(f"FAIL: no workflow files found under {WORKFLOWS_DIR}", file=sys.stderr)
        return 1

    errors: list[str] = []
    checked_jobs = 0

    for wf_path in workflow_files:
        rel = wf_path.relative_to(REPO_ROOT).as_posix()
        try:
            doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        except yaml.YAMLError as exc:
            errors.append(f"{rel}: invalid YAML: {exc}")
            continue

        if not isinstance(doc, dict):
            errors.append(f"{rel}: top-level YAML document must be a mapping")
            continue

        triggers = extract_triggers(doc)
        bad_triggers = triggers & FORBIDDEN_TRIGGERS
        if bad_triggers:
            errors.append(
                f"{rel}: forbidden workflow trigger(s) found: {sorted(bad_triggers)}"
            )

        has_pr_trigger = "pull_request" in triggers
        jobs = doc.get("jobs") or {}
        if not isinstance(jobs, dict) or not jobs:
            errors.append(f"{rel}: workflow defines no jobs")
            continue

        for job_id, job in jobs.items():
            if not isinstance(job, dict):
                continue
            checked_jobs += 1
            runs_on = job.get("runs-on")

            # Reusable workflow calls (`uses:`) have no runs-on; skip runner check for them.
            if runs_on is None and "uses" in job:
                continue

            hosted = has_hosted_runner(runs_on)
            if hosted and (wf_path.name, job_id) not in ALLOWLISTED_HOSTED_LIGHT_JOBS:
                errors.append(
                    f"{rel}: job '{job_id}' uses unallowlisted GitHub-hosted runner '{hosted}' "
                    f"(runs-on={runs_on!r})"
                )

            if has_pr_trigger and uses_self_hosted_or_ci_runner(runs_on):
                if_expr = job.get("if")
                if not is_fork_pr_fail_closed(if_expr):
                    errors.append(
                        f"{rel}: job '{job_id}' runs on self-hosted/vars.CI_RUNNER in a "
                        f"pull_request workflow without a fail-closed fork-PR guard "
                        f"(if={if_expr!r})"
                    )

    if errors:
        print("FAIL: GitHub Actions runner/security guard failed:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"PASS: checked {len(workflow_files)} workflow files and {checked_jobs} jobs "
        f"(allowlisted hosted light jobs: {len(ALLOWLISTED_HOSTED_LIGHT_JOBS)})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
