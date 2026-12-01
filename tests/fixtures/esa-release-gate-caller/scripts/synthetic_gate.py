#!/usr/bin/env python3
"""Run the production collector for a synthetic push event and fake reads.

The outer workflow event is ``pull_request``, but the gate accepts only the
events listed by item 892.  This runner keeps the two apart.  It builds a
``Request`` for a synthetic ``push`` at the fixture SHA and feeds the production
``EvidenceReader`` a document of fake responses.  The shared checkout is the
checkout that holds this file, so ``ci_ref`` is verified against its HEAD.

A valid decision, including ``reject``, exits 0 so the aggregation can compare
it as a business decision.  A missing fixture key, a pin mismatch, or an
unexpected exception exits 1 so the aggregation can tell an execution error
from a business rejection.
"""

import argparse
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
GATE_PATH = ROOT / "scripts/esa-release-gate/gate.py"
KNOWN = ("skip", "new-tag", "existing-go-tag", "publish", "reject")
REQUIRED = (
    "repository",
    "mode",
    "sha",
    "remote_tags",
    "parent_version",
    "current_version",
    "changed_files",
    "parents",
    "on_main",
    "pull_pages",
    "pull_head",
    "merge_base",
)


def load_gate():
    spec = importlib.util.spec_from_file_location("esa_release_gate_synthetic", GATE_PATH)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def checked_out_ci_ref():
    return subprocess.run(
        ["git", "-C", str(ROOT), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def run(fixture_path, ci_ref):
    fixture = json.loads(Path(fixture_path).read_text(encoding="utf-8"))
    expected = fixture.get("expected")
    if expected not in KNOWN:
        raise ValueError(f"the fixture expected value is missing or unknown: {expected!r}")
    evidence = fixture.get("evidence")
    if not isinstance(evidence, dict):
        raise ValueError("the fixture evidence is missing")
    missing = [key for key in REQUIRED if key not in evidence]
    if missing:
        raise ValueError(f"the fixture evidence is missing: {', '.join(missing)}")
    head = checked_out_ci_ref()
    if head != ci_ref:
        raise ValueError(f"the checked-out ci HEAD {head} does not match ci_ref {ci_ref}")

    sha = evidence["sha"]
    evidence = dict(evidence)
    # The synthetic context replaces the outer event and the checkout identity.
    evidence["ci_head"] = {"status": "ok", "value": ci_ref}
    evidence["event_commit"] = {"status": "ok", "value": sha}

    gate = load_gate()
    request = gate.Request(
        repository=evidence["repository"],
        mode=evidence["mode"],
        sha=sha,
        requested_tag=evidence.get("tag") or None,
        ci_ref=ci_ref,
        workflow_ref=ci_ref,
        event="push",
        event_sha=sha,
    )
    decision, _trace = gate.collect(request, gate.EvidenceReader(evidence))
    result = decision.get("decision")
    if result not in KNOWN:
        raise ValueError(f"the gate returned a missing or unknown decision: {result!r}")
    return {"decision": result, "expected": expected}


def main(argv):
    parser = argparse.ArgumentParser(prog="synthetic_gate.py")
    parser.add_argument("--fixture", required=True)
    parser.add_argument("--ci-ref", required=True)
    parser.add_argument("--output", default="")
    args = parser.parse_args(argv[1:])
    try:
        record = run(args.fixture, args.ci_ref)
    except Exception as error:  # a test entry point must never exit 0 on an error
        print(f"synthetic gate failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(record, ensure_ascii=False))
    if args.output:
        with open(args.output, "a", encoding="utf-8") as output:
            output.write(f"decision={record['decision']}\n")
            output.write(f"expected={record['expected']}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
