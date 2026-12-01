#!/usr/bin/env python3
"""Aggregate a caller job result and the gate's business decision.

The two are separate facts.  A skipped job is unexecuted, not a business skip.
A failed job is an execution error, not a reject.  A reject is a business
decision only when the job succeeded and the decision document said ``reject``.
A missing or unknown value never becomes a business skip or reject.
"""

import argparse
import json
import sys

KNOWN = ("skip", "new-tag", "existing-go-tag", "publish", "reject")


def aggregate(job_result, decision, expected):
    record = {
        "job_result": job_result,
        "business_decision": decision,
        "expected": expected,
        "business_class": "unexecuted",
        "outcome": "failed",
        "reason": "",
    }
    if job_result == "skipped":
        record["reason"] = "the caller job was skipped, so the gate did not run"
        return record
    if job_result != "success":
        record["business_class"] = "error"
        record["reason"] = f"the caller job did not succeed: {job_result!r}"
        return record
    if decision not in KNOWN:
        record["business_class"] = "error"
        record["reason"] = f"the gate decision is missing or unknown: {decision!r}"
        return record

    if decision == "skip":
        record["business_class"] = "skip"
    elif decision == "reject":
        record["business_class"] = "reject"
    else:
        record["business_class"] = "write"

    if expected not in KNOWN:
        record["reason"] = f"the expected decision is missing or unknown: {expected!r}"
        return record
    if decision != expected:
        record["reason"] = f"the gate decided {decision!r}, expected {expected!r}"
        return record

    record["outcome"] = "passed"
    record["reason"] = f"the gate decided {decision!r}"
    return record


def main(argv):
    parser = argparse.ArgumentParser(prog="aggregate.py")
    parser.add_argument("--job-result", default="")
    parser.add_argument("--decision", default="")
    parser.add_argument("--expected", default="")
    parser.add_argument("--output", default="")
    args = parser.parse_args(argv[1:])
    record = aggregate(args.job_result, args.decision, args.expected)
    print(json.dumps(record, ensure_ascii=False))
    if args.output:
        with open(args.output, "a", encoding="utf-8") as output:
            output.write(f"outcome={record['outcome']}\n")
            output.write(f"business_class={record['business_class']}\n")
    return 0 if record["outcome"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
