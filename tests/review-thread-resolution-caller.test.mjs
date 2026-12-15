import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const CALLER_RELATIVE_PATH = ".github/workflows/review-thread-resolution-caller.yml";
const CALLER_PATH = path.join(repoRoot, CALLER_RELATIVE_PATH);
const REUSABLE_PATH = path.join(repoRoot, ".github/workflows/review-thread-resolution.yml");

const EXPECTED_PERMISSIONS = Object.freeze({
  contents: "read",
  issues: "read",
  "pull-requests": "read",
  statuses: "write",
});

const EXPECTED_EVENT_TYPES = Object.freeze({
  pull_request: ["opened", "ready_for_review", "reopened", "synchronize"],
  pull_request_review: ["dismissed", "edited", "submitted"],
  pull_request_review_comment: ["created", "deleted", "edited"],
  issue_comment: ["created", "deleted", "edited"],
});

const ALLOWED_TRIGGER_KEYS = new Set([
  ...Object.keys(EXPECTED_EVENT_TYPES),
  "workflow_dispatch",
]);

const EXPECTED_WAIT_FOR_OTHER_CHECKS_EXPR =
  "${{ (github.event_name != 'workflow_dispatch' || inputs.wait_for_other_checks) && 'true' || 'false' }}";

const PINNED_CI_REF_PATTERN = /^(?:v[2-9][0-9]*|[0-9a-f]{40})$/;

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

function readCallerSpec() {
  let stat;
  try {
    stat = lstatSync(CALLER_PATH);
  } catch (error) {
    assert.fail(`Missing caller workflow: ${CALLER_RELATIVE_PATH} (${error.code ?? error.message})`);
  }
  assert.ok(stat.isFile(), `${CALLER_RELATIVE_PATH} must be a regular file`);
  const spec = loadYaml(CALLER_PATH);
  assert.ok(isPlainObject(spec), `${CALLER_RELATIVE_PATH} must parse to a YAML mapping`);
  return spec;
}

function readReusableSpec() {
  const spec = loadYaml(REUSABLE_PATH);
  assert.ok(isPlainObject(spec), "reusable review-thread-resolution.yml must parse to a YAML mapping");
  return spec;
}

describe("j5ik2o/ci review-thread-resolution caller workflow", () => {
  it("exists at .github/workflows/review-thread-resolution-caller.yml with a distinct workflow name", () => {
    const caller = readCallerSpec();
    const reusable = readReusableSpec();
    assert.equal(typeof caller.name, "string", "caller workflow must define a string name");
    assert.ok(caller.name.trim().length > 0, "caller workflow name must not be empty");
    assert.notEqual(
      caller.name,
      reusable.name,
      "caller workflow name must be distinct from the reusable workflow name",
    );
  });

  it("uses event-driven triggers only, forbids schedule and pull_request_target, and covers PR/review/comment events", () => {
    const caller = readCallerSpec();
    assert.ok(isPlainObject(caller.on), "caller workflow 'on' must be a YAML mapping");

    assert.equal(
      Object.hasOwn(caller.on, "schedule"),
      false,
      "caller workflow must not define a schedule trigger (event-driven only)",
    );
    assert.equal(
      Object.hasOwn(caller.on, "pull_request_target"),
      false,
      "caller workflow must not use pull_request_target",
    );
    assert.equal(
      Object.hasOwn(caller.on, "push"),
      false,
      "caller workflow must not trigger on push",
    );

    const triggerKeys = Object.keys(caller.on);
    for (const key of triggerKeys) {
      assert.ok(
        ALLOWED_TRIGGER_KEYS.has(key),
        `unexpected trigger key '${key}' in ${CALLER_RELATIVE_PATH}`,
      );
    }

    for (const [eventName, expectedTypes] of Object.entries(EXPECTED_EVENT_TYPES)) {
      const eventConfig = caller.on[eventName];
      assert.ok(
        isPlainObject(eventConfig),
        `trigger '${eventName}' must be configured as a mapping with explicit types`,
      );
      assert.ok(
        Array.isArray(eventConfig.types),
        `trigger '${eventName}' must declare a 'types' list`,
      );
      assert.deepEqual(
        [...eventConfig.types].sort(),
        expectedTypes,
        `trigger '${eventName}' types must match the unified event-driven spec`,
      );
    }

    if (Object.hasOwn(caller.on, "workflow_dispatch")) {
      const dispatch = caller.on.workflow_dispatch;
      assert.ok(
        isPlainObject(dispatch) && isPlainObject(dispatch.inputs),
        "workflow_dispatch must define inputs for manual refresh",
      );
      assert.equal(dispatch.inputs.pr_number?.type, "string");
      assert.equal(dispatch.inputs.pr_number?.required, false);
      assert.equal(dispatch.inputs.wait_for_other_checks?.type, "boolean");
      assert.equal(dispatch.inputs.wait_for_other_checks?.required, false);
      assert.equal(dispatch.inputs.wait_for_other_checks?.default, true);
    }
  });

  it("calls ./.github/workflows/review-thread-resolution.yml locally with a single refresh job and delegates concurrency", () => {
    const caller = readCallerSpec();
    assert.equal(
      Object.hasOwn(caller, "concurrency"),
      false,
      "caller workflow must not duplicate concurrency (owned by review-thread-resolution.yml)",
    );

    assert.ok(isPlainObject(caller.jobs), "caller workflow must define jobs");
    assert.deepEqual(
      Object.keys(caller.jobs),
      ["refresh"],
      "caller workflow must define a single 'refresh' job",
    );

    const job = caller.jobs.refresh;
    assert.ok(isPlainObject(job), "jobs.refresh must be a mapping");
    assert.equal(
      job.uses,
      "./.github/workflows/review-thread-resolution.yml",
      "caller job must reference the local reusable workflow ./.github/workflows/review-thread-resolution.yml",
    );
    assert.equal(job.secrets, undefined, "caller job must not pass secrets");
    assert.equal(job.environment, undefined, "caller job must not use an environment");
    assert.equal(job.steps, undefined, "caller job must not define inline steps");
    assert.equal(job["runs-on"], undefined, "caller job must not define runs-on");
  });

  it("grants only the minimal permissions required by review-thread-resolution.yml", () => {
    const caller = readCallerSpec();
    const reusable = readReusableSpec();

    assert.deepEqual(
      reusable.permissions,
      EXPECTED_PERMISSIONS,
      "reusable workflow minimal permissions changed unexpectedly",
    );

    assert.ok(
      isPlainObject(caller.permissions),
      "caller workflow must explicitly declare top-level permissions",
    );
    const topKeys = Object.keys(caller.permissions);
    if (topKeys.length > 0) {
      assert.deepEqual(
        caller.permissions,
        EXPECTED_PERMISSIONS,
        "top-level permissions must be either empty ({}) or exact minimal permissions",
      );
    }

    const job = caller.jobs?.refresh;
    assert.ok(isPlainObject(job), "jobs.refresh must exist");
    const effectivePermissions = job.permissions ?? caller.permissions;
    assert.deepEqual(
      effectivePermissions,
      EXPECTED_PERMISSIONS,
      "jobs.refresh effective permissions must match the minimal set (no checks: write or extra scopes)",
    );
  });

  it("passes valid inputs for Check unresolved comments on main with a pinned ci_ref", () => {
    const caller = readCallerSpec();
    const reusable = readReusableSpec();
    const declaredInputs = reusable.on?.workflow_call?.inputs;
    assert.ok(isPlainObject(declaredInputs), "reusable workflow must declare workflow_call.inputs");

    const withInputs = caller.jobs?.refresh?.with;
    assert.ok(isPlainObject(withInputs), "jobs.refresh must pass 'with' inputs");

    for (const key of Object.keys(withInputs)) {
      assert.ok(
        Object.hasOwn(declaredInputs, key),
        `unknown input '${key}' is not declared in review-thread-resolution.yml`,
      );
    }

    assert.equal(withInputs.base_branch, "main");
    assert.equal(withInputs.required_context, "Check unresolved comments");
    assert.equal(
      withInputs.skip_status_for_dependabot,
      "false",
      "skip_status_for_dependabot must be string 'false' so Dependabot PRs receive the required status",
    );
    assert.equal(withInputs.pr_number, "${{ inputs.pr_number }}");
    assert.equal(
      withInputs.wait_for_other_checks,
      EXPECTED_WAIT_FOR_OTHER_CHECKS_EXPR,
      "wait_for_other_checks must evaluate to string 'true' for non-dispatch events and honor inputs.wait_for_other_checks on workflow_dispatch",
    );
    if (Object.hasOwn(withInputs, "publish_status")) {
      assert.equal(withInputs.publish_status, "true");
    }

    assert.equal(
      typeof withInputs.ci_ref,
      "string",
      "ci_ref must be explicitly pinned as a string (do not rely on the v1 default)",
    );
    assert.match(
      withInputs.ci_ref,
      PINNED_CI_REF_PATTERN,
      "ci_ref must be pinned to a v2+ release tag or a 40-hex commit SHA (never v1, main, or an untrusted PR ref)",
    );
  });

  it("never checks out caller or fork PR code in the reusable workflow", () => {
    const reusable = readReusableSpec();
    const jobs = reusable.jobs ?? {};
    const checkoutSteps = [];
    for (const [jobName, job] of Object.entries(jobs)) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      for (const step of steps) {
        if (typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@")) {
          checkoutSteps.push({ jobName, step });
        }
      }
    }
    assert.equal(checkoutSteps.length, 1, "reusable workflow should only check out shared CI scripts once");
    const { step } = checkoutSteps[0];
    assert.equal(step.with?.repository, "j5ik2o/ci", "checkout must target j5ik2o/ci only, never caller or fork repos");
    assert.equal(step.with?.ref, "${{ inputs.ci_ref }}", "checkout ref must use inputs.ci_ref, never PR head refs");
    assert.equal(step.with?.["persist-credentials"], false, "checkout must disable credential persistence");
  });
});

describe("reusable review-thread-resolution.yml concurrency.group (issue #38)", () => {
  it("includes inputs.required_context and inputs.base_branch so distinct callers do not cancel each other (S4)", () => {
    const reusable = readReusableSpec();
    const group = reusable.concurrency?.group;
    assert.equal(typeof group, "string", "reusable workflow must define concurrency.group");
    assert.match(
      group,
      /\binputs\.required_context\b/,
      "concurrency.group must include inputs.required_context",
    );
    assert.match(
      group,
      /\binputs\.base_branch\b/,
      "concurrency.group must include inputs.base_branch",
    );
  });

  it("keys workflow_run on PR number only when pull_requests has length 1, falling back to run-<run_id> otherwise (S5)", () => {
    const reusable = readReusableSpec();
    const group = reusable.concurrency?.group;
    assert.equal(typeof group, "string", "reusable workflow must define concurrency.group");
    assert.match(
      group,
      /github\.event\.workflow_run\.pull_requests\[0\]\s*&&\s*!github\.event\.workflow_run\.pull_requests\[1\]\s*&&\s*github\.event\.workflow_run\.pull_requests\[0\]\.number/,
      "concurrency.group must guard workflow_run.pull_requests[0].number with !github.event.workflow_run.pull_requests[1]",
    );
    assert.match(
      group,
      /format\('run-\{0\}',\s*github\.run_id\)/,
      "concurrency.group must fall back to run-<run_id> for multi-PR or empty workflow_run events",
    );
  });
});

describe("j5ik2o/ci review-thread-resolution reusable runner", () => {
  it("takes runs-on from the runs_on input, whose default is GitHub's ubuntu-latest", () => {
    const reusable = readReusableSpec();
    const input = reusable.on.workflow_call.inputs.runs_on;
    assert.ok(isPlainObject(input), "reusable workflow must declare the runs_on input");
    assert.equal(input.type, "string");
    assert.equal(input.required, false, "runs_on must be optional so existing callers keep working");
    assert.equal(JSON.parse(input.default), "ubuntu-latest", "runs_on must default to ubuntu-latest");
    for (const [name, job] of Object.entries(reusable.jobs)) {
      assert.equal(job["runs-on"], "${{ fromJSON(inputs.runs_on) }}", `job ${name} must run on the runs_on input`);
    }
  });
});
