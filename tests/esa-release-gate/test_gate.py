import copy
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from hypothesis import given, settings, strategies as st

from support import HERE, OTHER, PINS, ROOT, SHA, SHARED, WHOLE_PR
from support import facts, load_module, module_path, pinned_result, ref, result, snapshot_file, version_text

CASES = json.loads((HERE / "cases.json").read_text())
VERSION = st.tuples(*(st.integers(min_value=0, max_value=20) for _ in range(3)))
LANGUAGE = st.sampled_from(tuple(PINS))


def mutate(language, mode, change):
    if change == "version-unchanged":
        return facts(language, mode, before="5.3.0")
    if change == "prerelease":
        return facts(language, mode, after="5.3.0-rc.1")
    if change == "required-version-itself":
        case = facts(language, mode, after="5.2.0")
        case["required_poms"][0] = None
        return case

    case = facts(language, mode)
    pull = case["pulls"][0]
    if change == "parent-file-absent":
        case["parent"] = None
    elif change == "zero-parents":
        case["parents"] = 0
    elif change == "two-parents":
        case["parents"] = 2
    elif change == "pr-empty":
        case["pulls"] = []
    elif change == "pr-duplicate":
        case["pulls"].append(dict(pull, number=8))
    elif change == "pr-unrelated-plus-match":
        case["pulls"].insert(0, dict(pull, number=8, merge_commit_sha=OTHER))
    elif change == "pr-fork":
        pull["head"]["repo"]["full_name"] = "fixture/fork"
    elif change == "pr-wrong-branch":
        pull["head"]["ref"] = "topic/v5.3.0"
    elif change == "pr-wrong-base":
        pull["base"]["ref"] = "next"
    elif change == "pr-unmerged":
        pull["merged_at"] = None
    elif change == "pr-wrong-merge":
        pull["merge_commit_sha"] = OTHER
    elif change == "not-on-main":
        case["on_main"] = False
    elif change == "candidate-extra-path":
        case["paths"].append("README.md")
    elif change == "pr-extra-path":
        pull["whole_diff"]["files"].append("README.md")
    elif change == "pr-missing-diff":
        del pull["whole_diff"]
    elif change == "tag-annotation":
        case["remote_tags"] = ref("v5.3.0", SHA, annotated=True)
    elif change == "retry-newer-tag":
        case["remote_tags"] = ref("v5.3.0", SHA) + ref("v5.4.0")
    elif change == "retry-bad-provenance":
        case["remote_tags"] = ref("v5.3.0", SHA)
        case["pulls"] = []
    elif change == "tag-other-sha":
        case["remote_tags"] = ref("v5.3.0", annotated=True)
    elif change == "tag-missing":
        case["remote_tags"] = ""
    elif change == "wrong-requested-tag":
        case["tag"] = "v5.2.0"
    elif change == "newer-tag":
        case["remote_tags"] += ref("v5.10.0")
    elif change == "nonofficial-tags":
        for name in ("v5.2.0", "v05.99.0", "v9.0.0-rc.1", "v9.0.0+build", "latest"):
            case["remote_tags"] += ref(name)
    elif change == "toml-dependency-version":
        case["parent"] += '[dependencies.other]\nversion = "1.0.0"\n'
        case["current"] += '[dependencies.other]\nversion = "2.0.0"\n'
    elif change == "toml-canonical-location":
        case["current"] = case["current"].replace('version = "', 'version="')
    elif change == "json-other-value":
        case["current"] = json.dumps(dict(json.loads(case["current"]), private=True))
    elif change == "json-reformat":
        case["current"] = json.dumps(json.loads(case["current"]), sort_keys=True, indent=2)
    elif change == "line-ending-changed":
        case["current"] = case["current"].replace("\n", "\r\n")
    elif change == "required-pom-missing":
        case["required_poms"][-1] = 404
    elif change == "required-pom-unreadable":
        case["required_poms"][-1] = None
    elif change == "proxy-already-listed":
        case["proxy_versions"] = ["v5.3.0"]
    elif change == "proxy-newer":
        case["proxy_versions"] = ["v5.10.0"]
    elif change in {"go-module-mismatch", "go-module-mismatch-on-retry"}:
        case["go_mod"] = f"module {module_path(4)}\n"
        if change.endswith("on-retry"):
            case["remote_tags"] = ref("v5.3.0", SHA)
    elif change != "valid":
        raise AssertionError(f"unknown fixture: {change}")
    return case


def expected(language, mode, case, outcome, tag="v5.3.0"):
    if outcome == "retry":
        outcome = "existing-go-tag" if language == "go" else "skip"
    if outcome == "allow":
        outcome = "publish" if mode == "publish" else "new-tag"
    module = None
    if language == "go" and outcome in {"new-tag", "existing-go-tag"}:
        module = module_path(int(tag[1:].split(".")[0]))
    return result(outcome, case, tag if outcome not in {"skip", "reject"} else "", module)


class GateRegression(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if SHARED:
            adapter = os.environ.get("ESA_SHARED_ADAPTER")
            if adapter is None:
                raise AssertionError("Set ESA_SHARED_ADAPTER to an offline adapter for the shared entry")
            cls.adapter = load_module("esa_shared_test_adapter", Path(adapter))
        else:
            cls.gates = {
                language: load_module(f"esa_pinned_{language}", snapshot_file(language, "release-gate.py"))
                for language in PINS
            }

    def decide(self, language, case):
        with patch("socket.socket", side_effect=AssertionError("network access during fixture replay")):
            if SHARED:
                return self.adapter.decide(copy.deepcopy(case))
            return pinned_result(language, self.gates[language], case)

    def check(self, language, case, wanted):
        self.assertEqual(self.decide(language, case), wanted)

    def test_examples(self):
        for fixture in CASES:
            change = fixture["change"]
            for language in fixture.get("languages", PINS):
                modes = ("tag",) if language == "go" else ("tag", "publish")
                for mode in modes:
                    if fixture["mode"] not in {"both", mode}:
                        continue
                    with self.subTest(language=language, mode=mode, change=change):
                        case = mutate(language, mode, change)
                        outcome = fixture.get("publish", fixture["expected"]) if mode == "publish" else fixture["expected"]
                        if language == "js" and not SHARED:
                            outcome = fixture.get("js" + mode.title(), outcome)
                        tag = "v5.2.0" if change == "required-version-itself" else "v5.3.0"
                        self.check(language, case, expected(language, mode, case, outcome, tag))

    @settings(max_examples=200, derandomize=True, database=None)
    @given(language=LANGUAGE, publish=st.booleans(), parents=st.integers(0, 2),
           pr_count=st.integers(0, 2), faults=st.sets(st.sampled_from([
               "fork", "branch", "base", "merge", "off-main", "paths", "whole-diff", "remote",
           ])))
    def test_p1_p2_p10_provenance(self, language, publish, parents, pr_count, faults):
        mode = "publish" if publish and language != "go" else "tag"
        case = facts(language, mode)
        pull = case["pulls"][0]
        case["parents"] = parents
        if "fork" in faults:
            pull["head"]["repo"]["full_name"] = "fixture/fork"
        if "branch" in faults:
            pull["head"]["ref"] = "other"
        if "base" in faults:
            pull["base"]["ref"] = "other"
        if "merge" in faults:
            pull["merge_commit_sha"] = OTHER
        case["pulls"] = [dict(pull, number=i + 1) for i in range(pr_count)]
        case["on_main"] = "off-main" not in faults
        if "paths" in faults:
            case["paths"].append("extra")
        if "whole-diff" in faults:
            pull["whole_diff"]["files"].append("extra")
        if publish and language != "go" and "remote" in faults:
            case["remote_tags"] = ref("v5.3.0")
        relevant = {"fork", "branch", "base", "merge", "off-main", "paths"}
        if language in WHOLE_PR:
            relevant.add("whole-diff")
        if mode == "publish":
            relevant.add("remote")
        valid = pr_count == 1 and not faults & relevant and (parents == 1 or (language == "js" and not SHARED))
        self.check(language, case, expected(language, mode, case, "allow" if valid else "reject"))

    @settings(max_examples=200, derandomize=True, database=None)
    @given(language=LANGUAGE, publish=st.booleans(), proposed=VERSION,
           history=st.lists(VERSION, max_size=8, unique=True))
    def test_p3_numeric_order(self, language, publish, proposed, history):
        if proposed == (0, 0, 0):
            return
        mode = "publish" if publish and language != "go" else "tag"
        after = ".".join(map(str, proposed))
        case = facts(language, mode, before="0.0.0", after=after)
        history = [prior for prior in history if prior != proposed]
        case["remote_tags"] += "".join(ref("v%d.%d.%d" % prior, annotated=True) for prior in history)
        case["remote_tags"] += ref("v999.0.0-rc.1") + ref("v0999.0.0") + ref("v999.0.0+build")
        valid = all(prior < proposed for prior in history)
        self.check(language, case, expected(language, mode, case, "allow" if valid else "reject", "v" + after))

    @settings(max_examples=120, derandomize=True, database=None)
    @given(language=LANGUAGE, proposed=st.integers(1, 20), edit=st.booleans(),
           ending=st.sampled_from(["", "\n", "\r\n"]))
    def test_p4_p5_version_content(self, language, proposed, edit, ending):
        after = f"5.3.{proposed}"
        if language == "go":
            ending = "\n"
        case = facts(language, "tag", after=after, ending=ending)
        if not SHARED and language in {"rs", "java", "kotlin", "scala"} and ending != "\r\n":
            self.assertEqual(self.gates[language].set_version(case["parent"], after), case["current"])
        if edit:
            if language == "rs":
                case["current"] = case["current"].replace('name = "fixture"', 'name = "other"')
            elif language == "js":
                case["current"] = json.dumps(dict(json.loads(case["current"]), private=True))
            else:
                case["current"] = version_text(language, after, "\n" if ending != "\n" else "")
        # Rust and the single-line JVM parsers accept LF or no terminal
        # newline. JS consumes JSON, and Go requires one terminal LF.
        invalid = edit or (ending == "\r\n" and language != "js")
        self.check(language, case, expected(language, "tag", case, "reject" if invalid else "allow", "v" + after))

    @settings(max_examples=60, derandomize=True, database=None)
    @given(language=LANGUAGE, newer=st.booleans(), annotated=st.booleans())
    def test_p6_tag_retry(self, language, newer, annotated):
        case = facts(language, "tag")
        decisions = [self.decide(language, case)]
        self.assertEqual(decisions[0], expected(language, "tag", case, "allow"))
        # The first fake write succeeded before its caller lost the response.
        case["remote_tags"] = ref(decisions[0]["tag"], decisions[0]["sha"], annotated)
        if newer:
            case["remote_tags"] += ref("v5.10.0")
        retry = "reject" if newer and language == "js" and not SHARED else "retry"
        decisions.append(self.decide(language, case))
        self.assertEqual(decisions[-1], expected(language, "tag", case, retry))
        case["remote_tags"] = ref("v5.3.0", OTHER, annotated)
        decisions.append(self.decide(language, case))
        self.assertEqual(decisions[-1], expected(language, "tag", case, "reject"))
        self.assertEqual([entry["tag"] for entry in decisions if entry["decision"] == "new-tag"], ["v5.3.0"])

    @settings(max_examples=80, derandomize=True, database=None)
    @given(major=st.integers(0, 20), correct=st.booleans(), tagged=st.booleans())
    def test_p8_go_module(self, major, correct, tagged):
        after = f"{major}.0.1"
        case = facts("go", "tag", before=f"{major}.0.0", after=after)
        if not correct:
            case["go_mod"] = "module " + module_path(major + 2) + "\n"
        if tagged:
            case["remote_tags"] = ref("v" + after, SHA)
        outcome = ("retry" if tagged else "allow") if correct else "reject"
        self.check("go", case, expected("go", "tag", case, outcome, "v" + after))

    @settings(max_examples=80, derandomize=True, database=None)
    @given(language=st.sampled_from(("kotlin", "scala")), publish=st.booleans(),
           newer=st.booleans(), statuses=st.lists(st.sampled_from((200, 404, None)), min_size=12, max_size=12))
    def test_p9_required_poms(self, language, publish, newer, statuses):
        mode = "publish" if publish else "tag"
        after = "5.3.0" if newer else "5.2.0"
        case = facts(language, mode, after=after)
        case["required_poms"] = statuses[:len(case["required_poms"])]
        allowed = not newer or set(case["required_poms"]) == {200}
        self.check(language, case, expected(language, mode, case, "allow" if allowed else "reject", "v" + after))

    def test_final_read_boundary(self):
        for language in PINS:
            for mode in ("tag", "publish") if language != "go" else ("tag",):
                for timing in ("before-final-read", "after-final-read"):
                    with self.subTest(language=language, mode=mode, timing=timing):
                        case = facts(language, mode)
                        write_decision = "publish" if mode == "publish" else "new-tag"
                        self.assertEqual(self.decide(language, case)["decision"], write_decision)
                        advanced = dict(case, remote_tags=case["remote_tags"] + ref("v5.4.0"))
                        observed = advanced if timing == "before-final-read" else case
                        final = self.decide(language, observed)
                        # Only the facts at the final read reach the gate. One fake
                        # write may still happen if the newer tag appears later.
                        writes = [final["tag"]] if final["decision"] == write_decision else []
                        self.assertEqual(writes, [] if timing == "before-final-read" else ["v5.3.0"])

    @unittest.skipUnless(SHARED, "collection contract requires the shared entry")
    def test_collector(self):
        fixtures = json.loads((HERE / "collector-cases.json").read_text())
        for fixture in fixtures:
            with self.subTest(case=fixture["name"]):
                language, mode = fixture["language"], fixture["mode"]
                reads = fixture["reads"]
                after = "5.0.0" if reads.get("same_tag") else "5.3.0"
                case = facts(language, mode, before="4.9.0", after=after)
                decision = fixture["decision"]
                wanted = expected(language, mode, case, decision, "v" + after)
                with patch("socket.socket", side_effect=AssertionError("collector replay needs fake reads")):
                    result, trace = self.adapter.collect_and_decide(case, reads)
                self.assertEqual(result, wanted)
                if "proxy_reads" in fixture:
                    self.assertEqual(trace.count("proxy-list"), fixture["proxy_reads"])


@unittest.skipUnless(SHARED, "shared workflow is tested in a separate run")
class SharedEntry(unittest.TestCase):
    def test_workflow_contract(self):
        workflow = ROOT / ".github/workflows/esa-release-gate.yml"
        self.assertTrue(workflow.is_file(), f"shared workflow entry is missing: {workflow.relative_to(ROOT)}")
        import yaml

        # BaseLoader keeps the GitHub Actions key 'on' as a string.
        spec = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)
        self.assertEqual(set(spec["on"]), {"workflow_call"})
        call = spec["on"]["workflow_call"]
        self.assertNotIn("secrets", call)
        self.assertEqual(set(call["inputs"]), {"mode", "ci_ref", "sha", "tag"})
        for name, definition in call["inputs"].items():
            self.assertEqual(definition["type"], "string", name)
            self.assertEqual(definition.get("required", "false"), "false" if name == "tag" else "true", name)
        self.assertEqual(set(call["outputs"]), {"decision", "repository", "sha", "tag", "module"})
        read = {"contents": "read", "pull-requests": "read"}
        self.assertIn(spec.get("permissions"), (None, read))
        for name, job in spec["jobs"].items():
            self.assertNotIn("environment", job, name)
            self.assertNotIn("secrets", job, name)
            self.assertEqual(job.get("permissions", spec.get("permissions")), read, name)

    def test_candidate_checkout_fetches_full_history(self):
        import yaml

        workflow = ROOT / ".github/workflows/esa-release-gate.yml"
        spec = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)
        candidate_steps = [
            step
            for job in spec["jobs"].values()
            for step in job.get("steps", [])
            if step.get("uses", "").startswith("actions/checkout@")
            and step.get("with", {}).get("path") == ".candidate"
        ]
        self.assertEqual(len(candidate_steps), 1, "expected exactly one candidate checkout step")
        fetch_depth = candidate_steps[0].get("with", {}).get("fetch-depth")
        self.assertEqual(
            fetch_depth,
            "0",
            "candidate checkout must set fetch-depth: 0 so parent commits and merge-base history are present",
        )

    def test_properties_workflow_runs_caller_tests(self):
        import shlex
        import yaml

        workflow = ROOT / ".github/workflows/esa-release-gate-properties.yml"
        self.assertTrue(workflow.is_file(), f"properties workflow is missing: {workflow.relative_to(ROOT)}")
        spec = yaml.load(workflow.read_text(), Loader=yaml.BaseLoader)
        caller_dir = "tests/fixtures/esa-release-gate-caller/scripts"
        caller_file = f"{caller_dir}/test_caller.py"

        def runs_caller_suite(step):
            if step.get("if") is not None or step.get("continue-on-error") == "true":
                return False
            for raw_line in step.get("run", "").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                try:
                    tokens = shlex.split(line)
                except ValueError:
                    continue
                if not tokens or not tokens[0].startswith("python"):
                    continue
                if caller_file in tokens:
                    return True
                if "unittest" in tokens and "discover" in tokens and caller_dir in tokens:
                    return True
            return False

        matching_steps = [
            step
            for job in spec["jobs"].values()
            for step in job.get("steps", [])
            if runs_caller_suite(step)
        ]
        self.assertTrue(
            matching_steps,
            f"{workflow.relative_to(ROOT)} must include an unconditional step running "
            f"{caller_file} (or unittest discover under {caller_dir})",
        )
