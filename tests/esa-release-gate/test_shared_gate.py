"""Regression tests for shared gate.py (decision, collector, and GithubReader)."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import fixture_adapter
from support import OTHER, SHARED, facts, ref

gate = fixture_adapter.gate


def _git_env():
    env = dict(os.environ)
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    return env


def _git(repo, *args, text=True):
    result = subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
            *args,
        ],
        env=_git_env(),
        check=True,
        capture_output=True,
        text=text,
    )
    return result.stdout


def _init_repo(directory):
    _git(directory, "init", "-b", "main")


def _commit_files(repo, files, message, executable=()):
    executable_set = set(executable)
    for rel_path, content in files.items():
        path = Path(repo) / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        path.chmod(0o755 if rel_path in executable_set else 0o644)
        _git(repo, "add", rel_path)
        if rel_path in executable_set:
            _git(repo, "update-index", "--chmod=+x", rel_path)
        else:
            _git(repo, "update-index", "--chmod=-x", rel_path)
    _git(repo, "commit", "-m", message)
    return _git(repo, "rev-parse", "HEAD").strip()


class _OfflineGithubReader(gate.GithubReader):
    """Real git reads from GithubReader with offline stubs for gh/network calls."""

    def __init__(self, repository, candidate_dir, ci_dir, sha, pull_head, pulls, tags=None):
        super().__init__(repository, candidate_dir, ci_dir, "push", sha)
        self._stub_pull_head = pull_head
        self._stub_pulls = list(pulls)
        self._stub_tags = dict(tags or {})

    def read_remote_tags(self):
        return dict(self._stub_tags)

    def read_on_main(self):
        return True

    def read_pull_page(self, page):
        return list(self._stub_pulls) if page == 1 else []

    def read_pull_head(self, pull):
        return self._stub_pull_head


@unittest.skipUnless(SHARED, "shared entry regression tests require ESA_TEST_TARGET=shared")
class SharedGateRegression(unittest.TestCase):
    def test_js_json_comparison_distinguishes_bool_from_int(self):
        """Finding #3 (ID=4749783698): True == 1 / False == 0 must not pass as version-only."""
        cases = (
            (
                "top_level_false_to_zero",
                {"version": "5.1.0", "name": "fixture", "private": False},
                {"version": "5.3.0", "name": "fixture", "private": 0},
            ),
            (
                "nested_dict_true_to_one",
                {"version": "5.1.0", "name": "fixture", "config": {"enabled": True}},
                {"version": "5.3.0", "name": "fixture", "config": {"enabled": 1}},
            ),
            (
                "nested_list_bool_to_int",
                {"version": "5.1.0", "name": "fixture", "flags": [False, True]},
                {"version": "5.3.0", "name": "fixture", "flags": [0, 1]},
            ),
        )
        with patch("socket.socket", side_effect=AssertionError("network access during test")):
            for mode in ("tag", "publish"):
                for label, parent_obj, current_obj in cases:
                    with self.subTest(mode=mode, case=label):
                        case = facts("js", mode, before="5.1.0", after="5.3.0")
                        case["parent"] = json.dumps(parent_obj)
                        case["current"] = json.dumps(current_obj)
                        self.assertEqual(fixture_adapter.decide(case), {"decision": "reject"})

                with self.subTest(mode=mode, case="reformat_same_types_allowed"):
                    case = facts("js", mode, before="5.1.0", after="5.3.0")
                    case["parent"] = json.dumps(
                        {"version": "5.1.0", "name": "fixture", "private": False, "config": {"enabled": True}}
                    )
                    case["current"] = json.dumps(
                        {"config": {"enabled": True}, "private": False, "name": "fixture", "version": "5.3.0"},
                        indent=2,
                    )
                    expected_decision = "publish" if mode == "publish" else "new-tag"
                    self.assertEqual(fixture_adapter.decide(case)["decision"], expected_decision)

    def test_go_skip_push_does_not_read_proxy(self):
        """Finding #6 (ID=4749783707): Go push already guaranteed to skip must not query Go proxy."""
        skip_cases = (
            ("unchanged_version_no_remote_tag", "5.3.0", "5.3.0", ""),
            ("unchanged_version_tag_on_other_commit", "5.3.0", "5.3.0", ref("v5.3.0", OTHER)),
            ("prerelease_version", "5.1.0", "5.3.0-rc.1", ""),
        )
        with patch("socket.socket", side_effect=AssertionError("network access during test")):
            for label, before, after, remote_tags in skip_cases:
                with self.subTest(case=label):
                    case = facts("go", "tag", before=before, after=after)
                    case["remote_tags"] = remote_tags
                    decision, trace = fixture_adapter.collect_and_decide(case, {"proxy_list": "error"})
                    self.assertEqual(
                        decision,
                        {
                            "decision": "skip",
                            "repository": case["repository"],
                            "sha": case["sha"],
                            "tag": "",
                        },
                    )
                    self.assertEqual(trace.count("proxy-list"), 0, f"unexpected proxy read in trace: {trace}")


@unittest.skipUnless(SHARED, "shared entry regression tests require ESA_TEST_TARGET=shared")
class GithubReaderRegression(unittest.TestCase):
    def test_parent_reads_use_parent_commit_not_candidate(self):
        """Finding #1 (ID=4749783727): _parent_sha must return parent SHA P, not candidate SHA C."""
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            _init_repo(repo)
            parent_sha = _commit_files(repo, {"version": b"5.1.0\n"}, "parent")
            candidate_sha = _commit_files(repo, {"version": b"5.3.0\n"}, "candidate")

            reader = gate.GithubReader(
                "j5ik2o/event-store-adapter-java",
                repo,
                repo,
                "push",
                candidate_sha,
            )
            with patch("socket.socket", side_effect=AssertionError("network access during test")):
                with self.subTest(check="read_parent_version"):
                    self.assertEqual(reader.read_parent_version(), "5.1.0\n")
                with self.subTest(check="read_current_version"):
                    self.assertEqual(reader.read_current_version(), "5.3.0\n")
                with self.subTest(check="read_changed_files"):
                    self.assertEqual(reader.read_changed_files(), ("version",))
                with self.subTest(check="read_parent_count"):
                    self.assertEqual(reader.read_parent_count(), 1)
                with self.subTest(check="read_merge_base"):
                    pull = {"number": 7, "head": {"sha": candidate_sha}}
                    with patch.object(reader, "read_pull_head", return_value=candidate_sha):
                        self.assertEqual(reader.read_merge_base(pull), parent_sha)

    def test_git_blob_reads_preserve_crlf_for_cr_detection(self):
        """Finding #4 (ID=4749783715): git show blob reads must not normalize CRLF to LF."""
        go_mod_lf = b"module github.com/j5ik2o/event-store-adapter-go/v5\n"
        go_mod_crlf = b"module github.com/j5ik2o/event-store-adapter-go/v5\r\n"

        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            _init_repo(repo)
            parent_sha = _commit_files(
                repo,
                {"version": b"5.1.0\n", "go.mod": go_mod_lf},
                "parent",
            )
            candidate_sha = _commit_files(
                repo,
                {"version": b"5.3.0\r\n", "go.mod": go_mod_crlf},
                "candidate-crlf",
            )
            _git(repo, "checkout", "-b", "release/v5.3.0", parent_sha)
            pr_head_sha = _commit_files(
                repo,
                {"version": b"5.3.0\r\n", "go.mod": go_mod_lf},
                "pr-head-crlf",
            )
            _git(repo, "checkout", "main")

            # Sanity-check that git itself stored CRLF in the blobs.
            self.assertEqual(_git(repo, "cat-file", "-p", f"{candidate_sha}:version", text=False), b"5.3.0\r\n")
            self.assertEqual(_git(repo, "cat-file", "-p", f"{candidate_sha}:go.mod", text=False), go_mod_crlf)

            reader = gate.GithubReader(
                "j5ik2o/event-store-adapter-go",
                repo,
                repo,
                "push",
                candidate_sha,
            )
            with patch("socket.socket", side_effect=AssertionError("network access during test")):
                with self.subTest(check="current_version_crlf"):
                    current = reader.read_current_version()
                    self.assertEqual(current, "5.3.0\r\n")
                    with self.assertRaises(gate.GateError):
                        gate.version_of("go", current)
                    with self.assertRaises(gate.GateError):
                        gate.version_of("java", current)

                with self.subTest(check="go_mod_crlf"):
                    raw_go_mod = reader.read_go_mod()
                    self.assertEqual(raw_go_mod, go_mod_crlf)
                    with self.assertRaises(gate.GateError):
                        gate.module_path(raw_go_mod)

                with self.subTest(check="whole_pr_diff_crlf"):
                    pull = {"number": 7, "head": {"sha": pr_head_sha}}
                    with patch.object(reader, "read_pull_head", return_value=pr_head_sha):
                        base = reader.read_merge_base(pull)
                    self.assertEqual(base, parent_sha)
                    self.assertEqual(pull["whole_diff"]["after"], "5.3.0\r\n")
                    self.assertFalse(gate.whole_pull_is_the_version("go", pull, "5.3.0"))

    def test_read_pom_statuses_queries_required_version_not_candidate(self):
        """Finding #5 (ID=4749783749): read_pom_statuses must query REQUIRED[language], not candidate."""
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            _init_repo(repo)
            _commit_files(repo, {"version": b"5.1.0\n"}, "parent")
            candidate_sha = _commit_files(repo, {"version": b"5.3.0\n"}, "candidate")

            with patch("socket.socket", side_effect=AssertionError("network access during test")):
                for language in ("kotlin", "scala"):
                    with self.subTest(language=language):
                        required_version, count = gate.REQUIRED[language]
                        reader = gate.GithubReader(
                            f"j5ik2o/event-store-adapter-{language}",
                            repo,
                            repo,
                            "push",
                            candidate_sha,
                        )
                        requested_urls = []

                        def fake_http_status(url):
                            requested_urls.append(url)
                            return 200 if f"/{required_version}/" in url else 404

                        with patch.object(gate, "_http_status", side_effect=fake_http_status):
                            statuses = reader.read_pom_statuses(language)

                        expected_urls = [
                            (
                                f"https://repo1.maven.org/maven2/{gate.GROUP_PATH}/{artifact}/"
                                f"{required_version}/{artifact}-{required_version}.pom"
                            )
                            for artifact in gate.POM_ARTIFACTS[language]
                        ]
                        self.assertEqual(requested_urls, expected_urls)
                        self.assertEqual(statuses, (200,) * count)

    def test_version_file_git_mode_change_is_rejected(self):
        """Finding #7 (ID=4749783739): Git mode change (100644 -> 100755) on version file must be rejected."""
        repository = "j5ik2o/event-store-adapter-java"
        with tempfile.TemporaryDirectory() as directory:
            base_dir = Path(directory)
            repo = base_dir / "candidate"
            ci_repo = base_dir / "ci"
            repo.mkdir()
            ci_repo.mkdir()

            _init_repo(ci_repo)
            ci_sha = _commit_files(ci_repo, {"README.md": b"ci\n"}, "ci-pin")

            _init_repo(repo)
            parent_sha = _commit_files(repo, {"version": b"5.1.0\n"}, "parent")

            # Candidate commit keeping mode 100644.
            _git(repo, "checkout", "-b", "cand-same", parent_sha)
            cand_same_sha = _commit_files(repo, {"version": b"5.3.0\n"}, "candidate-same-mode")

            # Candidate commit changing mode 100644 -> 100755.
            _git(repo, "checkout", "-b", "cand-chmod", parent_sha)
            cand_chmod_sha = _commit_files(
                repo, {"version": b"5.3.0\n"}, "candidate-chmod", executable=("version",)
            )

            # PR head keeping mode 100644.
            _git(repo, "checkout", "-b", "pr-same", parent_sha)
            pr_same_sha = _commit_files(repo, {"version": b"5.3.0\n"}, "pr-same-mode")

            # PR head changing mode 100644 -> 100755.
            _git(repo, "checkout", "-b", "pr-chmod", parent_sha)
            pr_chmod_sha = _commit_files(
                repo, {"version": b"5.3.0\n"}, "pr-chmod", executable=("version",)
            )

            self.assertTrue(_git(repo, "ls-tree", parent_sha, "version").startswith("100644 "))
            self.assertTrue(_git(repo, "ls-tree", cand_chmod_sha, "version").startswith("100755 "))
            self.assertTrue(_git(repo, "ls-tree", pr_chmod_sha, "version").startswith("100755 "))

            def make_pull(merge_sha, head_sha):
                return {
                    "number": 7,
                    "merged_at": "2026-01-01T00:00:00Z",
                    "merge_commit_sha": merge_sha,
                    "base": {"ref": "main"},
                    "head": {
                        "repo": {"full_name": repository},
                        "ref": "release/v5.3.0",
                        "sha": head_sha,
                    },
                }

            def make_request(sha):
                return gate.Request(
                    repository=repository,
                    mode="tag",
                    sha=sha,
                    requested_tag=None,
                    ci_ref=ci_sha,
                    workflow_ref=ci_sha,
                    event="push",
                    event_sha=sha,
                )

            with patch("socket.socket", side_effect=AssertionError("network access during test")):
                with self.subTest(check="pr_whole_diff_mode_change_rejected"):
                    pull = make_pull(cand_same_sha, pr_chmod_sha)
                    reader = _OfflineGithubReader(
                        repository, repo, ci_repo, cand_same_sha, pr_chmod_sha, [pull]
                    )
                    try:
                        reader.read_merge_base(pull)
                    except (gate.GateError, gate.ReadError):
                        rejected = True
                    else:
                        rejected = not gate.whole_pull_is_the_version("java", pull, "5.3.0")
                    self.assertTrue(
                        rejected,
                        "PR whole diff with version file mode change 100644 -> 100755 must be rejected",
                    )

                with self.subTest(check="commit_diff_mode_change_rejected"):
                    pull = make_pull(cand_chmod_sha, pr_same_sha)
                    reader = _OfflineGithubReader(
                        repository, repo, ci_repo, cand_chmod_sha, pr_same_sha, [pull]
                    )
                    decision, _ = gate.collect(make_request(cand_chmod_sha), reader)
                    self.assertEqual(decision, {"decision": "reject"})

                with self.subTest(check="same_mode_version_update_allowed"):
                    pull = make_pull(cand_same_sha, pr_same_sha)
                    reader = _OfflineGithubReader(
                        repository, repo, ci_repo, cand_same_sha, pr_same_sha, [pull]
                    )
                    decision, _ = gate.collect(make_request(cand_same_sha), reader)
                    self.assertEqual(
                        decision,
                        {
                            "decision": "new-tag",
                            "repository": repository,
                            "sha": cand_same_sha,
                            "tag": "v5.3.0",
                        },
                    )


if __name__ == "__main__":
    unittest.main()
