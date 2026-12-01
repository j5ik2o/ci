"""Synthetic release facts and adapters for the pinned and shared gates."""

import importlib.util
import io
import json
import os
import sys
from contextlib import redirect_stderr
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PINS = json.loads((HERE / "pins.json").read_text())
SHARED = os.environ.get("ESA_TEST_TARGET") == "shared"
SHA = "1" * 40
OTHER = "2" * 40
WHOLE_PR = {"rs", "java", "kotlin", "go"}
REQUIRED = {"kotlin": 6, "scala": 12}
PATHS = {
    "rs": "lib/Cargo.toml",
    "js": "packages/library/package.json",
}


def load_module(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {name: module}), patch(
        "socket.socket", side_effect=AssertionError("release tests must use synthetic data")
    ):
        spec.loader.exec_module(module)
    return module


def snapshot_file(language, relative):
    root = Path(os.environ["ESA_PINNED_SOURCES"])
    path = root / language / relative
    digest = sha256(path.read_bytes()).hexdigest()
    if digest != PINS[language]["files"][relative]:
        raise AssertionError(f"{language}/{relative}: pinned content mismatch")
    return path


def version_text(language, version, ending="\n"):
    if language == "rs":
        return f'[package]\nname = "fixture"\nversion = "{version}"{ending}'
    if language == "js":
        return json.dumps({"version": version, "name": "fixture", "private": False})
    return version + ending


def module_path(major):
    root = "github.com/j5ik2o/event-store-adapter-go"
    return f"{root}/v{major}" if major >= 2 else root


def facts(language, mode, before="5.1.0", after="5.3.0", ending="\n"):
    repository = f"j5ik2o/event-store-adapter-{language}"
    path = PATHS.get(language, "version")
    parent = version_text(language, before, ending)
    current = version_text(language, after, ending)
    tag = "v" + after
    pull = {
        "number": 7,
        "merged_at": "2026-01-01T00:00:00Z",
        "merge_commit_sha": SHA,
        "base": {"ref": "main"},
        "head": {"repo": {"full_name": repository}, "ref": "release/" + tag},
        "whole_diff": {"files": [path], "before": parent, "after": current},
    }
    return {
        "repository": repository,
        "mode": mode,
        "sha": SHA,
        "tag": tag if mode == "publish" else None,
        "parent": parent,
        "current": current,
        "parents": 1,
        "paths": [path],
        "pulls": [pull],
        "on_main": True,
        "remote_tags": ref(tag, SHA) if mode == "publish" else "",
        "required_poms": [200] * REQUIRED.get(language, 0),
        "go_mod": f"module {module_path(int(after.split('.')[0]))}\n" if language == "go" else None,
        "proxy_versions": [],
    }


def ref(tag, sha=OTHER, annotated=False):
    peeled = f"{sha}\trefs/tags/{tag}^{{}}\n" if annotated else ""
    object_sha = "4" * 40 if annotated else sha
    return f"{object_sha}\trefs/tags/{tag}\n" + peeled


def result(decision, case, tag="", module=None):
    if decision == "reject":
        return {"decision": decision}
    output = {
        "decision": decision,
        "repository": case["repository"],
        "sha": case["sha"],
        "tag": tag,
    }
    if module is not None:
        output["module"] = module
    return output


def pinned_result(language, gate, case):
    candidate = dict(
        repository=case["repository"], sha=case["sha"], parent=case["parent"],
        current=case["current"], changed_files=tuple(case["paths"]),
        pulls=tuple(case["pulls"]), tags=gate.remote_tags(case["remote_tags"]),
        on_main=case["on_main"], parents=case["parents"],
    )
    if language == "js":
        candidate.pop("parents")
        candidate["parent"] = json.loads(candidate["parent"])
        candidate["package"] = json.loads(candidate.pop("current"))
    if language in REQUIRED:
        poms = case["required_poms"]
        published = None if None in poms else all(status == 200 for status in poms)
        candidate["required"] = gate.Required("5.2.0", published)
    if language == "go":
        candidate["go_mod"] = case["go_mod"].encode("ascii")
        candidate["proxy_list"] = tuple(case["proxy_versions"])
    try:
        with redirect_stderr(io.StringIO()):
            inputs = gate.Candidate(**candidate)
            if language == "go":
                decision = gate.check_candidate(inputs)
            else:
                decision = gate.check_candidate(case["mode"], inputs, case["tag"])
    except gate.GateError:
        return result("reject", case)
    if decision is None:
        return result("skip", case)
    if language == "go":
        tag, status, module = decision
        return result({"exists": "existing-go-tag", "new": "new-tag"}[status], case, tag, module)
    return result({"tag": "new-tag", "publish": "publish"}[case["mode"]], case, decision)
