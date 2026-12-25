#!/usr/bin/env python3
"""Regression guard for GitHub Actions workflows in montionugera/node-server-decorator.

Enforces:
1. Every workflow under <workflows-dir>/*.{yml,yaml} is valid YAML.
2. Only explicitly allowlisted triggers (`pull_request`, `push`, `schedule`,
   `workflow_dispatch`) are permitted; dangerous triggers (`pull_request_target`,
   `workflow_run`, `pull_request_review`, `pull_request_review_comment`, and any
   other non-allowlisted event) are rejected fail-closed.
3. Fail-closed `runs-on`: every non-allowlisted job must use ONLY the exact
   canonical self-hosted expression `${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}`.
   GitHub-hosted runners (`ubuntu-*`, `macos-*`, `windows-*`), matrix-driven runners
   (`matrix.*` / `strategy.matrix` hosted labels), runner-group dicts (`{group: ...}`),
   case-variant `SELF-HOSTED` labels, and unknown `runs-on` forms are rejected.
4. Reusable workflow calls (`uses:` on jobs) are rejected unless explicitly allowlisted.
5. Every non-allowlisted job in a `pull_request`-triggered workflow carries a
   fail-closed job-level `if:` fork-PR guard as defence-in-depth against untrusted
   fork PRs (repo-level fork-PR approval settings and ephemeral self-hosted runners
   are still required before attaching a self-hosted runner to this PUBLIC repository).
"""

from __future__ import annotations

import argparse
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

# Reusable workflow call jobs (`uses:`) explicitly allowlisted. Currently empty so
# any newly introduced reusable workflow call fails closed until audited.
ALLOWLISTED_REUSABLE_JOBS: set[tuple[str, str]] = set()

ALLOWED_TRIGGERS = {"pull_request", "push", "schedule", "workflow_dispatch"}
FORBIDDEN_TRIGGERS = {
    "pull_request_target",
    "workflow_run",
    "pull_request_review",
    "pull_request_review_comment",
}
CANONICAL_SELF_HOSTED_RUNS_ON = (
    """${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}"""
)
HOSTED_RUNNER_RE = re.compile(r"\b(?:ubuntu|macos|windows)-[a-z0-9._-]+\b", re.IGNORECASE)
MATRIX_REF_RE = re.compile(r"\bmatrix\.", re.IGNORECASE)
FORK_GUARD_CLAUSE = (
    "github.event_name != 'pull_request' || "
    "github.event.pull_request.head.repo.full_name == github.repository"
)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Verify GitHub Actions workflows enforce canonical self-hosted runners, "
            "trigger allowlists, and fail-closed fork-PR guards."
        )
    )
    parser.add_argument(
        "workflows_dir",
        nargs="?",
        type=pathlib.Path,
        default=WORKFLOWS_DIR,
        help="Optional workflows directory to validate (default: .github/workflows).",
    )
    return parser.parse_args(argv)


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
        values: list[str] = []
        for item in runs_on:
            values.extend(flatten_runs_on(item))
        return values
    if isinstance(runs_on, dict):
        values = []
        for v in runs_on.values():
            values.extend(flatten_runs_on(v))
        return values
    return []


def is_canonical_self_hosted_runs_on(runs_on: Any) -> bool:
    return isinstance(runs_on, str) and runs_on == CANONICAL_SELF_HOSTED_RUNS_ON


def uses_self_hosted_or_ci_runner(runs_on: Any) -> bool:
    if isinstance(runs_on, dict):
        return True
    tokens = flatten_runs_on(runs_on)
    joined = " ".join(tokens).lower()
    return "vars.ci_runner" in joined or "self-hosted" in joined


def has_hosted_runner(value: Any) -> str | None:
    for token in flatten_runs_on(value):
        match = HOSTED_RUNNER_RE.search(token)
        if match:
            return match.group(0)
    return None


def _has_balanced_syntax(expr: str) -> bool:
    depth = 0
    in_single = False
    for ch in expr:
        if ch == "'":
            in_single = not in_single
        elif not in_single:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth < 0:
                    return False
    return depth == 0 and not in_single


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
    if expr.startswith("${{") and expr.endswith("}}") and "}}" not in expr[3:-2]:
        expr = expr[3:-2].strip()
    if not expr or not _has_balanced_syntax(expr):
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


def _display_path(wf_path: pathlib.Path, workflows_dir: pathlib.Path) -> str:
    try:
        return wf_path.resolve().relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return wf_path.relative_to(workflows_dir).as_posix()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    workflows_dir = args.workflows_dir

    if not workflows_dir.is_dir():
        print(f"FAIL: workflows directory does not exist: {workflows_dir}", file=sys.stderr)
        return 1

    workflow_files = sorted(
        p for p in workflows_dir.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
    )
    if not workflow_files:
        print(f"FAIL: no workflow files found under {workflows_dir}", file=sys.stderr)
        return 1

    errors: list[str] = []
    checked_jobs = 0

    for wf_path in workflow_files:
        rel = _display_path(wf_path, workflows_dir)
        try:
            doc = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        except yaml.YAMLError as exc:
            errors.append(f"{rel}: invalid YAML: {exc}")
            continue

        if not isinstance(doc, dict):
            errors.append(f"{rel}: top-level YAML document must be a mapping")
            continue

        triggers = extract_triggers(doc)
        if not triggers:
            errors.append(f"{rel}: workflow defines no triggers")
        else:
            bad_triggers = triggers & FORBIDDEN_TRIGGERS
            if bad_triggers:
                errors.append(
                    f"{rel}: forbidden workflow trigger(s) found: {sorted(bad_triggers)}"
                )
            unallowed_triggers = triggers - ALLOWED_TRIGGERS - FORBIDDEN_TRIGGERS
            if unallowed_triggers:
                errors.append(
                    f"{rel}: unallowlisted workflow trigger(s) found: {sorted(unallowed_triggers)}"
                )

        has_pr_trigger = any(t.lower() == "pull_request" for t in triggers)
        jobs = doc.get("jobs") or {}
        if not isinstance(jobs, dict) or not jobs:
            errors.append(f"{rel}: workflow defines no jobs")
            continue

        for job_id, job in jobs.items():
            if not isinstance(job, dict):
                errors.append(f"{rel}: job '{job_id}' must be a mapping")
                continue
            checked_jobs += 1

            # Fail closed on reusable workflow calls (`uses:`) unless explicitly allowlisted.
            if "uses" in job:
                if (wf_path.name, job_id) not in ALLOWLISTED_REUSABLE_JOBS:
                    errors.append(
                        f"{rel}: job '{job_id}' calls unallowlisted reusable workflow "
                        f"(uses={job.get('uses')!r})"
                    )
                if has_pr_trigger and not is_fork_pr_fail_closed(job.get("if")):
                    errors.append(
                        f"{rel}: reusable workflow job '{job_id}' in a pull_request workflow "
                        f"lacks a fail-closed fork-PR guard (if={job.get('if')!r})"
                    )
                continue

            is_allowlisted_hosted = (wf_path.name, job_id) in ALLOWLISTED_HOSTED_LIGHT_JOBS

            # Reject GitHub-hosted labels hidden inside strategy.matrix.
            strategy = job.get("strategy")
            if isinstance(strategy, dict) and "matrix" in strategy:
                matrix_hosted = has_hosted_runner(strategy["matrix"])
                if matrix_hosted and not is_allowlisted_hosted:
                    errors.append(
                        f"{rel}: job '{job_id}' defines GitHub-hosted runner "
                        f"'{matrix_hosted}' in strategy.matrix"
                    )

            runs_on = job.get("runs-on")
            if not is_allowlisted_hosted and not is_canonical_self_hosted_runs_on(runs_on):
                hosted = has_hosted_runner(runs_on)
                if runs_on is None:
                    errors.append(
                        f"{rel}: job '{job_id}' is missing required canonical runs-on"
                    )
                elif isinstance(runs_on, dict):
                    errors.append(
                        f"{rel}: job '{job_id}' uses forbidden runner-group/mapping "
                        f"runs-on={runs_on!r}; only canonical {CANONICAL_SELF_HOSTED_RUNS_ON!r} "
                        f"is allowed"
                    )
                elif hosted:
                    errors.append(
                        f"{rel}: job '{job_id}' uses unallowlisted GitHub-hosted runner "
                        f"'{hosted}' (runs-on={runs_on!r})"
                    )
                elif any(MATRIX_REF_RE.search(tok) for tok in flatten_runs_on(runs_on)):
                    errors.append(
                        f"{rel}: job '{job_id}' uses forbidden matrix-driven "
                        f"runs-on={runs_on!r}; only canonical {CANONICAL_SELF_HOSTED_RUNS_ON!r} "
                        f"is allowed"
                    )
                else:
                    errors.append(
                        f"{rel}: job '{job_id}' uses non-canonical runs-on={runs_on!r}; "
                        f"only {CANONICAL_SELF_HOSTED_RUNS_ON!r} is allowed"
                    )

            if has_pr_trigger and (
                not is_allowlisted_hosted or uses_self_hosted_or_ci_runner(runs_on)
            ):
                if_expr = job.get("if")
                if not is_fork_pr_fail_closed(if_expr):
                    errors.append(
                        f"{rel}: job '{job_id}' in a pull_request workflow lacks a "
                        f"fail-closed fork-PR guard (if={if_expr!r})"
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
