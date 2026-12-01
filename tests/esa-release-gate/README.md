# Run the ESA release gate regression tests

Use Python 3.11 or later with Hypothesis. The shared workflow contract test also uses PyYAML. The existing model checks use Quint.

The fixture expectations come from the approved item 892 design and evidence, identified below by SHA-256 digest.

| File | SHA-256 |
| --- | --- |
| `esa-release-gate.md` | `a4f653eb6d4385ba8b9276ff3f484374cbeb153d3a9b3d2a7a36cb4a4cca2995` |
| `esa-release-gate-evidence.md` | `d03c6642e58a2de5867dbda9635af40624dc2e174941c3480b990e165fda56f9` |

## Run against the six pinned revisions

Run this block from the root of `j5ik2o/ci`.

```bash
set -euo pipefail
suite="$PWD/tests/esa-release-gate"
T=$(mktemp -d) || exit 1
cd "${T:?}"
export PYTHONDONTWRITEBYTECODE=1
python3 "$suite/fetch-pins.py" "$T"
ESA_PINNED_SOURCES="$T" python3 -m unittest discover -s "$suite" -v
```

`fetch-pins.py` downloads the selected files through GitHub REST and checks their digests. The tests use synthetic evidence and mock registry responses. In `cases.json`, `jsTag` and `jsPublish` capture the JS behavior before [issue 1162](https://github.com/j5ik2o/event-store-adapter-js/issues/1162). The shared run uses the common expectations.

Use the same temporary directory to run the existing Go proxy properties and the Quint checks.

```bash
set -euo pipefail
cd "${T:?}"
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s go -p test_go_proxy_properties.py -v
for language in rs js java kotlin scala go; do
    bash "$T/$language/quint/run-quint.sh" ci
done
```

The `quint` entries in `pins.json` list the test modules, positive simulations, and expected counterexamples for each runner. An unqualified positive module checks `safety`. JS also uses its own model and test file.

## Run against the shared workflow

Run this block from the repository root.

```bash
set -euo pipefail
ESA_TEST_TARGET=shared PYTHONDONTWRITEBYTECODE=1 \
    python3 -m unittest discover -s tests/esa-release-gate -k SharedEntry -v
```

This check fails until `.github/workflows/esa-release-gate.yml` exists. After wiring the workflow and its reusable decision code, set `ESA_SHARED_ADAPTER` to the absolute path of a Python test adapter and rerun without `-k SharedEntry`.

The adapter should call the same production decision code as the workflow and the check before a write. Adapt the fixture shape in the test adapter. The workflow's public inputs are declared in `workflow_call`.

- `decide(case)` calls the pure decision code with the normalized facts. `support.facts` builds the input. Return the decision, repository, SHA, and tag. Include the module for Go's `new-tag` and `existing-go-tag` decisions. Normalize rejection to `{"decision": "reject"}`. Return an empty tag for skip.
- `collect_and_decide(case, reads)` calls the production collector and decision with injected reads. Each entry in `collector-cases.json` describes changes to the valid evidence in `case`. Treat `match` as a qualifying PR, repeated `match` values as separate PRs on different pages, and `empty-attempt` as a completed empty listing before retry. Read `other` as a different valid SHA, `error` as an unavailable read, and `absent` as confirmed absence. Use a valid, matching main push or tag push and a matching full ci pin by default. Return the normalized decision and the observed list of calls. Record an attempted Go proxy list request as `proxy-list`.

The final-read test applies the gate to evidence observed before a simulated write. Caller rollout still needs to exercise the serialized job, original run and artifact binding, publication and confirmation wiring, and branch protection in each caller.
