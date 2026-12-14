import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const TAKT_WORKFLOW_PATH = path.join(repoRoot, ".github/workflows/takt-review.yml");
const RTR_ACTION_PATH = path.join(repoRoot, "actions/review-thread-resolution/action.yml");
const RTR_SCRIPT_PATH = path.join(repoRoot, "scripts/review-thread-resolution.sh");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function loadYaml(filePath) {
  const yqVersion = spawnSync("yq", ["--version"], { encoding: "utf8" });
  if (!yqVersion.error && yqVersion.status === 0) {
    const versionText = `${yqVersion.stdout ?? ""}${yqVersion.stderr ?? ""}`;
    const args = /mikefarah/i.test(versionText)
      ? ["e", "-o=json", ".", filePath]
      : [".", filePath];
    const parsed = spawnSync("yq", args, { encoding: "utf8" });
    assert.equal(
      parsed.status,
      0,
      `Failed to parse YAML with yq (${filePath}): ${parsed.stderr}`,
    );
    return JSON.parse(parsed.stdout);
  }

  const pyScript = [
    "import json, sys, yaml",
    "class NoOnBoolLoader(yaml.SafeLoader): pass",
    "NoOnBoolLoader.yaml_implicit_resolvers = {",
    "  k: [(tag, pat) for tag, pat in v if tag != 'tag:yaml.org,2002:bool']",
    "  for k, v in yaml.SafeLoader.yaml_implicit_resolvers.items()",
    "}",
    "NoOnBoolLoader.add_implicit_resolver('tag:yaml.org,2002:bool',",
    "  __import__('re').compile(r'^(?:true|True|TRUE|false|False|FALSE)$'), list('tTfF'))",
    "with open(sys.argv[1], 'r', encoding='utf-8') as f:",
    "  data = yaml.load(f, Loader=NoOnBoolLoader)",
    "print(json.dumps(data))",
  ].join("\n");
  const pyParsed = spawnSync("python3", ["-c", pyScript, filePath], {
    encoding: "utf8",
  });
  assert.equal(
    pyParsed.status,
    0,
    `Failed to parse YAML with yq or python3+PyYAML (${filePath}): ${pyParsed.stderr}`,
  );
  return JSON.parse(pyParsed.stdout);
}

function createFakeGhHarness({
  prNumber = "42",
  headSha = "abc123def456",
  unresolvedThread = false,
  statusMode = "ok",
} = {}) {
  const tmpdir = mkdtempSync(path.join(os.tmpdir(), "takt-review-rtr-"));
  const binDir = path.join(tmpdir, "bin");
  const ghPath = path.join(binDir, "gh");
  const callLog = path.join(tmpdir, "gh-calls.log");
  const statusLog = path.join(tmpdir, "status-payloads.log");
  const outputPath = path.join(tmpdir, "github-output");
  const summaryPath = path.join(tmpdir, "github-summary");
  const eventPath = path.join(tmpdir, "event.json");

  spawnSync("mkdir", ["-p", binDir], { stdio: "ignore" });
  writeFileSync(callLog, "");
  writeFileSync(statusLog, "");
  writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");

  const threadsNode = unresolvedThread
    ? [
        {
          isResolved: false,
          path: "src/app.ts",
          line: 12,
          comments: {
            nodes: [
              {
                url: `https://github.com/j5ik2o/example/pull/${prNumber}#discussion_r101`,
                author: { login: "github-actions" },
              },
            ],
          },
        },
      ]
    : [];

  const ghScript = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_CALL_LOG"
args="$*"
if [[ "$args" == *"graphql"* ]]; then
  if [[ "$args" == *"reviewThreads"* ]]; then
    cat <<'JSON'
${JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: threadsNode,
        },
      },
    },
  },
})}
JSON
    exit 0
  elif [[ "$args" == *"comments(first: 100"* ]]; then
    printf '%s\\n' '{"data":{"repository":{"pullRequest":{"comments":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}'
    exit 0
  elif [[ "$args" == *"reviews(first: 100"* ]]; then
    printf '%s\\n' '{"data":{"repository":{"pullRequest":{"reviews":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}'
    exit 0
  else
    cat <<'JSON'
${JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        author: { __typename: "User", login: "alice" },
        baseRefName: "main",
        headRepository: { nameWithOwner: "j5ik2o/example" },
        headRefOid: headSha,
        url: `https://github.com/j5ik2o/example/pull/${prNumber}`,
      },
    },
  },
})}
JSON
    exit 0
  fi
fi

if [[ "$args" == *"repos/j5ik2o/example/pulls/${prNumber}"* ]]; then
  printf '%s\\n' '${headSha}'
  exit 0
fi

if [[ "$args" == *"repos/j5ik2o/example/statuses/${headSha}"* ]]; then
  jq -c '.' >> "$GH_STATUS_PAYLOAD_LOG"
  case "${statusMode}" in
    403)
      echo "gh: Resource not accessible by integration (HTTP 403)" >&2
      exit 1
      ;;
    500)
      echo "gh: Internal Server Error (HTTP 500)" >&2
      exit 1
      ;;
    *)
      printf '%s\\n' '{"state":"success"}'
      exit 0
      ;;
  esac
fi

echo "unexpected gh invocation: $*" >&2
exit 1
`;

  writeFileSync(ghPath, ghScript, "utf8");
  chmodSync(ghPath, 0o755);

  return {
    tmpdir,
    binDir,
    callLog,
    statusLog,
    outputPath,
    summaryPath,
    eventPath,
    cleanup() {
      rmSync(tmpdir, { recursive: true, force: true });
    },
  };
}

function runReviewThreadScript(harness, { eventPayload, envOverrides = {} }) {
  writeFileSync(harness.eventPath, JSON.stringify(eventPayload), "utf8");
  const result = spawnSync("bash", [RTR_SCRIPT_PATH], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${harness.binDir}:${process.env.PATH}`,
      GH_CALL_LOG: harness.callLog,
      GH_STATUS_PAYLOAD_LOG: harness.statusLog,
      GITHUB_OUTPUT: harness.outputPath,
      GITHUB_STEP_SUMMARY: harness.summaryPath,
      GITHUB_EVENT_PATH: harness.eventPath,
      GITHUB_REPOSITORY: "j5ik2o/example",
      REPOSITORY: "j5ik2o/example",
      BASE_BRANCH: "main",
      REQUIRED_CONTEXT: "Check unresolved comments",
      WAIT_FOR_OTHER_CHECKS: "true",
      PUBLISH_STATUS: "true",
      ...envOverrides,
    },
  });

  const outputs = {};
  for (const line of readFileSync(harness.outputPath, "utf8").split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      outputs[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }

  const statuses = readFileSync(harness.statusLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const calls = readFileSync(harness.callLog, "utf8").split("\n").filter(Boolean);

  return { result, outputs, statuses, calls };
}

describe("takt-review.yml post-review review-thread-resolution re-evaluation", () => {
  it("keeps permissions backwards-compatible with existing callers that do not grant statuses: write", () => {
    const wf = loadYaml(TAKT_WORKFLOW_PATH);
    assert.equal(
      wf.permissions,
      undefined,
      "takt-review.yml must not declare top-level permissions that would either strip caller statuses:write or reject callers without statuses:write",
    );
    const job = wf.jobs?.["takt-review"];
    assert.ok(isPlainObject(job), "jobs.takt-review must exist");
    assert.equal(
      job.permissions,
      undefined,
      "jobs.takt-review must inherit caller permissions for backwards compatibility",
    );
  });

  it("declares optional, backwards-compatible inputs for review-thread refresh", () => {
    const wf = loadYaml(TAKT_WORKFLOW_PATH);
    const inputs = wf.on?.workflow_call?.inputs;
    assert.ok(isPlainObject(inputs), "workflow_call.inputs must exist");

    assert.equal(inputs.refresh_review_thread_status?.required, false);
    assert.equal(inputs.refresh_review_thread_status?.default, "true");
    assert.equal(inputs.base_branch?.required, false);
    assert.equal(inputs.base_branch?.default, "main");
    assert.equal(inputs.required_context?.required, false);
    assert.equal(inputs.required_context?.default, "Check unresolved comments");
  });

  it("runs ./.shared-ci/actions/review-thread-resolution after TAKT review wrapper with always() and graceful 403 handling", () => {
    const wf = loadYaml(TAKT_WORKFLOW_PATH);
    const steps = wf.jobs?.["takt-review"]?.steps;
    assert.ok(Array.isArray(steps), "jobs.takt-review.steps must be a list");

    const sharedCheckoutIdx = steps.findIndex(
      (s) => s?.uses?.startsWith("actions/checkout@") && s?.with?.path === ".shared-ci",
    );
    const wrapperIdx = steps.findIndex(
      (s) => s?.uses === "./.shared-ci/actions/takt-review-wrapper",
    );
    const refreshIdx = steps.findIndex(
      (s) => s?.uses === "./.shared-ci/actions/review-thread-resolution",
    );

    assert.ok(sharedCheckoutIdx >= 0, "must check out j5ik2o/ci to .shared-ci");
    assert.equal(
      steps[sharedCheckoutIdx].id,
      "shared_ci",
      "shared CI checkout step must expose id 'shared_ci' for guarding the post-review refresh",
    );
    assert.ok(wrapperIdx > sharedCheckoutIdx, "TAKT wrapper must run after shared CI checkout");
    assert.ok(refreshIdx > wrapperIdx, "review-thread-resolution must run after TAKT review wrapper");

    const refreshStep = steps[refreshIdx];
    const cond = String(refreshStep.if ?? "");
    assert.match(cond, /always\(\)/, "refresh step must use always() so findings or wrapper failure still trigger re-evaluation");
    assert.match(cond, /!cancelled\(\)/, "refresh step must not run on cancelled jobs");
    assert.match(cond, /steps\.pr\.outputs\.reviewable == 'true'/, "refresh step must only run for reviewable same-repo PRs");
    assert.match(cond, /steps\.pr\.outputs\.number != ''/, "refresh step must require a resolved PR number");
    assert.match(cond, /steps\.shared_ci\.outcome == 'success'/, "refresh step must require .shared-ci checkout to succeed");
    assert.match(cond, /inputs\.refresh_review_thread_status != 'false'/, "refresh step must honor opt-out input");

    assert.equal(refreshStep.with?.repository, "${{ github.repository }}");
    assert.equal(refreshStep.with?.pr_number, "${{ steps.pr.outputs.number }}");
    assert.equal(refreshStep.with?.base_branch, "${{ inputs.base_branch }}");
    assert.equal(refreshStep.with?.required_context, "${{ inputs.required_context }}");
    assert.equal(refreshStep.with?.wait_for_other_checks, "true");
    assert.equal(refreshStep.with?.publish_status, "true");
    assert.equal(refreshStep.with?.allow_missing_status_permission, "true");
    assert.equal(refreshStep.env?.GH_TOKEN, "${{ github.token }}");
    assert.equal(refreshStep.env?.GITHUB_TOKEN, "${{ github.token }}");
  });

  it("exposes allow_missing_status_permission (default false) on actions/review-thread-resolution", () => {
    const action = loadYaml(RTR_ACTION_PATH);
    assert.equal(action.inputs?.allow_missing_status_permission?.required, false);
    assert.equal(action.inputs?.allow_missing_status_permission?.default, "false");
    const evalStep = action.runs?.steps?.[0];
    assert.equal(
      evalStep?.env?.ALLOW_MISSING_STATUS_PERMISSION,
      "${{ inputs.allow_missing_status_permission }}",
    );
  });

  it("preserves fork PR security by skipping fork PRs before any checkout", () => {
    const wf = loadYaml(TAKT_WORKFLOW_PATH);
    const steps = wf.jobs?.["takt-review"]?.steps ?? [];
    const resolveStep = steps.find((s) => s?.id === "pr");
    assert.ok(resolveStep?.run, "Resolve PR checkout step must exist");
    assert.match(
      resolveStep.run,
      /if \[\[ "\$head_repo" != "\$REPOSITORY" \]\]; then\s+skip_review /,
      "fork PRs must be skipped before checkout",
    );
    const callerCheckout = steps.find(
      (s) => s?.uses?.startsWith("actions/checkout@") && !s?.with?.repository,
    );
    assert.equal(callerCheckout?.if, "steps.pr.outputs.reviewable == 'true'");
  });
});

describe("review-thread-resolution.sh behavior for @takt issue_comment re-evaluation", () => {
  it("positive: re-evaluates PR #42 after @takt review posts unresolved findings and publishes failure status", () => {
    const harness = createFakeGhHarness({
      prNumber: "42",
      headSha: "deadbeef0042",
      unresolvedThread: true,
      statusMode: "ok",
    });
    try {
      const { result, outputs, statuses } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/j5ik2o/example/pulls/42" } },
          comment: { body: "@takt please review" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "42",
          ALLOW_MISSING_STATUS_PERMISSION: "true",
        },
      });

      assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(outputs.evaluation, "blocked");
      assert.equal(outputs["evaluated-head"], "deadbeef0042");
      assert.equal(statuses.length, 1);
      assert.equal(statuses[0].context, "Check unresolved comments");
      assert.equal(statuses[0].state, "failure");
    } finally {
      harness.cleanup();
    }
  });

  it("positive: re-evaluates PR #42 after clean @takt review and publishes success status", () => {
    const harness = createFakeGhHarness({
      prNumber: "42",
      headSha: "deadbeef0042",
      unresolvedThread: false,
      statusMode: "ok",
    });
    try {
      const { result, outputs, statuses } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/j5ik2o/example/pulls/42" } },
          comment: { body: "@takt" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "42",
          ALLOW_MISSING_STATUS_PERMISSION: "true",
        },
      });

      assert.equal(result.status, 0, `expected exit 0, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(outputs.evaluation, "clear");
      assert.equal(outputs["evaluated-head"], "deadbeef0042");
      assert.equal(statuses.length, 1);
      assert.equal(statuses[0].context, "Check unresolved comments");
      assert.equal(statuses[0].state, "success");
    } finally {
      harness.cleanup();
    }
  });

  it("backwards-compatible: warns and exits 0 on HTTP 403 when allow_missing_status_permission is true", () => {
    const harness = createFakeGhHarness({
      prNumber: "42",
      headSha: "deadbeef0042",
      unresolvedThread: true,
      statusMode: "403",
    });
    try {
      const { result, outputs } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/j5ik2o/example/pulls/42" } },
          comment: { body: "@takt" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "42",
          ALLOW_MISSING_STATUS_PERMISSION: "true",
        },
      });

      assert.equal(result.status, 0, `expected exit 0 on 403 with allow_missing_status_permission=true, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.match(result.stdout, /::warning::.*403/);
      assert.match(result.stdout, /statuses:\s*write/i);
      assert.equal(outputs.evaluation, "blocked");
    } finally {
      harness.cleanup();
    }
  });

  it("negative control: fails on same-repo HTTP 403 when allow_missing_status_permission is false (default)", () => {
    const harness = createFakeGhHarness({
      prNumber: "42",
      headSha: "deadbeef0042",
      unresolvedThread: false,
      statusMode: "403",
    });
    try {
      const { result } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/j5ik2o/example/pulls/42" } },
          comment: { body: "@takt" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "42",
          ALLOW_MISSING_STATUS_PERMISSION: "false",
        },
      });

      assert.equal(result.status, 1, "same-repo HTTP 403 must still fail when allow_missing_status_permission is false");
    } finally {
      harness.cleanup();
    }
  });

  it("negative control: still fails on non-403 status write errors even when allow_missing_status_permission is true", () => {
    const harness = createFakeGhHarness({
      prNumber: "42",
      headSha: "deadbeef0042",
      unresolvedThread: false,
      statusMode: "500",
    });
    try {
      const { result } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 42, state: "open", pull_request: { url: "https://api.github.com/repos/j5ik2o/example/pulls/42" } },
          comment: { body: "@takt" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "42",
          ALLOW_MISSING_STATUS_PERMISSION: "true",
        },
      });

      assert.equal(result.status, 1, "HTTP 500 must not be swallowed by allow_missing_status_permission");
    } finally {
      harness.cleanup();
    }
  });

  it("negative control: skips safely with zero API calls on non-PR issue_comment with empty PR_NUMBER", () => {
    const harness = createFakeGhHarness({ prNumber: "42" });
    try {
      const { result, calls } = runReviewThreadScript(harness, {
        eventPayload: {
          issue: { number: 99, state: "open" },
          comment: { body: "@takt" },
        },
        envOverrides: {
          EVENT_NAME: "issue_comment",
          PR_NUMBER: "",
          ALLOW_MISSING_STATUS_PERMISSION: "true",
        },
      });

      assert.equal(result.status, 0, `expected exit 0 for non-PR issue_comment, got ${result.status}`);
      assert.match(result.stdout, /Skipping non-PR issue_comment event\./);
      assert.equal(calls.length, 0, "must not call GitHub API for non-PR issue_comment");
    } finally {
      harness.cleanup();
    }
  });
});
