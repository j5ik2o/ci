"""Offline adapter for tests/esa-release-gate.

The shared production module is ``scripts/esa-release-gate/gate.py`` at the
repository root. The regression suite loads this adapter through
``ESA_SHARED_ADAPTER`` and calls ``decide`` and
``collect_and_decide`` so the fixtures flow through exactly the same decision
and collection code the workflow calls.  Only the fixture shape and the scripted
reads are adapted here; no rule is reimplemented.
"""

import importlib.util
import sys
from pathlib import Path

GATE_PATH = Path(__file__).resolve().parents[2] / "scripts/esa-release-gate/gate.py"


def _load(module_name, path):
    module = sys.modules.get(module_name)
    if module is not None:
        return module
    spec = importlib.util.spec_from_file_location(module_name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


gate = _load("esa_release_gate_shared", GATE_PATH)


def _language(case):
    return gate.language_for(case["repository"])


def _facts(case):
    language = _language(case)
    return gate.Facts(
        repository=case["repository"],
        mode=case["mode"],
        sha=case["sha"],
        requested_tag=case["tag"] if case["mode"] == "publish" else None,
        parent=case["parent"],
        current=case["current"],
        changed_files=tuple(case["paths"]),
        pulls=tuple(case["pulls"]),
        tags=gate.remote_tags(case["remote_tags"]),
        on_main=case["on_main"],
        parents=case["parents"],
        required_poms=(
            tuple(case["required_poms"]) if language in gate.REQUIRED else None
        ),
        go_mod=(
            case["go_mod"].encode("ascii")
            if case.get("go_mod") is not None
            else None
        ),
        proxy_list=tuple(case["proxy_versions"]),
    )


def decide(case):
    """Pure decision over the fixture's normalized facts."""
    return gate.decide(_facts(case))


def _status_entry(status, value=None):
    return {"status": status} if status != "ok" else {"status": "ok", "value": value}


def _same_tag(case):
    language = _language(case)
    after = gate.version_of(language, case["current"])
    return {"v" + after: case["sha"]}


def _pull_pages(case, reads):
    script = reads.get("pr_pages") or ["match"]
    pages = []
    for entry in script:
        if entry == "match":
            pages.append({"status": "ok", "value": [case["pulls"][0]]})
        elif entry == "empty-attempt":
            pages.append({"status": "ok", "value": []})
        elif entry == "error":
            pages.append({"status": "error"})
        elif entry == "not-an-array":
            pages.append({"status": "invalid"})
        else:
            raise AssertionError(f"unknown pull page fixture: {entry}")
    return pages


def _evidence(case, reads):
    language = _language(case)
    ci_ref = "abc123" if reads.get("ci_ref") == "short" else case["sha"]
    event_sha = case["sha"]
    if reads.get("event_sha") == "other":
        event_sha = "2" * 40
    elif reads.get("event_sha") == "absent":
        event_sha = None

    ci_head = ci_ref
    if reads.get("ci_head") == "other":
        ci_head = "2" * 40
    elif reads.get("ci_head") == "error":
        ci_head = None

    evidence = {
        "ci_head": _status_entry("error") if ci_head is None else {"status": "ok", "value": ci_head},
        "event_commit": {"status": "ok", "value": event_sha},
        "remote_tags": {
            "status": "ok",
            "value": _same_tag(case) if reads.get("same_tag") else gate.remote_tags(case["remote_tags"]),
        },
        "current_version": {"status": "ok", "value": case["current"]},
        "changed_files": list(case["paths"]),
        "parents": case["parents"],
        "on_main": case["on_main"],
        "pull_pages": _pull_pages(case, reads),
        "pull_head": _status_entry("mismatch" if reads.get("head_sha") == "other" else "ok"),
        "merge_base": _status_entry("error" if reads.get("merge_base") == "error" else "ok"),
        "go_mod": {
            "status": "ok",
            "value": (
                case["go_mod"].encode("ascii")
                if case.get("go_mod") is not None
                else None
            ),
        },
        "proxy_list": {
            "status": "error" if reads.get("proxy_list") == "error" else "ok",
            "value": [] if reads.get("proxy_list") == "404" else list(case["proxy_versions"]),
        },
    }

    if reads.get("parent") == "absent":
        evidence["parent_version"] = {"status": "absent"}
    elif reads.get("parent") == "error":
        evidence["parent_version"] = {"status": "error"}
    elif reads.get("parent") == "blob-error":
        evidence["parent_version"] = {"status": "blob-error"}
    else:
        evidence["parent_version"] = {"status": "ok", "value": case["parent"]}

    if language in gate.REQUIRED:
        count = gate.REQUIRED[language][1]
        if "pom_status" in reads:
            evidence["required_poms"] = {
                "status": "ok",
                "value": [reads["pom_status"]] * count,
            }
        else:
            evidence["required_poms"] = {
                "status": "ok",
                "value": list(case["required_poms"]),
            }
    return evidence


def collect_and_decide(case, reads):
    """Collect through scripted reads, then decide with the production collector."""
    language = _language(case)
    request = gate.Request(
        repository=case["repository"],
        mode=case["mode"],
        sha=case["sha"],
        requested_tag=case["tag"] if case["mode"] == "publish" else None,
        ci_ref="abc123" if reads.get("ci_ref") == "short" else case["sha"],
        workflow_ref=(
            "2" * 40
            if reads.get("workflow_ref") == "other"
            else ("abc123" if reads.get("ci_ref") == "short" else case["sha"])
        ),
        event=reads.get("event", "push"),
        event_sha=(
            None
            if reads.get("event_sha") == "absent"
            else ("2" * 40 if reads.get("event_sha") == "other" else case["sha"])
        ),
    )
    reader = gate.EvidenceReader(_evidence(case, reads))
    result, trace = gate.collect(request, reader)
    # Referenced so a fixture that stops exercising the collector is obvious in
    # a diff rather than silently unused.
    assert language in gate.VERSION_FILES
    return result, trace
