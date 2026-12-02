#!/usr/bin/env python3
"""Unit tests for actions/quint-verify/run_verify.py."""

from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_verify  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
