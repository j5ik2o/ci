#!/usr/bin/env python3
"""Run `quint verify` (Apalache) serially with isolated temp dirs, dynamic ports,
process-group cleanup, and PR reverse-import transitive closure selection.
"""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from typing import Iterable, Literal, Optional, Sequence

Mode = Literal["pr", "full"]
PrefetchStatus = Literal[
    "skipped-no-specs",
    "skipped-no-version",
    "already-present",
    "downloaded",
    "failed",
]

PREFETCH_SPEC_MODULE = "quint_verify_prefetch"
PREFETCH_SPEC_SOURCE = f"""module {PREFETCH_SPEC_MODULE} {{
  var x: int
  action init = x' = 0
  action step = x' = x
  val inv = x == 0
}}
"""

COMMENT_OR_STRING_RE = re.compile(
    r'"(?:\\.|[^"\\])*"|//[^\n]*|/\*[\s\S]*?\*/'
)
TOKEN_RE = re.compile(r'"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*|[(){}]')
STATEMENT_KEYWORDS = frozenset(
    {
        "module",
        "val",
        "var",
        "def",
        "pure",
        "action",
        "temporal",
        "type",
        "const",
        "assume",
        "run",
        "import",
        "export",
    }
)


@dataclass(frozen=True)
class SpecEntry:
    spec: str
    invariant: str
    max_steps: int
    main: Optional[str] = None
    timeout_sec: int = 60
    full_max_steps: Optional[int] = None
    full_timeout_sec: Optional[int] = None

    def effective_max_steps(self, mode: Mode) -> int:
        if mode == "full" and self.full_max_steps is not None:
            return self.full_max_steps
        return self.max_steps

    def effective_timeout_sec(self, mode: Mode) -> int:
        if mode == "full" and self.full_timeout_sec is not None:
            return self.full_timeout_sec
        return self.timeout_sec


@dataclass(frozen=True)
class SelectionResult:
    entries: tuple[SpecEntry, ...]
    reason: str


@dataclass(frozen=True)
class SpecResult:
    entry: SpecEntry
    max_steps: int
    timeout_sec: int
    elapsed_sec: float
    exit_code: int
    timed_out: bool


def _require_positive_int(value: object, field: str, index: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"specs[{index}].{field} must be a positive integer")
    return value


def _require_non_empty_str(value: object, field: str, index: int) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"specs[{index}].{field} must be a non-empty string")
    return value.strip()


def load_manifest(manifest_path: Path) -> tuple[SpecEntry, ...]:
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("manifest root must be a JSON object")

    specs_raw = raw.get("specs")
    if not isinstance(specs_raw, list):
        raise ValueError("manifest 'specs' must be a JSON array")

    entries: list[SpecEntry] = []
    for idx, item in enumerate(specs_raw):
        if not isinstance(item, dict):
            raise ValueError(f"specs[{idx}] must be a JSON object")

        spec = _require_non_empty_str(item.get("spec"), "spec", idx)
        invariant = _require_non_empty_str(item.get("invariant"), "invariant", idx)
        max_steps = _require_positive_int(item.get("max_steps"), "max_steps", idx)

        main_raw = item.get("main")
        main: Optional[str] = None
        if main_raw is not None:
            main = _require_non_empty_str(main_raw, "main", idx)

        timeout_raw = item.get("timeout_sec", 60)
        timeout_sec = _require_positive_int(timeout_raw, "timeout_sec", idx)

        full_max_steps_raw = item.get("full_max_steps")
        full_max_steps: Optional[int] = None
        if full_max_steps_raw is not None:
            full_max_steps = _require_positive_int(
                full_max_steps_raw, "full_max_steps", idx
            )

        full_timeout_raw = item.get("full_timeout_sec")
        full_timeout_sec: Optional[int] = None
        if full_timeout_raw is not None:
            full_timeout_sec = _require_positive_int(
                full_timeout_raw, "full_timeout_sec", idx
            )

        entries.append(
            SpecEntry(
                spec=spec,
                invariant=invariant,
                max_steps=max_steps,
                main=main,
                timeout_sec=timeout_sec,
                full_max_steps=full_max_steps,
                full_timeout_sec=full_timeout_sec,
            )
        )

    return tuple(entries)


@dataclass(frozen=True)
class ParsedImports:
    targets: tuple[str, ...]
    uncertain: bool


@dataclass(frozen=True)
class DependencyGraph:
    reverse_deps: dict[Path, set[Path]]
    unresolved_reason: Optional[str] = None


def strip_qnt_comments(source_text: str) -> str:
    def _replace(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith('"'):
            return token
        return " "

    return COMMENT_OR_STRING_RE.sub(_replace, source_text)


def parse_qnt_imports(source_text: str) -> ParsedImports:
    stripped = strip_qnt_comments(source_text)
    tokens = TOKEN_RE.findall(stripped)

    targets: list[str] = []
    uncertain = False
    i = 0
    n = len(tokens)

    while i < n:
        tok = tokens[i]
        if tok in ("import", "export"):
            i += 1
            depth = 0
            while i < n:
                cur = tokens[i]
                if cur == "(":
                    depth += 1
                elif cur == ")":
                    if depth > 0:
                        depth -= 1
                    else:
                        uncertain = True
                        break
                elif depth == 0 and cur in ("{", "}"):
                    break
                elif depth == 0 and cur in STATEMENT_KEYWORDS:
                    break
                elif depth == 0 and cur == "from":
                    if i + 1 < n and tokens[i + 1].startswith('"'):
                        raw_str = tokens[i + 1]
                        targets.append(raw_str[1:-1])
                        i += 2
                    else:
                        uncertain = True
                        i += 1
                    break
                i += 1
            continue
        i += 1

    standalone_from_count = sum(
        1
        for idx, tok in enumerate(tokens)
        if tok == "from" and idx + 1 < n and tokens[idx + 1].startswith('"')
    )
    if standalone_from_count != len(targets):
        uncertain = True

    return ParsedImports(targets=tuple(targets), uncertain=uncertain)


def resolve_import_path(importer: Path, import_target: str) -> Path:
    if import_target.endswith(".qnt"):
        return (importer.parent / import_target).resolve()
    with_ext = importer.parent / f"{import_target}.qnt"
    if with_ext.is_file():
        return with_ext.resolve()
    base = importer.parent / import_target
    if base.is_file():
        return base.resolve()
    return with_ext.resolve()


def build_reverse_dependency_graph(
    entry_paths: Iterable[Path],
) -> DependencyGraph:
    reverse_deps: dict[Path, set[Path]] = {}
    visited: set[Path] = set()
    queue: deque[Path] = deque()

    for path in entry_paths:
        resolved = path.resolve()
        if resolved not in visited:
            visited.add(resolved)
            queue.append(resolved)

    while queue:
        current = queue.popleft()
        if not current.is_file():
            continue
        text = current.read_text(encoding="utf-8")
        parsed = parse_qnt_imports(text)
        if parsed.uncertain:
            return DependencyGraph(
                reverse_deps=reverse_deps,
                unresolved_reason=f"could not reliably parse imports in {current.name}",
            )
        for target in parsed.targets:
            dep = resolve_import_path(current, target)
            if not dep.is_file():
                return DependencyGraph(
                    reverse_deps=reverse_deps,
                    unresolved_reason=f"could not resolve import '{target}' in {current.name}",
                )
            reverse_deps.setdefault(dep, set()).add(current)
            if dep not in visited:
                visited.add(dep)
                queue.append(dep)

    return DependencyGraph(reverse_deps=reverse_deps)


def compute_affected_files(
    changed_files: Iterable[Path],
    reverse_deps: dict[Path, set[Path]],
) -> set[Path]:
    affected: set[Path] = set()
    queue: deque[Path] = deque()

    for changed in changed_files:
        resolved = changed.resolve()
        if resolved not in affected:
            affected.add(resolved)
            queue.append(resolved)

    while queue:
        current = queue.popleft()
        for dependent in reverse_deps.get(current, ()):
            if dependent not in affected:
                affected.add(dependent)
                queue.append(dependent)

    return affected


def _get_git_root(working_dir: Path) -> Optional[Path]:
    top = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=working_dir,
        capture_output=True,
        text=True,
        check=False,
    )
    top_str = top.stdout.rstrip("\r\n")
    if top.returncode != 0 or not top_str:
        return None
    return Path(top_str).resolve()


def is_quint_verify_workflow(path: Path, repo_root: Path) -> bool:
    resolved_root = repo_root.resolve()
    resolved_path = (
        path.resolve() if path.is_absolute() else (resolved_root / path).resolve()
    )
    try:
        rel = resolved_path.relative_to(resolved_root)
    except ValueError:
        return False
    return (
        rel.parent == Path(".github/workflows")
        and "quint-verify" in rel.name
        and rel.suffix.lower() in (".yml", ".yaml")
    )


def get_changed_files_from_git(
    working_dir: Path,
    base_ref: str,
    git_root: Optional[Path] = None,
) -> Optional[set[Path]]:
    if git_root is None:
        git_root = _get_git_root(working_dir)
    if git_root is None:
        return None

    diff = subprocess.run(
        ["git", "diff", "--no-renames", "--name-only", "-z", f"{base_ref}...HEAD"],
        cwd=working_dir,
        capture_output=True,
        text=True,
        check=False,
    )
    if diff.returncode != 0:
        return None

    changed: set[Path] = set()
    for rel in diff.stdout.split("\0"):
        if rel:
            changed.add((git_root / rel).resolve())
    return changed


def select_entries(
    entries: Sequence[SpecEntry],
    mode: Mode,
    working_dir: Path,
    manifest_path: Path,
    base_ref: Optional[str],
    changed_files: Optional[set[Path]] = None,
) -> SelectionResult:
    all_entries = tuple(entries)
    if mode == "full":
        return SelectionResult(entries=all_entries, reason="full mode")

    git_root = _get_git_root(working_dir)
    if changed_files is None:
        if not base_ref:
            return SelectionResult(
                entries=all_entries,
                reason="base-ref is empty; falling back to all specs",
            )
        changed_files = get_changed_files_from_git(
            working_dir, base_ref, git_root=git_root
        )
        if changed_files is None:
            return SelectionResult(
                entries=all_entries,
                reason=f"could not resolve git diff for base-ref '{base_ref}'; falling back to all specs",
            )

    resolved_manifest = manifest_path.resolve()
    if resolved_manifest in changed_files:
        return SelectionResult(
            entries=all_entries,
            reason="manifest changed; falling back to all specs",
        )

    repo_root = git_root or working_dir.resolve()
    if any(is_quint_verify_workflow(path, repo_root) for path in changed_files):
        return SelectionResult(
            entries=all_entries,
            reason="quint-verify workflow changed; falling back to all specs",
        )

    entry_paths = [(working_dir / entry.spec).resolve() for entry in all_entries]
    graph = build_reverse_dependency_graph(entry_paths)
    if graph.unresolved_reason is not None:
        return SelectionResult(
            entries=all_entries,
            reason=f"{graph.unresolved_reason}; falling back to all specs",
        )
    affected = compute_affected_files(changed_files, graph.reverse_deps)

    selected = tuple(
        entry
        for entry, spec_path in zip(all_entries, entry_paths)
        if spec_path in affected
    )
    if not selected:
        return SelectionResult(
            entries=(),
            reason="no affected specs in PR diff; skipping",
        )
    return SelectionResult(
        entries=selected,
        reason=f"PR diff matched {len(selected)}/{len(all_entries)} specs",
    )


def allocate_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def terminate_process_group(
    proc: subprocess.Popen[bytes] | subprocess.Popen[str],
    port: int,
    grace_sec: float = 5.0,
) -> None:
    pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass

    try:
        proc.wait(timeout=grace_sec)
    except subprocess.TimeoutExpired:
        pass

    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass

    if proc.poll() is None:
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass

    try:
        subprocess.run(
            ["pkill", "-f", f"apalache.*--port={port}"],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        pass


def run_single_spec(
    entry: SpecEntry,
    working_dir: Path,
    mode: Mode,
    quint_bin: str = "quint",
    apalache_version: Optional[str] = None,
    grace_sec: float = 5.0,
) -> SpecResult:
    spec_path = (working_dir / entry.spec).resolve()
    max_steps = entry.effective_max_steps(mode)
    timeout_sec = entry.effective_timeout_sec(mode)

    if not spec_path.is_file():
        print(f"ERROR: spec file not found: {spec_path}", file=sys.stderr, flush=True)
        return SpecResult(
            entry=entry,
            max_steps=max_steps,
            timeout_sec=timeout_sec,
            elapsed_sec=0.0,
            exit_code=1,
            timed_out=False,
        )

    port = allocate_free_port()
    cmd = [
        quint_bin,
        "verify",
        f"--max-steps={max_steps}",
        f"--invariant={entry.invariant}",
        f"--server-endpoint=127.0.0.1:{port}",
    ]
    if entry.main:
        cmd.append(f"--main={entry.main}")
    if apalache_version:
        cmd.append(f"--apalache-version={apalache_version}")
    cmd.append(str(spec_path))

    print(
        f"==> Verifying {entry.spec} "
        f"(invariant={entry.invariant}, max_steps={max_steps}, "
        f"timeout={timeout_sec}s, port={port})",
        flush=True,
    )

    start = time.monotonic()
    timed_out = False
    exit_code = 1

    with tempfile.TemporaryDirectory(prefix="quint-verify-") as tmpdir:
        proc = subprocess.Popen(
            cmd, cwd=tmpdir, env=quint_child_env(), start_new_session=True
        )
        try:
            exit_code = proc.wait(timeout=timeout_sec)
        except subprocess.TimeoutExpired:
            timed_out = True
            exit_code = 124
            print(
                f"ERROR: {entry.spec} timed out after {timeout_sec}s; "
                f"terminating process group {proc.pid}",
                file=sys.stderr,
                flush=True,
            )
            terminate_process_group(proc, port, grace_sec=grace_sec)
        except BaseException:
            terminate_process_group(proc, port, grace_sec=grace_sec)
            raise
        finally:
            if proc.poll() is None:
                terminate_process_group(proc, port, grace_sec=grace_sec)

    elapsed = time.monotonic() - start
    return SpecResult(
        entry=entry,
        max_steps=max_steps,
        timeout_sec=timeout_sec,
        elapsed_sec=elapsed,
        exit_code=exit_code,
        timed_out=timed_out,
    )


def quint_home() -> Path:
    override = os.environ.get("QUINT_HOME")
    if override:
        return Path(override).expanduser().resolve()
    return Path.home() / ".quint"


def quint_child_env() -> dict[str, str]:
    # Quint resolves a relative QUINT_HOME against its own cwd, which is a
    # temporary directory removed after each run.
    env = dict(os.environ)
    if env.get("QUINT_HOME"):
        env["QUINT_HOME"] = str(quint_home())
    return env


def apalache_dist_dir(apalache_version: str) -> Path:
    return quint_home() / f"apalache-dist-{apalache_version}"


def is_apalache_present(apalache_version: str) -> bool:
    apalache_root = apalache_dist_dir(apalache_version) / "apalache"
    return (apalache_root / "bin" / "apalache-mc").is_file() and (
        apalache_root / "lib" / "apalache.jar"
    ).is_file()


@dataclass(frozen=True)
class PrefetchResult:
    status: PrefetchStatus

    @property
    def should_save(self) -> bool:
        return self.status == "downloaded"


def prefetch_apalache(
    apalache_version: Optional[str],
    has_selected_specs: bool,
    quint_bin: str = "quint",
    timeout_sec: int = 300,
    grace_sec: float = 5.0,
) -> PrefetchResult:
    if not has_selected_specs:
        return PrefetchResult(status="skipped-no-specs")
    if not apalache_version:
        return PrefetchResult(status="skipped-no-version")
    if is_apalache_present(apalache_version):
        return PrefetchResult(status="already-present")

    # Quint treats the distribution as installed once bin/apalache-mc exists,
    # so a partially extracted directory must go before Quint looks at it.
    dist_dir = apalache_dist_dir(apalache_version)
    shutil.rmtree(dist_dir, ignore_errors=True)

    with tempfile.TemporaryDirectory(prefix="quint-verify-prefetch-") as tmpdir:
        spec_dir = Path(tmpdir)
        spec_file = f"{PREFETCH_SPEC_MODULE}.qnt"
        (spec_dir / spec_file).write_text(PREFETCH_SPEC_SOURCE, encoding="utf-8")
        result = run_single_spec(
            entry=SpecEntry(
                spec=spec_file,
                invariant="inv",
                max_steps=1,
                main=PREFETCH_SPEC_MODULE,
                timeout_sec=timeout_sec,
            ),
            working_dir=spec_dir,
            mode="pr",
            quint_bin=quint_bin,
            apalache_version=apalache_version,
            grace_sec=grace_sec,
        )

    if result.exit_code == 0 and is_apalache_present(apalache_version):
        return PrefetchResult(status="downloaded")

    shutil.rmtree(dist_dir, ignore_errors=True)
    return PrefetchResult(status="failed")


def write_github_output(values: dict[str, str]) -> None:
    output_path = os.environ.get("GITHUB_OUTPUT")
    if not output_path:
        return
    with open(output_path, "a", encoding="utf-8") as fh:
        for key, value in values.items():
            fh.write(f"{key}={value}\n")


def format_summary_table(results: Sequence[SpecResult]) -> str:
    headers = ("Spec", "Invariant", "Max Steps", "Duration (s)", "Exit Code", "Status")
    rows = [
        (
            r.entry.spec,
            r.entry.invariant,
            str(r.max_steps),
            f"{r.elapsed_sec:.2f}",
            str(r.exit_code),
            "TIMEOUT" if r.timed_out else ("PASS" if r.exit_code == 0 else "FAIL"),
        )
        for r in results
    ]

    widths = [
        max(len(headers[i]), *(len(row[i]) for row in rows)) if rows else len(headers[i])
        for i in range(len(headers))
    ]

    def fmt_row(cols: Sequence[str]) -> str:
        return "| " + " | ".join(col.ljust(widths[i]) for i, col in enumerate(cols)) + " |"

    sep = "|-" + "-|-".join("-" * w for w in widths) + "-|"
    lines = [fmt_row(headers), sep]
    lines.extend(fmt_row(row) for row in rows)
    return "\n".join(lines)


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run Quint Apalache verification.")
    parser.add_argument(
        "--manifest",
        default="quint-verify.json",
        help="Path to the quint-verify JSON manifest (relative to working-directory or absolute).",
    )
    parser.add_argument(
        "--mode",
        choices=("pr", "full"),
        default="pr",
        help="Execution mode: 'pr' (changed specs + reverse-import closure) or 'full' (all specs).",
    )
    parser.add_argument(
        "--base-ref",
        default="",
        help="Git base ref/SHA for PR diff comparison.",
    )
    parser.add_argument(
        "--working-directory",
        default=".",
        help="Working directory containing specs and manifest.",
    )
    parser.add_argument(
        "--apalache-version",
        default="",
        help="Optional Apalache version passed to `quint verify --apalache-version`.",
    )
    parser.add_argument(
        "--quint-bin",
        default="quint",
        help="Path or name of the quint executable.",
    )
    parser.add_argument(
        "--prefetch-apalache",
        action="store_true",
        help="Only download the Apalache distribution into the Quint home when selected specs need it.",
    )
    parser.add_argument(
        "--check-apalache-present",
        action="store_true",
        help="Only report whether the Apalache distribution of --apalache-version is in the Quint home.",
    )
    parser.add_argument(
        "--prefetch-timeout-sec",
        type=int,
        default=300,
        help="Timeout for the Apalache download run by --prefetch-apalache.",
    )
    return parser.parse_args(argv)


def run_prefetch(args: argparse.Namespace, has_selected_specs: bool) -> int:
    result = prefetch_apalache(
        apalache_version=args.apalache_version or None,
        has_selected_specs=has_selected_specs,
        quint_bin=args.quint_bin,
        timeout_sec=args.prefetch_timeout_sec,
    )
    print(
        f"quint-verify prefetch: apalache-version={args.apalache_version or '(unset)'} "
        f"status={result.status} should-save={str(result.should_save).lower()}",
        flush=True,
    )
    if result.status == "failed":
        print(
            "::warning::Apalache pre-fetch failed; the verify step will download it again.",
            flush=True,
        )
    write_github_output(
        {
            "status": result.status,
            "should-save": str(result.should_save).lower(),
        }
    )
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    if args.check_apalache_present:
        present = bool(args.apalache_version) and is_apalache_present(args.apalache_version)
        print(
            f"quint-verify: apalache-version={args.apalache_version or '(unset)'} "
            f"present={str(present).lower()} in {quint_home()}",
            flush=True,
        )
        write_github_output({"present": str(present).lower()})
        return 0

    working_dir = Path(args.working_directory).resolve()
    manifest_arg = Path(args.manifest)
    manifest_path = (
        manifest_arg if manifest_arg.is_absolute() else (working_dir / manifest_arg)
    ).resolve()

    if not manifest_path.is_file():
        print(f"ERROR: manifest not found: {manifest_path}", file=sys.stderr)
        return 1

    try:
        entries = load_manifest(manifest_path)
    except (ValueError, json.JSONDecodeError) as exc:
        print(f"ERROR: invalid manifest {manifest_path}: {exc}", file=sys.stderr)
        return 1

    selection = select_entries(
        entries=entries,
        mode=args.mode,
        working_dir=working_dir,
        manifest_path=manifest_path,
        base_ref=args.base_ref or None,
    )

    print(
        f"quint-verify: mode={args.mode} manifest={manifest_path} "
        f"selected={len(selection.entries)}/{len(entries)} ({selection.reason})",
        flush=True,
    )

    if args.prefetch_apalache:
        return run_prefetch(args, has_selected_specs=bool(selection.entries))

    if not selection.entries:
        return 0

    results: list[SpecResult] = []
    for entry in selection.entries:
        result = run_single_spec(
            entry=entry,
            working_dir=working_dir,
            mode=args.mode,
            quint_bin=args.quint_bin,
            apalache_version=args.apalache_version or None,
        )
        results.append(result)

    print("\nQuint Verify Summary:")
    print(format_summary_table(results), flush=True)

    if any(r.exit_code != 0 or r.timed_out for r in results):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
