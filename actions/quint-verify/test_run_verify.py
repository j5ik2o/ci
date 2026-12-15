#!/usr/bin/env python3
"""Unit tests for actions/quint-verify/run_verify.py."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ACTION_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(ACTION_DIR))
import run_verify  # noqa: E402

APALACHE_VERSION = "0.62.4"


def _init_git_repo(repo_dir: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=repo_dir, check=True)
    subprocess.run(
        ["git", "config", "user.email", "test@example.com"],
        cwd=repo_dir,
        check=True,
    )
    subprocess.run(
        ["git", "config", "user.name", "Test User"],
        cwd=repo_dir,
        check=True,
    )


def _git_commit_all(repo_dir: Path, message: str) -> str:
    subprocess.run(["git", "add", "-A"], cwd=repo_dir, check=True)
    subprocess.run(["git", "commit", "-q", "-m", message], cwd=repo_dir, check=True)
    rev = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=repo_dir,
        capture_output=True,
        text=True,
        check=True,
    )
    return rev.stdout.strip()


def _is_pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class TestQuintVerifySelection(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmpdir.name).resolve()
        _init_git_repo(self.repo)

        (self.repo / "c.qnt").write_text(
            "module c { pure val X = 1 }\n", encoding="utf-8"
        )
        (self.repo / "b.qnt").write_text(
            'module b {\n  export c.* from "./c"\n}\n', encoding="utf-8"
        )
        (self.repo / "a.qnt").write_text(
            'module a {\n  // import ignored.* from "./other"\n  import b.* from "./b"\n}\n',
            encoding="utf-8",
        )
        (self.repo / "other.qnt").write_text(
            "module other { pure val Y = 2 }\n", encoding="utf-8"
        )
        (self.repo / "README.md").write_text("# repo\n", encoding="utf-8")

        self.manifest = self.repo / "quint-verify.json"
        self.manifest.write_text(
            json.dumps(
                {
                    "specs": [
                        {
                            "spec": "a.qnt",
                            "invariant": "invA",
                            "max_steps": 5,
                            "timeout_sec": 30,
                            "full_max_steps": 10,
                            "full_timeout_sec": 90,
                        },
                        {
                            "spec": "other.qnt",
                            "invariant": "invOther",
                            "max_steps": 4,
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        self.base_sha = _git_commit_all(self.repo, "initial")
        self.entries = run_verify.load_manifest(self.manifest)

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_direct_qnt_change_selects_only_that_spec(self) -> None:
        (self.repo / "other.qnt").write_text(
            "module other { pure val Y = 3 }\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "edit other.qnt")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual([e.spec for e in result.entries], ["other.qnt"])

    def test_transitive_import_closure_selects_dependent_spec(self) -> None:
        (self.repo / "c.qnt").write_text(
            "module c { pure val X = 2 }\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "edit c.qnt")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt"])

    def test_manifest_change_falls_back_to_all_entries(self) -> None:
        data = json.loads(self.manifest.read_text(encoding="utf-8"))
        data["specs"][1]["max_steps"] = 6
        self.manifest.write_text(json.dumps(data), encoding="utf-8")
        _git_commit_all(self.repo, "edit manifest")

        entries = run_verify.load_manifest(self.manifest)
        result = run_verify.select_entries(
            entries=entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt", "other.qnt"])

    def test_quint_verify_workflow_yml_change_falls_back_to_all_entries(self) -> None:
        workflows_dir = self.repo / ".github" / "workflows"
        workflows_dir.mkdir(parents=True)
        (workflows_dir / "quint-verify.yml").write_text(
            "name: Quint Verify\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "add quint-verify workflow")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt", "other.qnt"])

    def test_quint_verify_workflow_yaml_change_falls_back_from_subdir_working_dir(
        self,
    ) -> None:
        specs_dir = self.repo / "specs"
        specs_dir.mkdir()
        (specs_dir / "sub.qnt").write_text("module sub {}\n", encoding="utf-8")
        sub_manifest = specs_dir / "quint-verify.json"
        sub_manifest.write_text(
            json.dumps(
                {
                    "specs": [
                        {"spec": "sub.qnt", "invariant": "invSub", "max_steps": 3}
                    ]
                }
            ),
            encoding="utf-8",
        )
        base = _git_commit_all(self.repo, "add subdir specs")

        workflows_dir = self.repo / ".github" / "workflows"
        workflows_dir.mkdir(parents=True)
        (workflows_dir / "quint-verify-pr.yaml").write_text(
            "name: Quint Verify PR\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "add quint-verify yaml workflow")

        entries = run_verify.load_manifest(sub_manifest)
        result = run_verify.select_entries(
            entries=entries,
            mode="pr",
            working_dir=specs_dir,
            manifest_path=sub_manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["sub.qnt"])

    def test_unrelated_workflow_change_skips_with_zero_entries(self) -> None:
        workflows_dir = self.repo / ".github" / "workflows"
        workflows_dir.mkdir(parents=True)
        (workflows_dir / "ci.yml").write_text("name: CI\n", encoding="utf-8")
        _git_commit_all(self.repo, "add unrelated workflow")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual(result.entries, ())

    def test_unresolvable_base_ref_falls_back_to_all_entries(self) -> None:
        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref="0000000000000000000000000000000000000000",
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt", "other.qnt"])

    def test_unrelated_file_change_skips_with_zero_entries(self) -> None:
        (self.repo / "README.md").write_text("# updated\n", encoding="utf-8")
        _git_commit_all(self.repo, "edit README")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=self.base_sha,
        )
        self.assertEqual(result.entries, ())

        rc = run_verify.main(
            [
                "--manifest",
                str(self.manifest),
                "--mode",
                "pr",
                "--base-ref",
                self.base_sha,
                "--working-directory",
                str(self.repo),
                "--quint-bin",
                "/nonexistent/quint",
            ]
        )
        self.assertEqual(rc, 0)

    def test_full_mode_uses_full_overrides(self) -> None:
        entry_a, entry_other = self.entries
        self.assertEqual(entry_a.effective_max_steps("pr"), 5)
        self.assertEqual(entry_a.effective_timeout_sec("pr"), 30)
        self.assertEqual(entry_a.effective_max_steps("full"), 10)
        self.assertEqual(entry_a.effective_timeout_sec("full"), 90)
        self.assertEqual(entry_other.effective_max_steps("full"), 4)
        self.assertEqual(entry_other.effective_timeout_sec("full"), 60)

    def test_multiline_nested_import_with_string_comment_tokens(self) -> None:
        (self.repo / "a.qnt").write_text(
            'module a {\n'
            '  import b(\n'
            '    URL = "https://example.com//path/*ok*/)",\n'
            '    NESTED = f(g(1, 2))\n'
            '  ).*\n'
            '    from "./b"\n'
            '}\n',
            encoding="utf-8",
        )
        base = _git_commit_all(self.repo, "multiline import in a.qnt")

        (self.repo / "c.qnt").write_text(
            "module c { pure val X = 99 }\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "edit c.qnt")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt"])

    def test_unresolvable_import_falls_back_to_all_entries(self) -> None:
        (self.repo / "a.qnt").write_text(
            'module a {\n  import missing.* from "./does_not_exist"\n}\n',
            encoding="utf-8",
        )
        base = _git_commit_all(self.repo, "add unresolvable import")

        (self.repo / "README.md").write_text("# touch\n", encoding="utf-8")
        _git_commit_all(self.repo, "edit README")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt", "other.qnt"])

    def test_unparseable_from_clause_falls_back_to_all_entries(self) -> None:
        (self.repo / "a.qnt").write_text(
            'module a {\n  val x = from "./b"\n}\n',
            encoding="utf-8",
        )
        base = _git_commit_all(self.repo, "add ambiguous from clause")

        (self.repo / "README.md").write_text("# touch again\n", encoding="utf-8")
        _git_commit_all(self.repo, "edit README")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt", "other.qnt"])

    def test_extensionless_import_prefers_qnt_over_bare_file(self) -> None:
        (self.repo / "c").write_text("unrelated bare file\n", encoding="utf-8")
        base = _git_commit_all(self.repo, "add bare file c alongside c.qnt")

        resolved = run_verify.resolve_import_path(self.repo / "b.qnt", "./c")
        self.assertEqual(resolved, (self.repo / "c.qnt").resolve())

        (self.repo / "c.qnt").write_text(
            "module c { pure val X = 77 }\n", encoding="utf-8"
        )
        _git_commit_all(self.repo, "edit c.qnt with bare c present")

        result = run_verify.select_entries(
            entries=self.entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["a.qnt"])

    def test_git_diff_includes_old_path_on_rename(self) -> None:
        subprocess.run(["git", "mv", "c.qnt", "c_renamed.qnt"], cwd=self.repo, check=True)
        _git_commit_all(self.repo, "rename c.qnt")

        changed = run_verify.get_changed_files_from_git(self.repo, self.base_sha)
        self.assertIsNotNone(changed)
        assert changed is not None
        self.assertIn((self.repo / "c.qnt").resolve(), changed)
        self.assertIn((self.repo / "c_renamed.qnt").resolve(), changed)

    def test_git_diff_handles_non_ascii_paths(self) -> None:
        jp_dir = self.repo / "仕様"
        jp_dir.mkdir()
        jp_spec = jp_dir / "確認.qnt"
        jp_spec.write_text("module jp { pure val Z = 1 }\n", encoding="utf-8")
        data = json.loads(self.manifest.read_text(encoding="utf-8"))
        data["specs"].append(
            {"spec": "仕様/確認.qnt", "invariant": "invJp", "max_steps": 3}
        )
        self.manifest.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        base = _git_commit_all(self.repo, "add non-ascii spec")

        jp_spec.write_text("module jp { pure val Z = 2 }\n", encoding="utf-8")
        _git_commit_all(self.repo, "edit non-ascii spec")

        entries = run_verify.load_manifest(self.manifest)
        result = run_verify.select_entries(
            entries=entries,
            mode="pr",
            working_dir=self.repo,
            manifest_path=self.manifest,
            base_ref=base,
        )
        self.assertEqual([e.spec for e in result.entries], ["仕様/確認.qnt"])


class TestQuintVerifyExecution(unittest.TestCase):
    def test_server_endpoint_uses_127_0_0_1(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp).resolve()
            (work / "ok.qnt").write_text("module ok {}\n", encoding="utf-8")
            argv_record = work / "argv.json"
            fake_quint = work / "fake-quint"
            fake_quint.write_text(
                f"""#!{sys.executable}
import json, pathlib, sys
pathlib.Path({str(argv_record)!r}).write_text(json.dumps(sys.argv[1:]), encoding="utf-8")
""",
                encoding="utf-8",
            )
            fake_quint.chmod(fake_quint.stat().st_mode | stat.S_IXUSR)

            entry = run_verify.SpecEntry(spec="ok.qnt", invariant="inv", max_steps=3)
            result = run_verify.run_single_spec(
                entry=entry,
                working_dir=work,
                mode="pr",
                quint_bin=str(fake_quint),
            )
            self.assertEqual(result.exit_code, 0)
            recorded_argv = json.loads(argv_record.read_text(encoding="utf-8"))
            endpoint_args = [
                arg for arg in recorded_argv if arg.startswith("--server-endpoint=")
            ]
            self.assertEqual(len(endpoint_args), 1)
            self.assertRegex(endpoint_args[0], r"^--server-endpoint=127\.0\.0\.1:\d+$")
    def test_timeout_kills_process_group_and_cleans_tempdir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp).resolve()
            spec_file = work / "slow.qnt"
            spec_file.write_text("module slow {}\n", encoding="utf-8")

            child_pid_file = work / "grandchild.pid"
            cwd_record_file = work / "cwd.txt"
            fake_quint = work / "fake-quint"
            fake_quint.write_text(
                f"""#!{sys.executable}
import os, pathlib, signal, subprocess, sys, time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path({str(cwd_record_file)!r}).write_text(os.getcwd(), encoding="utf-8")
pathlib.Path("_apalache-out").mkdir(exist_ok=True)
(pathlib.Path("_apalache-out") / "artifact.txt").write_text("temp", encoding="utf-8")

child = subprocess.Popen(
    [sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"]
)
pathlib.Path({str(child_pid_file)!r}).write_text(str(child.pid), encoding="utf-8")
time.sleep(60)
""",
                encoding="utf-8",
            )
            fake_quint.chmod(fake_quint.stat().st_mode | stat.S_IXUSR)

            entry = run_verify.SpecEntry(
                spec="slow.qnt",
                invariant="inv",
                max_steps=3,
                timeout_sec=1,
            )

            result = run_verify.run_single_spec(
                entry=entry,
                working_dir=work,
                mode="pr",
                quint_bin=str(fake_quint),
                grace_sec=0.3,
            )

            self.assertTrue(result.timed_out)
            self.assertEqual(result.exit_code, 124)

            # Verify grandchild in the process group was terminated by killpg(SIGKILL)
            self.assertTrue(child_pid_file.is_file())
            grandchild_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and _is_pid_alive(grandchild_pid):
                time.sleep(0.05)
            self.assertFalse(
                _is_pid_alive(grandchild_pid),
                f"grandchild pid {grandchild_pid} survived timeout cleanup",
            )

            # Verify execution ran inside an isolated temp dir that was removed
            recorded_cwd = Path(cwd_record_file.read_text(encoding="utf-8").strip())
            self.assertNotEqual(recorded_cwd, work)
            self.assertFalse(recorded_cwd.exists())
            self.assertFalse((work / "_apalache-out").exists())


def _write_fake_quint(work: Path, download_sec: float, exit_code: int = 0) -> Path:
    """Fake quint that downloads Apalache into the Quint home on first use, like the real CLI."""
    fake_quint = work / "fake-quint"
    fake_quint.write_text(
        f"""#!{sys.executable}
import os, pathlib, sys, time

version = next(a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--apalache-version="))
home = pathlib.Path(os.environ.get("QUINT_HOME") or pathlib.Path(os.environ["HOME"]) / ".quint")
root = home / f"apalache-dist-{{version}}" / "apalache"
if not (root / "bin" / "apalache-mc").is_file():
    with open({str(work / "downloads.log")!r}, "a", encoding="utf-8") as fh:
        fh.write(version + "\\n")
    time.sleep({download_sec})
    (root / "bin").mkdir(parents=True, exist_ok=True)
    (root / "lib").mkdir(parents=True, exist_ok=True)
    (root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")
    (root / "lib" / "apalache.jar").write_text("jar", encoding="utf-8")
sys.exit({exit_code})
""",
        encoding="utf-8",
    )
    fake_quint.chmod(fake_quint.stat().st_mode | stat.S_IXUSR)
    return fake_quint


def _download_count(work: Path) -> int:
    log = work / "downloads.log"
    if not log.is_file():
        return 0
    return len(log.read_text(encoding="utf-8").splitlines())


class TestApalachePrefetch(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.work = Path(self._tmpdir.name).resolve()
        self.home = self.work / "home"
        self.home.mkdir()
        self.output_file = self.work / "github-output.txt"
        env = {"HOME": str(self.home), "GITHUB_OUTPUT": str(self.output_file)}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("QUINT_HOME", None)

        self.specs = self.work / "specs"
        self.specs.mkdir()
        (self.specs / "spec.qnt").write_text("module spec {}\n", encoding="utf-8")
        self.manifest = self.specs / "quint-verify.json"
        self.manifest.write_text(
            json.dumps(
                {
                    "specs": [
                        {
                            "spec": "spec.qnt",
                            "invariant": "inv",
                            "max_steps": 3,
                            "timeout_sec": 1,
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        self.entry = run_verify.load_manifest(self.manifest)[0]
        self.dist_root = (
            self.home / ".quint" / f"apalache-dist-{APALACHE_VERSION}" / "apalache"
        )

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _github_output(self) -> dict[str, str]:
        lines = self.output_file.read_text(encoding="utf-8").splitlines()
        return dict(line.split("=", 1) for line in lines)

    def _main(self, fake_quint: Path, *extra: str) -> int:
        return run_verify.main(
            [
                "--manifest",
                str(self.manifest),
                "--mode",
                "full",
                "--working-directory",
                str(self.specs),
                "--apalache-version",
                APALACHE_VERSION,
                "--quint-bin",
                str(fake_quint),
                *extra,
            ]
        )

    def test_cache_miss_download_inside_spec_timeout_times_out(self) -> None:
        fake_quint = _write_fake_quint(self.work, download_sec=1.2)

        result = run_verify.run_single_spec(
            entry=self.entry,
            working_dir=self.specs,
            mode="pr",
            quint_bin=str(fake_quint),
            apalache_version=APALACHE_VERSION,
            grace_sec=0.3,
        )

        self.assertTrue(result.timed_out)
        self.assertFalse((self.dist_root / "lib" / "apalache.jar").exists())

    def test_prefetch_moves_download_outside_spec_timeout(self) -> None:
        fake_quint = _write_fake_quint(self.work, download_sec=1.2)

        rc = self._main(fake_quint, "--prefetch-apalache", "--prefetch-timeout-sec", "10")

        self.assertEqual(rc, 0)
        self.assertEqual(
            self._github_output(), {"status": "downloaded", "should-save": "true"}
        )
        self.assertTrue((self.dist_root / "lib" / "apalache.jar").is_file())

        result = run_verify.run_single_spec(
            entry=self.entry,
            working_dir=self.specs,
            mode="pr",
            quint_bin=str(fake_quint),
            apalache_version=APALACHE_VERSION,
        )
        self.assertFalse(result.timed_out)
        self.assertEqual(result.exit_code, 0)
        self.assertLess(result.elapsed_sec, self.entry.timeout_sec / 2)
        self.assertEqual(self._main(fake_quint), 0)
        self.assertEqual(_download_count(self.work), 1)

    def test_prefetch_skips_when_distribution_is_on_disk(self) -> None:
        (self.dist_root / "bin").mkdir(parents=True)
        (self.dist_root / "lib").mkdir()
        (self.dist_root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")
        (self.dist_root / "lib" / "apalache.jar").write_text("jar", encoding="utf-8")
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        rc = self._main(fake_quint, "--prefetch-apalache")

        self.assertEqual(rc, 0)
        self.assertEqual(
            self._github_output(), {"status": "already-present", "should-save": "false"}
        )
        self.assertEqual(_download_count(self.work), 0)

    def _check_presence(self, apalache_version: str) -> int:
        return run_verify.main(
            [
                "--check-apalache-present",
                "--apalache-version",
                apalache_version,
                "--manifest",
                str(self.work / "no-such-manifest.json"),
            ]
        )

    def test_presence_check_reports_a_distribution_baked_into_the_runner(self) -> None:
        (self.dist_root / "bin").mkdir(parents=True)
        (self.dist_root / "lib").mkdir()
        (self.dist_root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")
        (self.dist_root / "lib" / "apalache.jar").write_text("jar", encoding="utf-8")

        self.assertEqual(self._check_presence(APALACHE_VERSION), 0)
        self.assertEqual(self._github_output(), {"present": "true"})

    def test_presence_check_reports_a_partial_distribution_as_absent(self) -> None:
        (self.dist_root / "bin").mkdir(parents=True)
        (self.dist_root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")

        self.assertEqual(self._check_presence(APALACHE_VERSION), 0)
        self.assertEqual(self._github_output(), {"present": "false"})

    def test_presence_check_reports_absent_without_a_distribution(self) -> None:
        self.assertEqual(self._check_presence(APALACHE_VERSION), 0)
        self.assertEqual(self._github_output(), {"present": "false"})

    def test_presence_check_reports_absent_without_apalache_version(self) -> None:
        (self.dist_root / "bin").mkdir(parents=True)
        (self.dist_root / "lib").mkdir()
        (self.dist_root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")
        (self.dist_root / "lib" / "apalache.jar").write_text("jar", encoding="utf-8")

        self.assertEqual(self._check_presence(""), 0)
        self.assertEqual(self._github_output(), {"present": "false"})

    def test_prefetch_heals_partial_distribution(self) -> None:
        (self.dist_root / "bin").mkdir(parents=True)
        (self.dist_root / "bin" / "apalache-mc").write_text("bin", encoding="utf-8")
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        result = run_verify.prefetch_apalache(
            apalache_version=APALACHE_VERSION,
            has_selected_specs=True,
            quint_bin=str(fake_quint),
        )

        self.assertEqual(result, run_verify.PrefetchResult("downloaded"))
        self.assertEqual(_download_count(self.work), 1)
        self.assertTrue((self.dist_root / "lib" / "apalache.jar").is_file())

    def test_prefetch_failure_removes_distribution_and_does_not_save(self) -> None:
        fake_quint = _write_fake_quint(self.work, download_sec=0, exit_code=1)

        rc = self._main(fake_quint, "--prefetch-apalache")

        self.assertEqual(rc, 0)
        self.assertEqual(
            self._github_output(), {"status": "failed", "should-save": "false"}
        )
        self.assertFalse(self.dist_root.parent.exists())

    def test_prefetch_honours_quint_home(self) -> None:
        quint_home = self.work / "quint-home"
        os.environ["QUINT_HOME"] = str(quint_home)
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        result = run_verify.prefetch_apalache(
            apalache_version=APALACHE_VERSION,
            has_selected_specs=True,
            quint_bin=str(fake_quint),
        )

        self.assertTrue(result.should_save)
        self.assertTrue(
            (quint_home / f"apalache-dist-{APALACHE_VERSION}" / "apalache" / "lib" / "apalache.jar").is_file()
        )
        self.assertFalse(self.dist_root.parent.exists())

    def test_relative_quint_home_is_shared_by_prefetch_and_verify(self) -> None:
        previous_cwd = os.getcwd()
        os.chdir(self.work)
        self.addCleanup(os.chdir, previous_cwd)
        os.environ["QUINT_HOME"] = "relative-quint-home"
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        prefetch = run_verify.prefetch_apalache(
            apalache_version=APALACHE_VERSION,
            has_selected_specs=True,
            quint_bin=str(fake_quint),
        )
        verify = run_verify.run_single_spec(
            entry=self.entry,
            working_dir=self.specs,
            mode="pr",
            quint_bin=str(fake_quint),
            apalache_version=APALACHE_VERSION,
        )

        self.assertEqual(prefetch, run_verify.PrefetchResult("downloaded"))
        self.assertEqual(verify.exit_code, 0)
        self.assertEqual(_download_count(self.work), 1)
        self.assertTrue(
            (
                self.work
                / "relative-quint-home"
                / f"apalache-dist-{APALACHE_VERSION}"
                / "apalache"
                / "lib"
                / "apalache.jar"
            ).is_file()
        )

    def test_prefetch_skips_without_apalache_version(self) -> None:
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        result = run_verify.prefetch_apalache(
            apalache_version=None,
            has_selected_specs=True,
            quint_bin=str(fake_quint),
        )

        self.assertEqual(result, run_verify.PrefetchResult("skipped-no-version"))
        self.assertEqual(_download_count(self.work), 0)

    def test_prefetch_skips_when_pr_selects_no_specs(self) -> None:
        _init_git_repo(self.specs)
        (self.specs / "README.md").write_text("# repo\n", encoding="utf-8")
        base = _git_commit_all(self.specs, "initial")
        (self.specs / "README.md").write_text("# updated\n", encoding="utf-8")
        _git_commit_all(self.specs, "edit README")
        fake_quint = _write_fake_quint(self.work, download_sec=0)

        rc = run_verify.main(
            [
                "--prefetch-apalache",
                "--manifest",
                str(self.manifest),
                "--mode",
                "pr",
                "--base-ref",
                base,
                "--working-directory",
                str(self.specs),
                "--apalache-version",
                APALACHE_VERSION,
                "--quint-bin",
                str(fake_quint),
            ]
        )

        self.assertEqual(rc, 0)
        self.assertEqual(
            self._github_output(), {"status": "skipped-no-specs", "should-save": "false"}
        )
        self.assertEqual(_download_count(self.work), 0)
        self.assertFalse((self.home / ".quint").exists())


def _parse_action_steps(text: str) -> list[dict[str, str]]:
    steps: list[dict[str, str]] = []
    in_steps = False
    for line in text.splitlines():
        if line.strip() == "steps:":
            in_steps = True
            continue
        if not in_steps:
            continue
        if line.startswith("    - "):
            steps.append({})
            line = "      " + line[len("    - "):]
        if steps and line.startswith("      ") and not line.startswith("       "):
            key, _, value = line.strip().partition(":")
            steps[-1][key] = value.strip()
    return steps


def _parse_action_input_defaults(text: str) -> dict[str, str]:
    defaults: dict[str, str] = {}
    current: str | None = None
    for line in text.splitlines():
        if line and not line.startswith(" ") and line != "inputs:" and defaults:
            break
        if line.startswith("  ") and not line.startswith("   ") and line.endswith(":"):
            current = line.strip()[:-1]
        elif current and line.strip().startswith("default:"):
            defaults[current] = line.split("default:", 1)[1].strip()
    return defaults


def _evaluate_output_inequality(condition: str, outputs: dict[str, str]) -> bool:
    match = re.fullmatch(
        r"steps\.local-apalache\.outputs\.([a-z-]+) != '([^']*)'", condition
    )
    if match is None:
        raise AssertionError(f"unexpected restore condition: {condition!r}")
    return outputs.get(match.group(1), "") != match.group(2)


class TestActionDefinition(unittest.TestCase):
    def setUp(self) -> None:
        self.text = (ACTION_DIR / "action.yml").read_text(encoding="utf-8")
        self.steps = _parse_action_steps(self.text)

    def _indexes(self, key: str, value: str) -> list[int]:
        return [i for i, s in enumerate(self.steps) if s.get(key) == value]

    def _index(self, key: str, value: str) -> int:
        matches = self._indexes(key, value)
        self.assertEqual(len(matches), 1, f"expected one step with {key}={value}")
        return matches[0]

    def _save_guarded_by(self, prefetch_condition: str) -> int:
        matches = [
            i
            for i in self._indexes("uses", "actions/cache/save@v4")
            if self.steps[i].get("if")
            == f"steps.quint-cache.outputs.cache-hit != 'true' && {prefetch_condition}"
        ]
        self.assertEqual(len(matches), 1, f"expected one save guarded by {prefetch_condition}")
        self.assertEqual(self.steps[matches[0]].get("continue-on-error"), "true")
        return matches[0]

    def test_cache_is_saved_after_prefetch_and_before_verify(self) -> None:
        restore = self._index("uses", "actions/cache/restore@v4")
        prefetch = self._index("id", "prefetch")
        save = self._save_guarded_by("steps.prefetch.outputs.should-save == 'true'")
        verify = self._index("name", "Run Quint verify")

        self.assertLess(restore, prefetch)
        self.assertLess(prefetch, save)
        self.assertLess(save, verify)
        self.assertEqual(self.steps[restore].get("id"), "quint-cache")
        self.assertIn("--prefetch-apalache", self.text)
        self.assertNotIn("actions/cache@", self.text)

    def test_cache_restore_is_skipped_when_apalache_is_on_the_runner(self) -> None:
        presence = self._index("id", "local-apalache")
        restore = self._index("uses", "actions/cache/restore@v4")
        prefetch = self._index("id", "prefetch")

        self.assertLess(presence, restore)
        self.assertIn("--check-apalache-present", self.text)
        self.assertEqual(
            self.steps[restore].get("if"),
            "steps.local-apalache.outputs.present != 'true'",
        )
        self.assertNotIn("if", self.steps[prefetch])

    def test_cache_restore_runs_when_the_presence_check_fails(self) -> None:
        presence = self._index("id", "local-apalache")
        restore = self._index("uses", "actions/cache/restore@v4")

        self.assertEqual(self.steps[presence].get("continue-on-error"), "true")
        # A failed step sets no outputs, and GitHub reads an unset output as ''.
        condition = self.steps[restore].get("if", "")
        self.assertEqual(
            _evaluate_output_inequality(condition, outputs={}), True
        )
        self.assertEqual(
            _evaluate_output_inequality(condition, outputs={"present": "false"}), True
        )
        self.assertEqual(
            _evaluate_output_inequality(condition, outputs={"present": "true"}), False
        )

    def test_cache_without_apalache_version_is_saved_after_verify(self) -> None:
        verify = self._index("name", "Run Quint verify")
        save = self._save_guarded_by(
            "steps.prefetch.outputs.status == 'skipped-no-version'"
        )

        self.assertLess(verify, save)
        self.assertEqual(len(self._indexes("uses", "actions/cache/save@v4")), 2)

    def test_original_inputs_keep_their_defaults(self) -> None:
        defaults = _parse_action_input_defaults(self.text)

        self.assertEqual(
            {k: defaults.get(k) for k in (
                "manifest",
                "mode",
                "base-ref",
                "quint-version",
                "apalache-version",
                "java-version",
                "working-directory",
            )},
            {
                "manifest": "quint-verify.json",
                "mode": "pr",
                "base-ref": "${{ github.event.pull_request.base.sha }}",
                "quint-version": '"0.32.0"',
                "apalache-version": '"0.56.1"',
                "java-version": '"21"',
                "working-directory": '"."',
            },
        )


if __name__ == "__main__":
    unittest.main()
