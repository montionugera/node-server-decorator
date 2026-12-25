#!/usr/bin/env bash
# Run: bash scripts/tests/gha-no-hosted-heavy.test.sh
# Runs scripts/test-gha-no-hosted-heavy.py against real .github/workflows/ AND exercises
# positive/negative fixtures in an isolated temp dir (never modifying .github/workflows/).
set -uo pipefail
R="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$R/scripts/test-gha-no-hosted-heavy.py"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0

check_pass() {
  local label="$1"; shift
  local out rc
  out=$(PYTHONDONTWRITEBYTECODE=1 python3 "$GUARD" "$@" 2>&1)
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "ok - $label"
  else
    echo "FAIL - $label: expected exit 0, got $rc ($out)"
    fail=1
  fi
}

check_fail() {
  local label="$1" dir="$2" want_pattern="$3"
  local out rc
  out=$(PYTHONDONTWRITEBYTECODE=1 python3 "$GUARD" "$dir" 2>&1)
  rc=$?
  if [ "$rc" -ne 0 ] && printf '%s\n' "$out" | grep -qE "$want_pattern"; then
    echo "ok - $label"
  else
    echo "FAIL - $label: expected non-zero matching /$want_pattern/, got rc=$rc ($out)"
    fail=1
  fi
}

make_fixture() {
  local name="$1"
  local dir="$T/$name"
  mkdir -p "$dir"
  cat > "$dir/wf.yml"
  echo "$dir"
}

# 1. Real repository workflows must pass.
check_pass "repo workflows pass gha-no-hosted-heavy guard"

# 2. Positive fixture: canonical self-hosted runner + fork-PR guard + allowlisted triggers.
d=$(make_fixture valid <<'YAML'
name: Valid
on:
  pull_request:
  push:
    branches: [main]
jobs:
  build:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}
    steps:
      - run: echo ok
YAML
)
check_pass "fixture: canonical self-hosted workflow passes" "$d"

# 3. Negative fixture: GitHub-hosted ubuntu-latest.
d=$(make_fixture hosted-ubuntu <<'YAML'
name: Hosted
on:
  pull_request:
jobs:
  build:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: hosted ubuntu-latest is rejected" "$d" "ubuntu-latest"

# 4. Negative fixture: matrix ubuntu-24.04.
d=$(make_fixture matrix-ubuntu <<'YAML'
name: MatrixHosted
on:
  pull_request:
jobs:
  build:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    strategy:
      matrix:
        os: [ubuntu-24.04]
    runs-on: ${{ matrix.os }}
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: matrix ubuntu-24.04 is rejected" "$d" "ubuntu-24\.04|matrix"

# 5. Negative fixture: uppercase SELF-HOSTED without fork-PR guard.
d=$(make_fixture uppercase-self-hosted <<'YAML'
name: UpperSelfHosted
on:
  pull_request:
jobs:
  build:
    runs-on: [SELF-HOSTED, linux]
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: uppercase SELF-HOSTED without guard is rejected" "$d" "non-canonical|fork-PR guard"

# 6. Negative fixture: runner-group dict {group: prod} without fork-PR guard.
d=$(make_fixture runner-group <<'YAML'
name: RunnerGroup
on:
  pull_request:
jobs:
  build:
    runs-on:
      group: prod
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: runner-group {group: prod} without guard is rejected" "$d" "runner-group|fork-PR guard"

# 7. Negative fixture: forbidden pull_request_target trigger.
d=$(make_fixture pr-target <<'YAML'
name: PRTarget
on:
  pull_request_target:
jobs:
  build:
    runs-on: ${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: pull_request_target trigger is rejected" "$d" "pull_request_target"

# 8. Negative fixture: forbidden pull_request_review trigger.
d=$(make_fixture pr-review <<'YAML'
name: PRReview
on:
  pull_request_review:
jobs:
  build:
    runs-on: ${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: pull_request_review trigger is rejected" "$d" "pull_request_review"

# 9. Negative fixture: unallowlisted reusable workflow call (`uses:`).
d=$(make_fixture reusable-uses <<'YAML'
name: Reusable
on:
  pull_request:
jobs:
  call-other:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    uses: org/repo/.github/workflows/other.yml@main
YAML
)
check_fail "fixture: unallowlisted reusable workflow uses: is rejected" "$d" "reusable workflow"

# 10. Negative fixture: `always() || (...)` bypass on fork-PR guard.
d=$(make_fixture always-or-bypass <<'YAML'
name: AlwaysBypass
on:
  pull_request:
jobs:
  build:
    if: always() || (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ${{ fromJSON(vars.CI_RUNNER || '["self-hosted","linux"]') }}
    steps:
      - run: echo bad
YAML
)
check_fail "fixture: always() || (...) fork-PR guard bypass is rejected" "$d" "fork-PR guard"

exit "$fail"
