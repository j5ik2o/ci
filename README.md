# ci

Common GitHub Actions workflows and composite actions for j5ik2o repositories.

## Versioning

Caller repositories should reference a tag or SHA, not a moving branch, for merge
protection gates.

```yaml
uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
```

When a reusable workflow checks out shared scripts from this repository, set
`ci_ref` to the same tag.

## Review Thread Resolution

Keep the trigger wrapper in each caller repository. The shared workflow evaluates
unresolved review threads, top-level PR comments, and review summaries. It
publishes a synthetic commit status named `Check unresolved comments` by default.

```yaml
name: Review Thread Resolution

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, edited, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  issue_comment:
    types: [created, edited, deleted]
  workflow_run:
    # List this repository's other workflows (not this one).
    workflows: [CI]
    types: [completed]
  schedule:
    - cron: "*/15 * * * *"
  workflow_dispatch:
    inputs:
      pr_number:
        description: PR number to refresh. Leave empty to refresh all open main PRs.
        required: false
        type: string
      wait_for_other_checks:
        description: Run as an event refresh (true) or as a CI gate (false).
        required: false
        default: true
        type: boolean

jobs:
  refresh:
    uses: j5ik2o/ci/.github/workflows/review-thread-resolution.yml@v1
    permissions:
      contents: read
      statuses: write
      issues: read
      pull-requests: read
    with:
      pr_number: ${{ inputs.pr_number }}
      wait_for_other_checks: ${{ (github.event_name != 'workflow_dispatch' || inputs.wait_for_other_checks) && 'true' || 'false' }}
      base_branch: main
      required_context: Check unresolved comments
      ci_ref: v1
```

The `pull_request` trigger covers `opened`, `synchronize`, `reopened`, and
`ready_for_review` so that a new PR head also receives the synthetic status
context instead of relying on later review or comment events. The
`wait_for_other_checks` expression only honors the manual input on
`workflow_dispatch` runs, because `inputs.*` is empty for every other event
type; all other runs are event refreshes.

For branch protection, prefer requiring the synthetic status context
`Check unresolved comments`. Event-driven refresh runs publish that context but
do not fail the workflow job for unresolved review state. Do not require the
`Refresh review-thread state` job: refresh runs for the same PR, `base_branch`,
and `required_context` share one concurrency group, and a newer event cancels
the older run. Cancellation
never touches the status: the newest run publishes `success` or `failure`. If
its evaluation fails after the PR head is known, for example on a GitHub API
failure, it tries to publish `error`, so an earlier `success` on the same head
does not stay. If GitHub also rejects that `error` write, or the evaluation
fails before the head is known, or the job times out, the previous status
stays unchanged and only the run shows as failed; rerun the refresh once the
API recovers. Refresh-all runs (`schedule`, `workflow_dispatch` without
`pr_number`) share one queued group.

The refresh never waits for other PR checks. It evaluates the review state as
it is at that moment and publishes `success` or `failure` right away, so it
holds a runner for only a few seconds. Comments and reviews posted by review
bots trigger another refresh through the review and comment events. Comments
posted with `GITHUB_TOKEN`, such as those from TAKT Review, do not trigger
these events, and neither does the completion of another workflow. To
re-evaluate after those, add a `workflow_run` trigger that lists the caller's
other workflows:

```yaml
on:
  workflow_run:
    workflows: [CI, TAKT Review]
    types: [completed]
```

The shared workflow evaluates every distinct PR in `workflow_run.pull_requests`
and skips `workflow_run` events that have no same-repository PR. When
`workflow_run.pull_requests` has more than one entry, the concurrency group
falls back to `run-<run_id>` so concurrent multi-PR runs do not cancel each
other. GitHub leaves that
list empty for runs started by `issue_comment` and for fork PRs. For TAKT
Review, `.github/workflows/takt-review.yml` refreshes `Check unresolved comments`
directly at the end of the run using the resolved PR number (including `@takt`
`issue_comment` runs) when the caller grants `statuses: write`; other
`issue_comment`-triggered workflows and fork PR `workflow_run` events still rely
on a later event or a manual `workflow_dispatch` refresh.

### Fork pull requests

The reusable workflow never checks out or executes caller or fork PR code. It
checks out only `j5ik2o/ci` at `ci_ref` with `persist-credentials: false` and
reads PR metadata through the GitHub API.

Whether `review-thread-resolution` publishes `Check unresolved comments` on a
fork PR head SHA depends on the trigger event's `GITHUB_TOKEN` permissions:

- **Base-repository events (`workflow_dispatch`, `workflow_run`,
  `issue_comment`, `schedule`, `pull_request_target`)**: GitHub runs these
  events in the base repository context with the workflow's `statuses: write`
  permission. After evaluating review threads and top-level comments, the
  script publishes `Check unresolved comments` on the fork PR head SHA so
  protected branches with `enforce_admins=true` can merge clean external fork
  PRs. If the token still lacks `statuses: write` (HTTP 403), the script logs a
  warning and skips status publication instead of failing the run.
- **Read-only fork PR events (`pull_request`, `pull_request_review`,
  `pull_request_review_comment`)**: GitHub restricts `GITHUB_TOKEN` to
  read-only for fork PRs on these events by default. The script evaluates the
  PR and sets `evaluation` and `evaluated-head`, but skips publishing the
  synthetic commit status safely.

For a fork PR whose review threads are clean, trigger `workflow_dispatch`
(passing `pr_number`, or leaving it empty to refresh all open PRs) or post an
`issue_comment` on the PR to publish `Check unresolved comments` on the fork
head SHA.

**Fallback procedure when a status cannot be published on a fork PR head**: if
a repository policy or caller setup prevents publishing `Check unresolved
comments` to a fork PR head SHA, push the exact fork PR head commit SHA to a
branch in the base repository so GitHub evaluates that commit under
same-repository permissions.

CI gate callers should pass `wait_for_other_checks: "false"`. In that mode,
unresolved review state still fails the reusable workflow job so a caller's
aggregate `CI Success` job can depend on it.

Top-level bot report comments and review summaries can be excluded from the
acknowledgement gate with newline-separated literal substrings. The default
`ignored_auto_report_patterns` covers CodeRabbit, Renovate notifications,
Codecov reports, Cursor Bugbot summaries, and Devin Review summaries. Add a
stable HTML marker or unique text with `extra_ignored_auto_report_patterns` when
a caller adopts another review bot:

```yaml
with:
  extra_ignored_auto_report_patterns: |
    <!-- another-review-bot-summary -->
```

For generic text that could appear in a human review comment, use
`extra_ignored_auto_report_author_patterns` instead. Each line is
`author-login<TAB>literal-substring`, and bot logins are normalized without the
trailing `[bot]` suffix:

```yaml
with:
  extra_ignored_auto_report_author_patterns: |
    another-review-bot	## Automated Review Summary
```

### Acknowledging top-level comments

To acknowledge a top-level PR comment or review summary, reply with its URL (or
anchor, or a unique 20+ character quote from the body) and an explicit
acknowledgement word such as `確認しました` or `acknowledged` in the same
paragraph or list item. Put a space after the URL before the acknowledgement
word (for example, `https://github.com/o/r/pull/1#issuecomment-1001 を確認しました。`).

### Composite action results

For a single PR, the composite action exposes `evaluation` and
`evaluated-head`. A caller that publishes its own commit status can set
`publish_status: "false"` to keep the action read-only on GitHub.

- `clear` means all review data was read and no unresolved items remain.
- `blocked` means all review data was read and unresolved threads or unacknowledged comments remain.
- `unavailable` means evaluation could not finish. A missing output also leaves the caller without a verdict.

The action supplies `evaluated-head` for `clear` and `blocked`. Before writing
a status, check that the SHA still belongs to the current PR head. Use
`continue-on-error: true` if a subsequent step needs to read the output when
the action exits with an error.

## TAKT Review

The caller repository keeps the trigger policy. The shared workflow resolves and
checks out same-repository, non-draft, non-Renovate PRs, runs the bundled
default TAKT wrapper script, and then refreshes `Check unresolved comments` for
the resolved PR number (including `@takt` `issue_comment` runs, where
`GITHUB_TOKEN` comments do not trigger review webhooks and `workflow_run` has no
PR association). Set `wrapper_script` only when a caller repository needs a
custom wrapper.

Grant `statuses: write` on the calling job so the post-review refresh can
publish `Check unresolved comments`. For backwards compatibility, `takt-review.yml`
inherits the caller's permissions and logs a warning instead of failing when
`statuses: write` is absent. Set `refresh_review_thread_status: "false"` to opt
out of the post-review refresh.

```yaml
name: TAKT Review

on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]
  issue_comment:
    types: [created]

jobs:
  takt-review:
    uses: j5ik2o/ci/.github/workflows/takt-review.yml@v1
    permissions:
      contents: read
      pull-requests: write
      issues: write
      statuses: write
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
    with:
      pr_number: ${{ github.event.pull_request.number || github.event.issue.number }}
      event_head_sha: ${{ github.event.pull_request.head.sha }}
      comment_body: ${{ github.event.comment.body }}
      workflow: review-takt-default
      provider: claude-sdk
      model: claude-sonnet-4-5-20250929
      ci_ref: v1
```

## Node TypeScript Unit Coverage

Use this workflow for repo-native unit coverage gates in Node.js + TypeScript
repositories. The shared workflow owns CI orchestration only: checkout, Node and
pnpm setup, dependency install, build, head/base measurement, evaluation summary,
and artifact upload. Coverage policy, target selection, and report generation
stay in the caller repository through `unit-coverage.manifest.json` and the
caller scripts.

On pull request events, the workflow creates a base worktree from the PR base
branch, installs and builds dependencies in both head and base, measures both
coverage states, and then runs the caller evaluation command. On non-PR events,
only head coverage is measured.

The base measurement command runs from the head checkout with
`UNIT_COVERAGE_TARGET_WORKSPACE` pointing at the base worktree. That keeps new
coverage tooling in the head branch and avoids requiring the base branch to
already contain the same coverage scripts.

```yaml
name: Unit Coverage

on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]
  push:
    branches: [main]

jobs:
  unit-coverage:
    uses: j5ik2o/ci/.github/workflows/node-typescript-unit-coverage.yml@v1
    permissions:
      contents: read
    with:
      node_version: "24"
      pnpm_version: 9.15.9
      base_branch: ${{ github.event.pull_request.base.ref || 'main' }}
      manifest_path: unit-coverage.manifest.json
      build_command: pnpm -r build
      install_command: pnpm install --frozen-lockfile
      coverage_plan_command: pnpm coverage:plan
      coverage_measure_command: pnpm coverage:measure
      coverage_evaluate_command: pnpm coverage:evaluate
      artifact_name: unit-coverage-reports
```

Caller scripts can use these environment variables to avoid hard-coding shared
CI paths:

- `UNIT_COVERAGE_MANIFEST_PATH`: manifest path from the workflow input.
- `UNIT_COVERAGE_PLAN_PATH`: expected measurement plan path.
- `UNIT_COVERAGE_SUMMARY_PATH`: Markdown summary appended to
  `$GITHUB_STEP_SUMMARY` after evaluation, even when evaluation fails.
- `UNIT_COVERAGE_PHASE`: one of `plan`, `head`, `base`, or `evaluate`.
- `UNIT_COVERAGE_OUTPUT_DIR`: phase-specific output directory.
- `UNIT_COVERAGE_WORKSPACE`: workspace where the caller script is running.
- `UNIT_COVERAGE_TARGET_WORKSPACE`: workspace that should be measured for the
  current `head` or `base` phase.
- `UNIT_COVERAGE_HEAD_OUTPUT_DIR`: head coverage report directory.
- `UNIT_COVERAGE_BASE_OUTPUT_DIR`: base coverage report directory.
- `UNIT_COVERAGE_HEAD_WORKSPACE`: head checkout path.
- `UNIT_COVERAGE_BASE_WORKSPACE`: base worktree path for PR events.
- `UNIT_COVERAGE_IS_PR`: `true` for pull request events.
- `UNIT_COVERAGE_BASE_BRANCH`: branch used for base coverage comparison.

## AISLOP Check

The canonical aislop gate lives in `aislop/`. Caller repositories pin a
tag (for example `aislop-check-v1`) plus the SHA-256 of the canonical
files, fetch them with a verbatim copy of `aislop/bootstrap.mjs`, and keep
only their accepted-findings list locally. The mandatory anti-empty-pass
checks (zero target files fail; a stopped engine passes only on verified,
allowed tool absence; every expected engine must appear in the scan
result) are specified in `aislop/README.md`.

```bash
node --test aislop/check-aislop.test.mjs
```

## Quint Verify

Use `j5ik2o/ci/actions/quint-verify` to run bounded model checking with
`quint verify` (Apalache). The composite action sets up Temurin JDK 21, Node.js,
and `@informalsystems/quint`, caches `~/.quint` per OS, architecture, Quint
version, and Apalache version, and executes specs serially inside temporary
directories with dynamic ports and process-group cleanup.

Before any spec runs, the action downloads the Apalache distribution in its own
step with a 300s timeout, so the download never counts against a spec's
`timeout_sec`. It skips the download when no spec is selected or when the
distribution is already under `~/.quint`. The action then saves the cache right
away, so a spec that fails or times out afterwards cannot prevent the save.

```yaml
name: Quint Verify

on:
  pull_request:
  schedule:
    - cron: "0 18 * * 0"
  workflow_dispatch:

jobs:
  quint-verify-pr:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: j5ik2o/ci/actions/quint-verify@<commit-sha>
        with:
          manifest: quint-verify.json
          mode: pr
          base-ref: ${{ github.event.pull_request.base.sha }}
          working-directory: .

  quint-verify-full:
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: j5ik2o/ci/actions/quint-verify@<commit-sha>
        with:
          manifest: quint-verify.json
          mode: full
          working-directory: .
```

Pin a merged commit SHA (or a new release tag cut after this action is merged);
existing `v1` and `v2` tags do not include `actions/quint-verify`.

Set job `timeout-minutes` according to mode because specs within a single job
run serially with per-spec `timeout_sec` (default `60`s): use `timeout-minutes: 15`
for `mode: pr` diff jobs, and `timeout-minutes: 45` (or split manifests across a
strategy matrix so each shard runs in its own VM) for scheduled `mode: full` runs.

In `pr` mode, the runner computes the reverse transitive closure of `import` and
`export ... from "..."` dependencies from `git diff --name-only <base-ref>...HEAD`
and runs only affected manifest entries. If the manifest itself changed, a
`.github/workflows/*quint-verify*.yml` or `.yaml` workflow file changed,
`base-ref` cannot be resolved, or any `.qnt` import cannot be reliably parsed or
resolved, it falls back to running all entries. If no manifest entries are
affected, it exits `0`.

Manifest format (`quint-verify.json`):

```json
{
  "specs": [
    {
      "spec": "specs/example.qnt",
      "main": "example",
      "invariant": "safetyInv",
      "max_steps": 5,
      "timeout_sec": 60,
      "full_max_steps": 10,
      "full_timeout_sec": 90
    }
  ]
}
```

- `spec` (required): path to the `.qnt` file relative to `working-directory`.
- `invariant` (required): invariant name passed to `--invariant`.
- `max_steps` (required): positive integer passed to `--max-steps` in `pr` mode
  (and in `full` mode when `full_max_steps` is omitted).
- `main` (optional): module name passed to `--main`.
- `timeout_sec` (optional, default `60`): per-spec timeout in seconds.
- `full_max_steps` (optional): `--max-steps` override used in `full` mode.
- `full_timeout_sec` (optional): per-spec timeout override used in `full` mode.

## Validation

```bash
bash scripts/validate-workflows.sh
```

The `Validate` workflow runs this and `tests/review-thread-resolution-smoke.sh`
on every PR and on pushes to `main`.
