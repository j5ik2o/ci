# Isolated caller for the ESA release gate

This directory is a local fixture for item 899.  It organizes the proposal in
which a caller that has no publish processing calls a test-only `workflow_call`
from a `pull_request`, while the shared gate still sees only the synthetic
`push` event it accepts.  The two workflows and the scripts are not active in
`j5ik2o/ci`; they live under `tests/fixtures/` until the real pull request is
approved and an isolated caller repository is created.

## What is separated

| Layer | Event | Permission | What it runs |
| --- | --- | --- | --- |
| Outer caller (`caller.yml`) | `pull_request` | `contents: read` | calls the test-only reusable workflow and the aggregation job |
| Test-only reusable workflow (`synthetic-gate.yml`) | `workflow_call` | `contents: read` | checks out `j5ik2o/ci` at `ci_ref` and runs the synthetic gate runner |
| Synthetic gate (`scripts/synthetic_gate.py`) | synthetic `push` at the fixture SHA | none beyond the checkout | calls the production `gate.collect` with `EvidenceReader` over fake reads |
| Aggregation (`scripts/aggregate.py`) | none | none | compares the caller job result with the business decision |

The gate's `collect` accepts only `push` (tag mode) or the existing manual
events.  Passing the outer `pull_request` event into it would be a rejection,
so the fixture keeps the two events apart: the outer event drives the workflow,
and the judgement always receives a synthetic `push` event and a matching
synthetic `event_sha`.

## Aggregation rules

The caller job result and the business decision are separate facts.

- `job_result == success` and `decision == expected == skip` is a business skip.
  It is not a skipped job.
- `job_result == skipped` is unexecuted; aggregation fails.
- `decision == reject` is an explicit business rejection.  A reject-expected
  case passes only when `decision == expected == reject`.
- A missing or unknown job result, a missing or unknown decision, and an
  execution error all fail aggregation and never become a business skip or
  reject.
- A missing or unknown expected value also fails aggregation, while preserving
  the `business_class` of a valid received decision (`skip`, `reject`, or
  `write`).

## Local verification

From the repository root:

```bash
set -euo pipefail
python3 -m unittest discover -s tests/fixtures/esa-release-gate-caller/scripts -p 'test_*.py' -v
```

The tests build synthetic evidence only.  They do not touch a registry, a tag,
a pull request, or a GitHub Actions run.

## Transplant to the isolated caller

1. Copy `.github/workflows/caller.yml` and `.github/workflows/synthetic-gate.yml`
   to the isolated caller repository's `.github/workflows/`.
2. Replace `REPLACE_WITH_TESTED_CI_SHA` with the full 40-hex commit of
   `j5ik2o/ci` that carries this fixture.  The synthetic gate runner checks that
   the checked-out `ci` HEAD equals `ci_ref`.
3. Keep `contents: read` on both workflows.  Do not add secrets, an environment,
   `id-token: write`, or a write permission.
4. Choose the fixture name in `caller.yml` (`normal-skip` or
   `reject-two-parents`).  A real pull request observes the check name,
   publisher, and conclusions only after approval.
