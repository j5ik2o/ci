#!/usr/bin/env python3
"""Shared ESA release gate: one collector and one pure decision.

The reusable workflow ``.github/workflows/esa-release-gate.yml`` and the step a
caller runs right before a write both execute this file from the pinned
``j5ik2o/ci`` commit.  The collector reads the caller's history through an
injected reader; the decision only looks at the facts the collector produced.
Keeping the reads injectable lets the regression suite replay synthetic
evidence without network access.

The language is derived from ``github.repository`` and a fixed table; callers
cannot choose a version file, a script, or a pre-computed verdict.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Protocol, Tuple

# --------------------------------------------------------------------------- versions

NUMERIC = r"0|[1-9][0-9]*"
IDENTIFIER = r"0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*"
# Only [0-9] and [A-Za-z]; build metadata (+...) is not a release tag.
VERSION = re.compile(
    rf"({NUMERIC})\.({NUMERIC})\.({NUMERIC})(?:-((?:{IDENTIFIER})(?:\.(?:{IDENTIFIER}))*))?"
)
FULL_SHA = re.compile(r"[0-9a-f]{40}\Z")

VERSION_FILES = {
    "rs": "lib/Cargo.toml",
    "js": "packages/library/package.json",
    "java": "version",
    "kotlin": "version",
    "scala": "version",
    "go": "version",
}
WHOLE_PR = frozenset({"rs", "java", "kotlin", "go"})
REQUIRED = {"kotlin": ("5.2.0", 6), "scala": ("5.2.0", 12)}
MODULE_ROOT = "github.com/j5ik2o/event-store-adapter-go"
GO_MOD = "go.mod"
PACKAGE_HEADER = "[package]"
VERSION_LINE = re.compile(r'version = "([^"\\]*)"')
VERSION_KEY = re.compile(r'[ \t]*(?:version(?=[ \t=.])|"version"|\'version\')')
MODULE_LINE = re.compile(rb"module ([A-Za-z0-9._~/-]+)")
LIST_LINE = re.compile(rf"v(?:{VERSION.pattern})")
GROUP_PATH = "io/github/j5ik2o"

POM_ARTIFACTS = {
    "kotlin": (
        "event-store-adapter-kotlin",
        "event-store-adapter-kotlin-core",
        "event-store-adapter-kotlin-dynamodb",
        "event-store-adapter-kotlin-spanner",
        "event-store-adapter-kotlin-bigtable",
        "event-store-adapter-kotlin-sqlite",
    ),
    "scala": tuple(
        f"event-store-adapter-scala{'-' + project if project else ''}_{binary}"
        for project in ("", "core", "dynamodb", "spanner", "bigtable", "sqlite")
        for binary in ("2.13", "3")
    ),
}

MAX_EMPTY_PULL_READS = 5


class GateError(Exception):
    """A fact or rule that forbids a write.  Nothing is written."""


class ReadError(Exception):
    """A read that could not answer the question.  Never treated as absence."""


# --------------------------------------------------------------------------- version files


@dataclass(frozen=True)
class Located:
    version: str
    start: int
    end: int


@dataclass(frozen=True)
class Parents:
    """The candidate commit, its parent count, and its first parent."""

    candidate: str
    count: int
    parent: str


def parse(version, release_only=True):
    """Return a sortable key for a SemVer string, or None when it is not one."""
    if not isinstance(version, str):
        return None
    match = VERSION.fullmatch(version)
    if not match or (release_only and match.group(4)):
        return None
    core = tuple(int(part) for part in match.groups()[:3])
    if match.group(4) is None:
        return core + (1, ())
    identifiers = tuple(
        (0, int(part)) if part.isdigit() else (1, part)
        for part in match.group(4).split(".")
    )
    return core + (0, identifiers)


def language_for(repository):
    prefix = "j5ik2o/event-store-adapter-"
    if not isinstance(repository, str) or not repository.startswith(prefix):
        return None
    suffix = repository[len(prefix):]
    return suffix if suffix in VERSION_FILES else None


def stable_tags(names):
    return {name: parse(name[1:]) for name in names if name.startswith("v") and parse(name[1:])}


def latest_tag(names):
    candidates = [(key, name) for name, key in stable_tags(names).items()]
    return max(candidates)[1] if candidates else None


def remote_tags(ls_remote):
    """Turn ``git ls-remote --tags`` output into {tag: commit}.

    An annotated tag's peeled ``^{}`` line wins over the tag object's own SHA.
    """
    tags = {}
    for line in (ls_remote or "").splitlines():
        if not line.strip():
            continue
        sha, ref = line.split("\t", 1)
        name = ref.removeprefix("refs/tags/")
        if name.endswith("^{}"):
            tags[name[:-3]] = sha
        else:
            tags.setdefault(name, sha)
    return tags


def _comment_or_blank(line):
    stripped = line.strip(" \t")
    return stripped == "" or stripped.startswith("#")


def locate_version(text):
    """Locate ``[package].version`` in a Cargo.toml without trusting lookalikes."""
    lines = text.split("\n")
    offsets, position = [], 0
    for line in lines:
        offsets.append(position)
        position += len(line) + 1
    index = 0
    while index < len(lines) and _comment_or_blank(lines[index]):
        index += 1
    if index == len(lines) or lines[index] != PACKAGE_HEADER:
        raise GateError(f'{VERSION_FILES["rs"]} must start with the table {PACKAGE_HEADER}')
    found = None
    for number in range(index + 1, len(lines)):
        line = lines[number]
        if line.lstrip(" \t").startswith("["):
            break
        if not VERSION_KEY.match(line):
            continue
        match = VERSION_LINE.fullmatch(line)
        if found is not None or not match:
            raise GateError(
                f'{VERSION_FILES["rs"]} must hold exactly one line `version = "X.Y.Z"` '
                f"in {PACKAGE_HEADER}, but holds {line!r}"
            )
        if parse(match.group(1), release_only=False) is None:
            raise GateError(
                f'{VERSION_FILES["rs"]} holds the version {match.group(1)!r}, '
                "which is not X.Y.Z[-prerelease]"
            )
        start = offsets[number] + len('version = "')
        found = Located(match.group(1), start, start + len(match.group(1)))
    if found is None:
        raise GateError(f'{VERSION_FILES["rs"]} has no line `version = "X.Y.Z"` in {PACKAGE_HEADER}')
    try:
        parsed = tomllib.loads(text)
    except tomllib.TOMLDecodeError as error:
        raise GateError(f'{VERSION_FILES["rs"]} is not valid TOML: {error}') from error
    package = parsed.get("package")
    if not isinstance(package, dict) or package.get("version") != found.version:
        raise GateError(
            f'{VERSION_FILES["rs"]}: the line `version = "{found.version}"` is not the '
            f'version that TOML reads'
        )
    return found


def set_cargo_version(text, version):
    if parse(version) is None:
        raise GateError(f"{version!r} is not a release version (X.Y.Z)")
    located = locate_version(text)
    result = text[: located.start] + version + text[located.end:]
    if locate_version(result).version != version:
        raise GateError(f'{VERSION_FILES["rs"]}: the version could not be written')
    return result


def split_version_file(text):
    """Split a one-line version file into (version, trailing newline or "")."""
    if not isinstance(text, str):
        raise GateError('the version file must be text')
    body, newline = (text[:-1], "\n") if text.endswith("\n") else (text, "")
    if parse(body, release_only=False) is None:
        raise GateError(f"the version file must hold a single version on one line, but holds {text!r}")
    return body, newline


def set_line_version(text, version):
    if parse(version) is None:
        raise GateError(f"{version!r} is not a release version (X.Y.Z)")
    return version + split_version_file(text)[1]


def read_go_version(text):
    if not isinstance(text, str) or not text.endswith("\n") or "\n" in text[:-1]:
        raise GateError(
            f"{GO_MOD.replace('go.mod', 'version')} must hold exactly one line X.Y.Z ending "
            f"with a newline, but holds {text!r}"
        )
    version = text[:-1]
    if parse(version, release_only=False) is None:
        raise GateError(f"version holds {version!r}, which is not X.Y.Z[-prerelease]")
    return version


def write_go_version(version):
    if parse(version) is None:
        raise GateError(f"{version!r} is not a release version (X.Y.Z)")
    return f"{version}\n"


def version_of(language, text):
    if text is None:
        raise GateError("the version file is missing")
    if language == "rs":
        return locate_version(text).version
    if language == "js":
        try:
            data = json.loads(text)
        except json.JSONDecodeError as error:
            raise GateError(f"the package file is not JSON: {error}") from error
        if not isinstance(data, dict):
            raise GateError("the package file is not a JSON object")
        return data.get("version")
    if language in ("java", "kotlin", "scala"):
        return split_version_file(text)[0]
    if language == "go":
        return read_go_version(text)
    raise GateError(f"unknown language {language!r}")


def whole_pull_is_the_version(language, pull, after):
    """The PR as a whole (merge-base to head) changes only the version file."""
    diff = pull.get("whole_diff")
    if not isinstance(diff, dict):
        return False
    if language == "rs":
        path = VERSION_FILES["rs"]
        if diff.get("files") != [path]:
            return False
        before_text, after_text = diff.get("before"), diff.get("after")
        if not isinstance(before_text, str) or not isinstance(after_text, str):
            return False
        try:
            return (
                locate_version(after_text).version == after
                and locate_version(before_text).version != after
                and set_cargo_version(before_text, after) == after_text
            )
        except GateError:
            return False
    if language in ("java", "kotlin"):
        path = VERSION_FILES[language]
        if diff.get("files") != [path]:
            return False
        before_text, after_text = diff.get("before"), diff.get("after")
        if not isinstance(before_text, str) or not isinstance(after_text, str):
            return False
        try:
            after_version, _ = split_version_file(after_text)
            before_version, _ = split_version_file(before_text)
            return (
                after_version == after
                and before_version != after
                and set_line_version(before_text, after) == after_text
            )
        except GateError:
            return False
    if language == "go":
        if diff.get("files") != [VERSION_FILES["go"]]:
            return False
        before_text, after_text = diff.get("before"), diff.get("after")
        if not isinstance(before_text, str) or not isinstance(after_text, str):
            return False
        try:
            return read_go_version(after_text) == after and read_go_version(before_text) != after
        except GateError:
            return False
    return True


def module_path(data):
    if not isinstance(data, (bytes, bytearray)):
        raise GateError(f"{GO_MOD} must be read as bytes")
    lines = bytes(data).split(b"\n")
    index = 0
    while index < len(lines) and (lines[index] == b"" or lines[index].startswith(b"//")):
        index += 1
    head = b"\n".join(lines[: index + 1])
    if b"\r" in head or any(byte > 0x7F for byte in head):
        raise GateError(f"{GO_MOD} has a carriage return or a non-ASCII byte before or in the module line")
    if index == len(lines):
        raise GateError(f"{GO_MOD} has no module line")
    match = MODULE_LINE.fullmatch(lines[index])
    if not match:
        raise GateError(f"the first line of {GO_MOD} must be exactly `module <path>`, but is {lines[index]!r}")
    path = match.group(1).decode("ascii")
    if "//" in path or path.startswith("/") or path.endswith("/"):
        raise GateError(f"the module path {path!r} in {GO_MOD} is not a plain path")
    if any(line.startswith(b"module") for line in lines[index + 1:]):
        raise GateError(f"{GO_MOD} has another line starting with module")
    return path


def expected_module(version):
    number = int(VERSION.fullmatch(version).group(1))
    return MODULE_ROOT if number < 2 else f"{MODULE_ROOT}/v{number}"


def check_module(version, path):
    expected = expected_module(version)
    if path != expected:
        raise GateError(f"the version {version} needs the module path {expected}, but {GO_MOD} declares {path}")
    return path


# --------------------------------------------------------------------------- facts


@dataclass(frozen=True)
class Facts:
    repository: str
    mode: str
    sha: str
    requested_tag: Optional[str]
    parent: Optional[str]
    current: Optional[str]
    changed_files: Tuple[str, ...]
    pulls: Tuple[dict, ...]
    tags: dict
    on_main: bool
    parents: int = 1
    required_poms: Optional[Tuple[Optional[int], ...]] = None
    go_mod: Optional[bytes] = None
    proxy_list: Tuple[str, ...] = ()


def merged_from(pull, candidate_repository, candidate_sha, branch):
    try:
        head = pull["head"]
        base = pull["base"]
        return (
            bool(pull["merged_at"])
            and pull["merge_commit_sha"] == candidate_sha
            and base["ref"] == "main"
            and head["ref"] == branch
            and head["repo"] is not None
            and head["repo"]["full_name"] == candidate_repository
        )
    except (KeyError, TypeError):
        return False


def _out(decision, facts, tag="", module=None):
    if decision == "reject":
        return {"decision": "reject"}
    output = {
        "decision": decision,
        "repository": facts.repository,
        "sha": facts.sha,
        "tag": tag,
    }
    if module is not None:
        output["module"] = module
    return output


def _json_equal(left, right):
    """Compare parsed JSON values while keeping bool distinct from int and float."""
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(
            _json_equal(left[key], right[key]) for key in left
        )
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            _json_equal(left_item, right_item) for left_item, right_item in zip(left, right)
        )
    return type(left) is type(right) and left == right


def _approved_release(language, facts, before, after):
    version = parse(after)
    if version is None:
        raise GateError(f"{after} is not a release version (X.Y.Z)")
    if not facts.on_main:
        raise GateError(f"{facts.sha} is not reachable from main")
    if facts.parents != 1:
        raise GateError(f"{facts.sha} has {facts.parents} parents; only a squash merge is released")
    path = VERSION_FILES[language]
    if list(facts.changed_files) != [path]:
        raise GateError(f"the commit must change only {path}, but changes {list(facts.changed_files)}")

    if language == "rs":
        if set_cargo_version(facts.parent, after) != facts.current:
            raise GateError(f"the commit must change only the version in {path} (P5)")
    elif language == "js":
        parent = json.loads(facts.parent)
        package = json.loads(facts.current)
        if not isinstance(parent, dict) or not isinstance(package, dict):
            raise GateError(f"the commit must change only the version in {path}")
        if not _json_equal(dict(parent, version=after), package):
            raise GateError(f"the commit must change only the version in {path}")
    elif language in ("java", "kotlin"):
        _, parent_newline = split_version_file(facts.parent)
        _, current_newline = split_version_file(facts.current)
        if parent_newline != current_newline:
            raise GateError(f"the commit must change only the version in {path}, not the line ending")
        if set_line_version(facts.parent, after) != facts.current:
            raise GateError(f"the commit must change only the version in {path}")
    elif language == "scala":
        _, parent_newline = split_version_file(facts.parent)
        _, current_newline = split_version_file(facts.current)
        if parent_newline != current_newline:
            raise GateError(f"the commit must change only the version in {path}, not the line ending")
        if set_line_version(facts.parent, after) != facts.current:
            raise GateError(f"the commit must change only the version in {path}")
    elif language == "go":
        if facts.current != write_go_version(after):
            raise GateError(f"{path} must be exactly {write_go_version(after)!r}")
    else:
        raise GateError(f"unknown language {language!r}")

    previous = parse(before, release_only=False)
    if previous is None or version <= previous:
        raise GateError(f"{after} must be greater than the previous version {before}")

    required = REQUIRED.get(language)
    if required is not None:
        required_version, count = required
        if version > parse(required_version):
            statuses = facts.required_poms
            if statuses is None or len(statuses) != count:
                raise GateError(f"could not read whether {required_version} is published")
            if any(status != 200 for status in statuses):
                raise GateError(f"{after} must wait until {required_version} is published")

    branch = f"release/v{after}"
    if not facts.pulls:
        raise GateError(f"no pull request is associated with {facts.sha} yet; re-run the job")
    merged = [
        pull
        for pull in facts.pulls
        if merged_from(pull, facts.repository, facts.sha, branch)
    ]
    if len(merged) != 1:
        raise GateError(
            f"{facts.sha} is not the squash merge of a pull request from "
            f"{facts.repository}:{branch} into main; restore the version with a pull request"
        )
    if language in WHOLE_PR and not whole_pull_is_the_version(language, merged[0], after):
        raise GateError(
            f"the pull request #{merged[0].get('number')} as a whole must change only "
            f"{path} to {after}; restore the version with a pull request"
        )

    if language == "go":
        if facts.go_mod is None:
            raise GateError(f"{facts.sha} has no {GO_MOD}")
        return check_module(after, module_path(facts.go_mod))

    tag = f"v{after}"
    newest = latest_tag([name for name in facts.tags if name != tag])
    if newest and version <= parse(newest[1:]):
        raise GateError(f"{after} must be greater than the latest tag {newest}")
    return tag


def decide(facts):
    """Pure decision over normalized facts.  Never performs a write."""
    try:
        return _decide(facts)
    except GateError:
        return {"decision": "reject"}
    except (KeyError, TypeError, ValueError, json.JSONDecodeError):
        return {"decision": "reject"}


def _decide(facts):
    language = language_for(facts.repository)
    if language is None:
        raise GateError(f"{facts.repository!r} is not one of the six release repositories")
    if facts.mode not in ("tag", "publish"):
        raise GateError(f"unknown mode {facts.mode!r}")
    if language == "go" and facts.mode != "tag":
        raise GateError("Go publishes by pushing a tag; publish mode is not supported")
    if facts.parent is None:
        if facts.mode == "tag":
            return _out("skip", facts)
        raise GateError(f"the parent of {facts.sha} has no {VERSION_FILES[language]}")
    if facts.current is None:
        raise GateError(f"{facts.sha} has no {VERSION_FILES[language]}")

    after = version_of(language, facts.current)
    before = version_of(language, facts.parent)
    if facts.mode == "tag" and parse(after) is None:
        return _out("skip", facts)
    if facts.mode == "tag" and before == after:
        return _out("skip", facts)

    tag = f"v{after}"
    remote = facts.tags.get(tag)

    if language == "go":
        for name in facts.proxy_list:
            if LIST_LINE.fullmatch(name) is None:
                raise GateError(f"the Go proxy list has the line {name!r}, which is not a version")
        module = _approved_release(language, facts, before, after)
        if remote == facts.sha:
            return _out("existing-go-tag", facts, tag, module)
        if remote is not None:
            raise GateError(f"tag {tag} already exists on another commit {remote}")
        names = [name for name in facts.tags if name != tag]
        names += [name for name in facts.proxy_list if name != tag]
        newest = latest_tag(names)
        if newest and parse(after) <= parse(newest[1:]):
            raise GateError(
                f"{after} must be greater than the latest version {newest} "
                "(the remote release tags and the proxy list)"
            )
        if tag in facts.proxy_list:
            raise GateError(f"the Go module proxy already lists {tag}; a version is never tagged twice")
        return _out("new-tag", facts, tag, module)

    if facts.mode == "tag" and remote == facts.sha:
        # A rerun after the tag already reached the same commit writes nothing,
        # even if a newer tag appeared meanwhile.
        return _out("skip", facts)

    _approved_release(language, facts, before, after)

    if facts.mode == "publish":
        if facts.requested_tag != tag:
            raise GateError(f"tag {facts.requested_tag} does not match the version {after}")
        if remote != facts.sha:
            raise GateError(f"tag {tag} does not point at {facts.sha} on the remote")
        return _out("publish", facts, tag)

    if remote is None:
        return _out("new-tag", facts, tag)
    raise GateError(f"tag {tag} already exists on another commit {remote}")


# --------------------------------------------------------------------------- collection


INVALID = object()


@dataclass(frozen=True)
class Request:
    repository: str
    mode: str
    sha: str
    requested_tag: Optional[str]
    ci_ref: str
    workflow_ref: str
    event: str
    event_sha: Optional[str]


class Reader(Protocol):
    def read_ci_head(self) -> str: ...
    def read_event_commit(self, ref: str) -> str: ...
    def read_remote_tags(self) -> dict: ...
    def read_parent_version(self) -> Optional[str]: ...
    def read_current_version(self) -> Optional[str]: ...
    def read_changed_files(self) -> Tuple[str, ...]: ...
    def read_parent_count(self) -> int: ...
    def read_on_main(self) -> bool: ...
    def read_pull_page(self, page: int): ...
    def read_pull_head(self, pull: dict) -> str: ...
    def read_merge_base(self, pull: dict) -> str: ...
    def read_go_mod(self) -> Optional[bytes]: ...
    def read_proxy_versions(self) -> Tuple[str, ...]: ...
    def read_pom_statuses(self, language: str) -> Tuple[Optional[int], ...]: ...


def _workflow_ref_matches(ref, ci_ref):
    if not isinstance(ref, str):
        return False
    return ref == ci_ref or ref.endswith("@" + ci_ref)


def _collect_pull_pages(reader):
    pulls = []
    page = 1
    empty_reads = 0
    while True:
        result = reader.read_pull_page(page)
        if result is INVALID:
            raise ReadError("the pull request page is not an array")
        if not result:
            if pulls or page > 1:
                return tuple(pulls)
            empty_reads += 1
            if empty_reads >= MAX_EMPTY_PULL_READS:
                return tuple(pulls)
            continue
        pulls.extend(result)
        page += 1


def collect(request, reader):
    """Collect one candidate's facts through ``reader`` and decide.

    Returns ``(decision, trace)``.  ``ReadError`` becomes a rejection; a read
    that could not answer is never converted into absence.
    """
    trace = []
    try:
        return _collect(request, reader, trace), trace
    except (GateError, ReadError):
        return {"decision": "reject"}, trace


def _collect(request, reader, trace):
    language = language_for(request.repository)
    if language is None:
        raise GateError("unknown repository")
    if request.mode not in ("tag", "publish"):
        raise GateError("unknown mode")
    if language == "go" and request.mode != "tag":
        raise GateError("Go publish mode is not supported")
    if not FULL_SHA.fullmatch(request.sha or ""):
        raise GateError("the candidate sha is not a full commit SHA")
    if not FULL_SHA.fullmatch(request.ci_ref or ""):
        raise GateError("ci_ref is not a full commit SHA")
    if not _workflow_ref_matches(request.workflow_ref, request.ci_ref):
        raise GateError("the workflow ref does not match ci_ref")

    allowed_events = ("push",) if request.mode == "tag" else (
        ("push", "workflow_dispatch") if language == "js" else ("push",)
    )
    if request.event not in allowed_events:
        raise GateError(f"mode {request.mode} does not accept the {request.event!r} event")
    if request.event_sha is None:
        raise GateError("the original event SHA could not be restored")
    if reader.read_event_commit(request.event_sha) != request.sha:
        raise GateError("the event does not point at the candidate")

    if reader.read_ci_head() != request.ci_ref:
        raise GateError("the checked-out ci HEAD does not match ci_ref")

    tags = reader.read_remote_tags()
    parent = reader.read_parent_version()

    if parent is None:
        facts = Facts(
            repository=request.repository,
            mode=request.mode,
            sha=request.sha,
            requested_tag=request.requested_tag,
            parent=None,
            current=None,
            changed_files=(),
            pulls=(),
            tags=tags,
            on_main=True,
        )
        return decide(facts)

    current = reader.read_current_version()
    if current is None:
        raise GateError("the candidate has no version file")
    changed_files = reader.read_changed_files()
    parents = reader.read_parent_count()
    on_main = reader.read_on_main()
    pulls = _collect_pull_pages(reader)

    if language in WHOLE_PR:
        for pull in pulls:
            reader.read_pull_head(pull)
            reader.read_merge_base(pull)

    go_mod = reader.read_go_mod() if language == "go" else None
    proxy_list = ()
    if language == "go":
        after_version = version_of("go", current)
        skips = request.mode == "tag" and (
            parse(after_version) is None or version_of("go", parent) == after_version
        )
        if not skips:
            tag = f"v{after_version}"
            if tags.get(tag) != request.sha:
                trace.append("proxy-list")
                proxy_list = reader.read_proxy_versions()

    required_poms = None
    if language in REQUIRED:
        try:
            required_poms = reader.read_pom_statuses(language)
        except ReadError:
            required_poms = None

    facts = Facts(
        repository=request.repository,
        mode=request.mode,
        sha=request.sha,
        requested_tag=request.requested_tag,
        parent=parent,
        current=current,
        changed_files=tuple(changed_files),
        pulls=pulls,
        tags=tags,
        on_main=on_main,
        parents=parents,
        required_poms=required_poms,
        go_mod=go_mod,
        proxy_list=tuple(proxy_list),
    )
    return decide(facts)


# --------------------------------------------------------------------------- injected evidence


def _ok(value):
    return {"status": "ok", "value": value}


class EvidenceReader(Reader):
    """Reader over a pre-collected evidence document.

    The caller or a preparation step gathers raw pages and blobs; this reader
    serves them and the collector keeps the pagination, retry and
    absent-versus-unreadable rules in one place.  It is also the shape the
    regression adapter builds.
    """

    def __init__(self, evidence):
        self.evidence = evidence
        self._pages = list(evidence.get("pull_pages", []))
        self._cursor = 0

    def _field(self, name, default=None):
        entry = self.evidence.get(name, default)
        if entry is None:
            return default
        if entry.get("status") == "error":
            raise ReadError(f"{name} could not be read")
        return entry

    def read_ci_head(self):
        return self._field("ci_head", _ok(""))["value"]

    def read_event_commit(self, ref):
        return self._field("event_commit", _ok(ref))["value"]

    def read_remote_tags(self):
        return dict(self._field("remote_tags", _ok({}))["value"])

    def read_parent_version(self):
        entry = self.evidence.get("parent_version", _ok(None))
        if entry.get("status") in ("error", "blob-error"):
            raise ReadError("the parent version file could not be read")
        if entry.get("status") == "absent":
            return None
        return entry.get("value")

    def read_current_version(self):
        return self._field("current_version", _ok(None))["value"]

    def read_changed_files(self):
        return tuple(self.evidence.get("changed_files", ()))

    def read_parent_count(self):
        return int(self.evidence.get("parents", 1))

    def read_on_main(self):
        return bool(self.evidence.get("on_main", True))

    def read_pull_page(self, page):
        if self._cursor >= len(self._pages):
            return []
        entry = self._pages[self._cursor]
        self._cursor += 1
        if entry.get("status") == "error":
            raise ReadError("a pull request page could not be read")
        if entry.get("status") == "invalid":
            return INVALID
        return entry.get("value", [])

    def read_pull_head(self, pull):
        entry = self.evidence.get("pull_head", _ok(None))
        if entry.get("status") == "mismatch":
            raise ReadError("the fetched head does not match the pull request detail")
        if entry.get("status") == "error":
            raise ReadError("the pull request head could not be read")
        return entry.get("value") or pull.get("head", {}).get("sha")

    def read_merge_base(self, pull):
        entry = self.evidence.get("merge_base", _ok(None))
        if entry.get("status") == "error":
            raise ReadError("the merge base could not be read")
        return entry.get("value")

    def read_go_mod(self):
        entry = self.evidence.get("go_mod", _ok(None))
        if entry.get("status") == "error":
            raise ReadError(f"{GO_MOD} could not be read")
        return entry.get("value")

    def read_proxy_versions(self):
        entry = self.evidence.get("proxy_list", _ok([]))
        if entry.get("status") == "error":
            raise ReadError("the Go proxy list could not be read")
        return tuple(entry.get("value", []))

    def read_pom_statuses(self, language):
        entry = self.evidence.get("required_poms", _ok(None))
        if entry.get("status") == "error":
            raise ReadError("repo1 could not be read")
        value = entry.get("value")
        return None if value is None else tuple(value)


# --------------------------------------------------------------------------- git/gh reader


def _run(argv, cwd=None, env=None, text=True):
    try:
        result = subprocess.run(
            argv,
            cwd=cwd,
            env=env,
            check=False,
            capture_output=True,
            text=text,
        )
    except OSError as error:
        raise ReadError(f"could not run {argv[0]}: {error}") from error
    if result.returncode != 0:
        if text:
            message = result.stderr.strip()
        else:
            message = result.stderr.decode("utf-8", "replace").strip()
        raise ReadError(message or f"{argv[0]} failed")
    return result.stdout


class GithubReader(Reader):
    """Read the caller's history with the pinned interpreter's git and gh.

    Reads are read-only.  A failure raises ``ReadError``; it never becomes an
    empty answer.  The regression suite exercises the collector with
    ``EvidenceReader`` and mock registries; the Actions runtime is a later
    acceptance step.
    """

    def __init__(self, repository, candidate_dir, ci_dir, event, sha):
        self.repository = repository
        self.candidate_dir = str(candidate_dir)
        self.ci_dir = str(ci_dir)
        self.event = event
        self.sha = sha
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
        self.env = dict(os.environ)
        if token:
            self.env["GH_TOKEN"] = token
        self.paths = VERSION_FILES

    def _git(self, *args):
        return _run(["git", "-C", self.candidate_dir, *args], env=self.env)

    def _git_bytes(self, *args):
        return _run(["git", "-C", self.candidate_dir, *args], env=self.env, text=False)

    def _gh(self, route):
        return _run(["gh", "api", route], env=self.env)

    def _blob_text(self, spec):
        data = self._git_bytes("show", spec)
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as error:
            raise ReadError(f"{spec} is not valid UTF-8") from error

    def read_ci_head(self):
        return _run(["git", "-C", self.ci_dir, "rev-parse", "HEAD"], env=self.env).strip()

    def read_event_commit(self, ref):
        # A tag push reports the tag object; peel it.  A commit peels to itself.
        try:
            return self._git("rev-parse", f"{ref}^{{commit}}").strip()
        except ReadError as error:
            raise ReadError("the event ref could not be resolved to a commit") from error

    def read_remote_tags(self):
        out = _run(
            ["gh", "api", "--paginate", "--slurp", f"repos/{self.repository}/tags?per_page=100"],
            env=self.env,
        )
        try:
            pages = json.loads(out)
        except json.JSONDecodeError as error:
            raise ReadError(f"the tag list is not JSON: {error}") from error
        if not isinstance(pages, list):
            raise ReadError("the tag list is not an array")
        entries = []
        for page in pages:
            if not isinstance(page, list):
                raise ReadError("a tag page is not an array")
            entries.extend(page)
        tags = {}
        for entry in entries:
            try:
                tags[entry["name"]] = entry["commit"]["sha"]
            except (KeyError, TypeError) as error:
                raise ReadError("a tag entry is malformed") from error
        return tags

    def _parent_sha(self):
        line = self._git("rev-list", "--parents", "-n", "1", self._sha()).split()
        if len(line) < 2:
            raise ReadError("the candidate has no parent")
        return Parents(candidate=line[0], count=len(line) - 1, parent=line[1])

    def _sha(self):
        return self.sha

    def _mode(self, commit, path):
        listed = self._git("ls-tree", commit, "--", path)
        if not listed.strip():
            return None
        return listed.split(None, 1)[0]

    def _require_same_mode(self, before, after, path):
        if self._mode(before, path) != self._mode(after, path):
            raise GateError(f"{path} must not change its Git mode")

    def read_parent_version(self):
        parent = self._parent_sha().parent
        path = self.paths[language_for(self.repository)]
        # A readable parent tree with no path is confirmed absence.  A tree we
        # cannot read raises instead of turning into absence.
        listed = self._git("ls-tree", "--name-only", parent, "--", path)
        if not listed.strip():
            return None
        return self._blob_text(f"{parent}:{path}")

    def read_current_version(self):
        path = self.paths[language_for(self.repository)]
        return self._blob_text(f"{self._sha()}:{path}")

    def read_changed_files(self):
        parent = self._parent_sha().parent
        files = tuple(
            line for line in self._git("diff", "--name-only", parent, self._sha()).splitlines() if line
        )
        path = self.paths[language_for(self.repository)]
        if path in files:
            self._require_same_mode(parent, self._sha(), path)
        return files

    def read_parent_count(self):
        return self._parent_sha().count

    def read_on_main(self):
        out = self._gh(f"repos/{self.repository}/compare/{self._sha()}...main")
        try:
            status = json.loads(out)["status"]
        except (json.JSONDecodeError, KeyError, TypeError) as error:
            raise ReadError("the main comparison could not be read") from error
        return status in ("ahead", "identical")

    def read_pull_page(self, page):
        out = self._gh(
            f"repos/{self.repository}/commits/{self._sha()}/pulls?per_page=100&page={page}"
        )
        try:
            entries = json.loads(out)
        except json.JSONDecodeError as error:
            raise ReadError(f"the pull request page is not JSON: {error}") from error
        if not isinstance(entries, list):
            return INVALID
        return entries

    def read_pull_head(self, pull):
        number = pull.get("number")
        head = pull.get("head", {}).get("sha")
        if not number or not head:
            raise ReadError("the pull request has no number or head")
        out = self._git("ls-remote", "origin", f"refs/pull/{number}/head")
        if not out.strip():
            raise ReadError("the pull request head ref is unavailable")
        return out.split()[0]

    def read_merge_base(self, pull):
        parent = self._parent_sha().parent
        head = self.read_pull_head(pull)
        try:
            self._git("fetch", "--no-tags", "origin", head)
        except ReadError:
            pass
        base = self._git("merge-base", parent, head).strip()
        language = language_for(self.repository)
        if language in WHOLE_PR:
            path = VERSION_FILES[language]
            try:
                files = [
                    line
                    for line in self._git("diff", "--name-only", base, head).splitlines()
                    if line
                ]
                self._require_same_mode(base, head, path)
                before = self._blob_text(f"{base}:{path}")
                after = self._blob_text(f"{head}:{path}")
            except ReadError:
                # Leave whole_diff missing; the pure gate rejects a PR whose
                # whole diff cannot be read.
                return base
            pull["whole_diff"] = {"files": files, "before": before, "after": after}
        return base

    def read_go_mod(self):
        return self._git_bytes("show", f"{self._sha()}:{GO_MOD}")

    def read_proxy_versions(self):
        module = expected_module(read_go_version(self.read_current_version()))
        body, status = _http_get(f"https://proxy.golang.org/{module}/@v/list")
        if body is None:
            raise ReadError("the Go proxy list could not be read")
        if status == 404:
            return ()
        return tuple(line for line in body.decode("utf-8").splitlines() if line)

    def read_pom_statuses(self, language):
        required_version, _ = REQUIRED[language]
        statuses = []
        for artifact in POM_ARTIFACTS[language]:
            url = (
                f"https://repo1.maven.org/maven2/{GROUP_PATH}/{artifact}/"
                f"{required_version}/{artifact}-{required_version}.pom"
            )
            statuses.append(_http_status(url))
        return tuple(statuses)


def _http_status(url):
    request = urllib.request.Request(url, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code
    except (urllib.error.URLError, OSError):
        return None


def _http_get(url):
    try:
        with urllib.request.urlopen(url, timeout=20) as response:
            return response.read(), response.status
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return b"", 404
        return None, error.code
    except (urllib.error.URLError, OSError):
        return None, None


# --------------------------------------------------------------------------- CLI


OUTPUT_KEYS = ("decision", "repository", "sha", "tag", "module")


def _emit(result, output_path):
    print(json.dumps(result, ensure_ascii=False))
    if output_path:
        with open(output_path, "a", encoding="utf-8") as output:
            for key in OUTPUT_KEYS:
                value = result.get(key, "")
                output.write(f"{key}={value}\n")


def _request_from_args(args):
    return Request(
        repository=args.repository,
        mode=args.mode,
        sha=args.sha,
        requested_tag=args.tag or None,
        ci_ref=args.ci_ref,
        workflow_ref=args.workflow_ref or args.ci_ref,
        event=args.event,
        event_sha=args.event_sha or None,
    )


def _facts_from_document(document):
    return Facts(
        repository=document["repository"],
        mode=document["mode"],
        sha=document["sha"],
        requested_tag=document.get("tag"),
        parent=document.get("parent"),
        current=document.get("current"),
        changed_files=tuple(document.get("paths", ())),
        pulls=tuple(document.get("pulls", ())),
        tags=document.get("tags", {}),
        on_main=bool(document.get("on_main", False)),
        parents=int(document.get("parents", 1)),
        required_poms=(
            None
            if document.get("required_poms") is None
            else tuple(document["required_poms"])
        ),
        go_mod=None if document.get("go_mod") is None else document["go_mod"].encode("ascii"),
        proxy_list=tuple(document.get("proxy_versions", ())),
    )


def main(argv):
    parser = argparse.ArgumentParser(prog="gate.py")
    commands = parser.add_subparsers(dest="command", required=True)

    collect_parser = commands.add_parser("collect", help="collect, then decide")
    collect_parser.add_argument("--repository", required=True)
    collect_parser.add_argument("--mode", required=True, choices=("tag", "publish"))
    collect_parser.add_argument("--sha", required=True)
    collect_parser.add_argument("--tag", default="")
    collect_parser.add_argument("--ci-ref", required=True)
    collect_parser.add_argument("--workflow-ref", default="")
    collect_parser.add_argument("--event", default="push")
    collect_parser.add_argument("--event-sha", default="")
    collect_parser.add_argument("--candidate-dir", required=True)
    collect_parser.add_argument("--ci-dir", required=True)
    collect_parser.add_argument("--output", default="")

    decide_parser = commands.add_parser("decide", help="decide from an evidence document")
    decide_parser.add_argument("--evidence", required=True)
    decide_parser.add_argument("--output", default="")

    args = parser.parse_args(argv[1:])
    if args.command == "decide":
        with open(args.evidence, encoding="utf-8") as source:
            result = decide(_facts_from_document(json.load(source)))
        _emit(result, args.output)
        return 0 if result["decision"] != "reject" else 1

    request = _request_from_args(args)
    reader = GithubReader(args.repository, args.candidate_dir, args.ci_dir, args.event, args.sha)
    result, trace = collect(request, reader)
    _emit(result, args.output)
    if result["decision"] == "reject":
        print("release gate rejected the candidate", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
