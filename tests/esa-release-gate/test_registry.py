"""P7 caller observations, using the original readers and synthetic replies."""

import io
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

from support import SHA, SHARED, load_module, snapshot_file


@unittest.skipIf(SHARED, "registry preflight and confirmation remain in the callers")
class RegistryRegression(unittest.TestCase):
    def test_crates_preflight_distinguishes_missing_from_failed_read(self):
        crates = load_module("esa_pinned_crates", snapshot_file("rs", "crates-io.py"))
        repository = "j5ik2o/event-store-adapter-rs"
        self.assertIsNone(crates.read_version(crates.Response(404, b"")))
        for response in (crates.Response(None), crates.Response(503), crates.Response(200, b'{"version":')):
            with self.assertRaises(crates.Stop):
                crates.read_version(response)
        observation = {"num": "5.3.0", "yanked": False, "trustpub_data": {
            "provider": "github", "repository": repository, "sha": SHA,
        }}
        self.assertEqual(crates.decide_precheck("5.3.0", SHA, repository, observation, "5.3.0", "v5.3.0"),
                         "published")

    def test_npm_confirmation_stops_at_deadline_without_fabricating_publication(self):
        npm = load_module("esa_pinned_npm", snapshot_file("js", "npm-registry.py"))
        args = SimpleNamespace(version="5.3.0", interval=2, deadline=2, provenance=False)
        for response in (npm.Response(404), npm.Response(None), npm.Response(200, b'{"versions":')):
            with self.subTest(response=response):
                now = 0

                def fake_http(*_args, **_kwargs):
                    nonlocal now
                    now = 2
                    return response

                with patch.object(npm, "http", side_effect=fake_http) as http, redirect_stdout(io.StringIO()):
                    with self.assertRaises(npm.Stop):
                        npm.confirm(args, npm.Deadline(2, lambda: now), self.fail)
                http.assert_called_once()

    def test_central_repo1_unknown_and_partial_hold_existing_upload(self):
        for language, count in (("java", 6), ("kotlin", 6), ("scala", 12)):
            snapshot_file(language, "central-bundle.py")
            snapshot_file(language, "release-gate.py")
            rules = load_module(f"esa_pinned_{language}_rules", snapshot_file(language, "central-rules.py"))
            artifacts = tuple(rules.bundle.ARTIFACTS)
            self.assertEqual(len(artifacts), count)
            for status, action in ((404, "upload"), (200, "published"), (503, "reject"), (None, "reject"),
                                   ("partial", "reject")):
                with self.subTest(language=language, status=status):
                    codes = dict.fromkeys(artifacts, 404 if status == "partial" else status)
                    if status == "partial":
                        codes[artifacts[0]] = 200
                    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
                    inputs = rules.Facts(
                        version="5.3.0", current_run=10, current_attempt=1,
                        now=now, total_runs=1, runs=(rules.Run(10, now, "v5.3.0", "push"),),
                        overrides_text="", remote_tags=("v5.3.0",),
                        repo1=codes,
                    )
                    if action == "reject":
                        with self.assertRaises(rules.Stop):
                            rules.decide(inputs)
                    else:
                        self.assertEqual(rules.decide(inputs).action, action)

    def test_central_resume_consults_prior_deployment(self):
        for language in ("java", "kotlin", "scala"):
            snapshot_file(language, "central-bundle.py")
            snapshot_file(language, "release-gate.py")
            rules = load_module(f"esa_pinned_{language}_resume", snapshot_file(language, "central-rules.py"))
            now = datetime(2026, 1, 1, tzinfo=timezone.utc)
            run_id = rules.FIRST_COUNTED_RUN_ID + 1
            deployment = "-".join("0" * width for width in (8, 4, 4, 4, 12))
            step = rules.Step(rules.UPLOAD_STEP, "completed", "failure")
            job = rules.Job(rules.RELEASE_JOB, 1, "start", "end", 1, "fixture", (step,))
            record = rules.Artifact(rules.record_name(1, deployment), False, now + rules.WINDOW)
            for state, action in ((None, "reject"), ("QUERY_FAILED", "reject"), ("PUBLISHING", "wait"),
                                  ("PUBLISHED", "published"), ("FAILED", "upload")):
                with self.subTest(language=language, state=state):
                    run = rules.Run(run_id, now, "v5.3.0", "push", (job,), () if state is None else (record,))
                    inputs = rules.Facts(
                        version="5.3.0", current_run=run_id, current_attempt=2,
                        now=now, total_runs=1, runs=(run,), overrides_text="", remote_tags=("v5.3.0",),
                        statuses={} if state is None else {
                            deployment: rules.Status(state, rules.deployment_name("5.3.0", run_id, 1)),
                        },
                        repo1=dict.fromkeys(rules.bundle.ARTIFACTS, 404),
                    )
                    if action == "reject":
                        with self.assertRaises(rules.Stop):
                            rules.decide(inputs)
                    else:
                        decision = rules.decide(inputs)
                        self.assertEqual(decision.action, action)
                        if action == "published":
                            self.assertEqual(decision.deployment, deployment)
