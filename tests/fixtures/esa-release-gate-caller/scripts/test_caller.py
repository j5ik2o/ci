import json
import tempfile
import unittest
from pathlib import Path

import aggregate
import synthetic_gate

HERE = Path(__file__).resolve().parent
FIXTURES = HERE.parent / "fixtures"


class AggregateRegression(unittest.TestCase):
    def check(self, job_result, decision, expected, outcome, business_class):
        record = aggregate.aggregate(job_result, decision, expected)
        self.assertEqual(record["outcome"], outcome, record)
        self.assertEqual(record["business_class"], business_class, record)
        self.assertEqual(record["job_result"], job_result)
        self.assertEqual(record["business_decision"], decision)
        self.assertEqual(record["expected"], expected)

    def test_normal_skip_is_a_business_skip(self):
        self.check("success", "skip", "skip", "passed", "skip")

    def test_expected_reject_is_a_business_reject(self):
        self.check("success", "reject", "reject", "passed", "reject")

    def test_unexpected_reject_is_a_business_reject_but_fails(self):
        self.check("success", "reject", "skip", "failed", "reject")

    def test_unexpected_skip_is_a_business_skip_but_fails(self):
        self.check("success", "skip", "reject", "failed", "skip")

    def test_skipped_job_is_unexecuted(self):
        self.check("skipped", "", "", "failed", "unexecuted")

    def test_failed_job_is_an_execution_error(self):
        self.check("failure", "", "", "failed", "error")

    def test_cancelled_job_is_an_execution_error(self):
        self.check("cancelled", "", "", "failed", "error")

    def test_missing_job_result_fails(self):
        self.check("", "skip", "skip", "failed", "error")

    def test_missing_decision_is_not_a_skip(self):
        self.check("success", "", "skip", "failed", "error")

    def test_unknown_decision_is_not_a_reject(self):
        self.check("success", "unknown", "skip", "failed", "error")

    def test_missing_expected_fails_even_for_a_skip(self):
        self.check("success", "skip", "", "failed", "skip")

    def test_allow_decision_passes_only_when_expected(self):
        self.check("success", "new-tag", "new-tag", "passed", "write")
        self.check("success", "publish", "skip", "failed", "write")

    def test_cli_exit_code_follows_the_aggregation(self):
        self.assertEqual(aggregate.main(["aggregate.py", "--job-result", "success", "--decision", "skip", "--expected", "skip"]), 0)
        self.assertEqual(aggregate.main(["aggregate.py", "--job-result", "skipped", "--decision", "", "--expected", ""]), 1)


class SyntheticGateRegression(unittest.TestCase):
    def setUp(self):
        self.ci_ref = synthetic_gate.checked_out_ci_ref()

    def test_normal_fixture_decides_skip(self):
        record = synthetic_gate.run(FIXTURES / "normal-skip.json", self.ci_ref)
        self.assertEqual(record, {"decision": "skip", "expected": "skip"})

    def test_reject_fixture_decides_reject(self):
        record = synthetic_gate.run(FIXTURES / "reject-two-parents.json", self.ci_ref)
        self.assertEqual(record, {"decision": "reject", "expected": "reject"})

    def test_pinned_ref_must_match_the_checkout(self):
        with self.assertRaises(ValueError):
            synthetic_gate.run(FIXTURES / "normal-skip.json", "0" * 40)

    def test_missing_evidence_is_an_execution_error_not_a_decision(self):
        fixture = json.loads((FIXTURES / "normal-skip.json").read_text(encoding="utf-8"))
        del fixture["evidence"]["parent_version"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "missing-parent.json"
            path.write_text(json.dumps(fixture), encoding="utf-8")
            with self.assertRaises(ValueError):
                synthetic_gate.run(path, self.ci_ref)

    def test_output_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            code = synthetic_gate.main([
                "synthetic_gate.py",
                "--fixture", str(FIXTURES / "normal-skip.json"),
                "--ci-ref", self.ci_ref,
                "--output", str(output),
            ])
            self.assertEqual(code, 0)
            self.assertEqual(output.read_text(encoding="utf-8"), "decision=skip\nexpected=skip\n")


if __name__ == "__main__":
    unittest.main()
