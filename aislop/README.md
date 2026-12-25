# AISLOP check

Common gate that compares an [aislop](https://github.com/j5ik2o/aislop) scan
against a per-repository accepted-findings list and fails on any mismatch.
There is exactly one copy of the checker logic, in this directory of
`j5ik2o/ci`. Caller repositories pin a version and fetch it; they keep only
their own data (the accepted list) and a verbatim copy of the bootstrap.

Decided 2026-11-14 as an all-project common specification: the three
anti-empty-pass checks below are mandatory, distribution is canonical
(this repository), and adoption is piloted in ddd-principles before rollout.

## Files

- `check-aislop.mjs` — the checker. Compares `aislop scan --json` output
  with the caller's accepted list (`engine` / `rule` / `file` / `message`,
  plus optional line-shift-resilient `contextHash`) and fails when they
  disagree.
- `check-aislop.test.mjs` — the checker's tests (`node --test`). Pure-logic
  tests run anywhere; tests that need a real aislop installation or a real
  accepted list read `AISLOP_CHECK_ROOT`, `AISLOP_CHECK_ACCEPTED`, and
  `AISLOP_CHECK_CLI` and skip when aislop is absent.
- `bootstrap.mjs` — the fetch-and-run launcher. Caller repositories copy
  this file verbatim to `scripts/aislop-check-bootstrap.mjs` and do not
  edit the copy; fixes land here first and are then re-copied, the same
  treatment as the review-thread-resolution caller file. Its design
  rationale lives in [起動役（bootstrap.mjs）の設計](#起動役bootstrapmjsの設計)
  below, so the single copied file stays under aislop's 400-line limit.
- `bootstrap.test.mjs` — the bootstrap's own tests (`node --test`). These
  run only inside this repository; callers do not copy them and the pin
  does not cover them.
- `verify-bootstrap.mjs` — the check of the caller's copy and pin against
  the canonical files (issue #52). It runs outside the copy, from the
  shared action `actions/aislop-bootstrap-verify`; see
  [Verifying the caller's copy](#verifying-the-callers-copy-issue-52).
- `verify-bootstrap.test.mjs` — its tests (`node --test`). They replace the
  fetch and need no network.
- `fixtures/aislop-accepted.json` — a minimal accepted list so the shape
  tests can run inside this repository.

## The three anti-empty-pass checks (mandatory)

aislop can return a clean-looking result while having seen nothing. The
checker must not pass in that state:

1. **Zero target files fail.** The scan's target file count
   (`coverage.supportedFiles`, falling back to `summary.files`) must be
   present and greater than zero. A scan that saw nothing never "matches
   the accepted list". (Observed in practice: a real-repository run with
   0 files and 0 diagnostics passed before this check existed.)
2. **A stopped engine passes only on verified, allowed absence.** aislop
   0.20.1 has no dedicated failure record; an engine failure surfaces as
   `skipped: true`, indistinguishable in the report from a stop caused by
   a missing tool. So when an engine is skipped, the checker itself probes
   whether each missing tool is actually absent (Node tools by resolution
   from aislop's location, external tools such as `ruff` and `pmd` by attempting to
   run them) and passes the skip only when every missing tool is both
   verified absent and listed in the caller's `missingToolsAllowed`.
   A skip with no recorded missing tool, an unallowed tool, or a tool
   whose absence cannot be verified is a failure.
3. **Every expected engine must appear.** Each engine named in the
   accepted list's `engines` must have a record in the scan result.
   A missing record is a failure.

The checker also keeps the earlier safeguards: tools that aislop resolves
from its own location (oxlint, biome, knip) are resolution-checked before
the scan, biome must actually run, and an engine whose accepted findings
all disappear is treated as suspected-stopped rather than fixed.

## Location anchor `contextHash` on accepted findings (issue #53)

Matching only by `(engine, rule, file, message)` count lets a same-file
warning swap slip through: fixing one accepted warning and introducing a new
warning of the same kind elsewhere in the same file keeps the count equal.

Each finding in `scripts/aislop-accepted.json` can carry an optional
`contextHash` field (16 lowercase hex characters, SHA-256 prefix) to anchor
the warning to its surrounding code without pinning a raw line number:

```json
{
  "engine": "ai-slop",
  "rule": "ai-slop/console-leftover",
  "file": "src/app.js",
  "message": "console.log/debug/info statement left in production code",
  "contextHash": "a1b2c3d4e5f60718"
}
```

### How `contextHash` is computed

For a diagnostic with a 1-based `line` in `filePath`:

1. Normalize line endings (`\r\n` / `\r` to `\n`), trim each line, and
   collapse internal whitespace runs to a single space.
2. Take the target line (`lines[line - 1]`), the nearest non-empty line
   before it (`""` at start of file), and the nearest non-empty line after
   it (`""` at end of file).
3. Compute `SHA-256("${prev}\n${target}\n${next}")` and take the first 16
   lowercase hex characters.

Inserting or deleting lines elsewhere in the file (or blank lines /
re-indentation around the block) preserves the exact same `contextHash`.
Fixing the original site and adding a new warning at a different site in the
same file produces a different `contextHash` and fails closed with exit 1.

### Backwards compatibility and matching order

- **Legacy entries remain valid**: existing `aislop-accepted.json` findings
  without `contextHash` keep matching by `(engine, rule, file, message)`
  count so downstream repositories do not break on upgrade.
- **Two-phase multiset matching**: `compareFindings` matches anchored
  (`contextHash`) entries first and falls back to legacy count-only entries
  only for remaining unmatched diagnostics. This makes matching independent
  of diagnostic ordering and ensures an anchored entry is never satisfied by
  an unrelated location.
- **Fail-closed validation**: malformed `contextHash` values (non-string,
  empty, whitespace-padded, uppercase, wrong length, or non-hex) fail with
  exit 1 before `aislop scan` runs.

### Populating and updating `contextHash`

`check-aislop.mjs` does not have an auto-write baseline subcommand because
each accepted group carries a human-written `reason`. To record or update
`contextHash`:

- Run the check; when an unlisted diagnostic has a valid line in a readable
  file, the failure output prints `(contextHash: <16-hex>)` on that line.
- Or compute it directly via `computeContextHash(content, line)` exported
  from `aislop/check-aislop.mjs`.

### Edge cases

- **Diagnostics without line numbers (e.g., `line: 0` for
  `complexity/file-too-large`)**: `computeContextHash` returns `null`. Omit
  `contextHash` for file-level findings. If an accepted entry sets
  `contextHash` on a diagnostic whose hash cannot be computed (`line: 0` or
  unreadable file), it fails closed.
- **Byte-identical code snippets in the same file**: two identical snippets
  with identical nearest non-empty neighbor lines produce the same
  `contextHash`. Multiset accounting still enforces the exact count for that
  hash (e.g., 1 anchored entry fails if 2 identical sites exist).

## Optional `coverage` and `scope` checks (issues #59, #28, #54)

The checker always prints a one-line `coverage:` summary (`supportedFiles`,
`unsupportedFiles`, `dominantUnsupported`, and `languages` when present) on
every run. In addition, callers can declare optional `coverage` and `scope`
objects in `scripts/aislop-accepted.json`. When undeclared, existing behavior
(including issue #49 unscored-language allowance) is preserved verbatim.
Invalid configurations and missing data required by the checks fail with
exit 1. See the language-reporting limit below.

```json
{
  "engines": ["format", "lint", "code-quality", "ai-slop", "security"],
  "missingToolsAllowed": {},
  "coverage": {
    "requiredLanguages": ["Kotlin"],
    "maxUnsupportedRatio": 0,
    "allowedDominantUnsupported": []
  },
  "scope": {
    "aislopVersion": "0.22.2",
    "paths": ["scripts"],
    "allowedDirs": ["scripts"],
    "allowedExtensions": [".mjs", ".sh", ".json", ".md"],
    "allowedTestPatterns": ["\\.test\\.mjs$"],
    "forbidSuppressingConfigs": false,
    "allowSuppressingConfigs": [],
    "allowExcludedFiles": [
      { "path": "scripts/legacy.min.mjs", "reason": "Third-party bundle" }
    ]
  },
  "accepted": []
}
```

### `coverage` (issue #28)

- `requiredLanguages`: fails when `coverage.unsupportedFiles` is missing or
  non-numeric, when `dominantUnsupported` matches a required language
  (case-insensitive, surrounding whitespace ignored), when
  `report.coverage.languages` does not report a positive integer `supported`
  and `unsupported === 0` for a required language, or (when
  `languages` is absent, as in aislop 0.20.1 / 0.22.2) when
  `unsupportedFiles / (supportedFiles + unsupportedFiles)` exceeds
  `maxUnsupportedRatio` (default `0` in this fallback). Without language
  counts, a pass does not establish that a required language is present or
  was analyzed. For example, a report with only other languages and
  `unsupportedFiles: 0` can pass for languages other than Scala.
- If `requiredLanguages` includes Scala, the checker also requires completion of the
  applicable Scala-specific `ai-slop` rules on at least one selected,
  non-generated `.scala` or `.sc` file. A Spec alone qualifies when its
  applicable rules complete. A Scala read failure or a rejected task in
  `ai-slop` fails the check even if another file completed. This verifies
  the selected Scala rules. Repository-wide Scala coverage and completion
  in other engines are outside this guarantee.
- The Scala check uses the fixed npm distribution of `aislop@0.24.0` and
  a Node.js runtime with `module.registerHooks` (for example, Node 22.15+
  or Node 24). The checker verifies the loaded CLI bytes and observes
  the same scan through a dedicated pipe. It trusts the pinned checker,
  the fixed CLI and the code loaded in the execution environment. Code
  running in the scan child can also access the pipe. Updating the fixed
  CLI requires checking its observation points and rerunning the normal,
  exclusion and failure cases. Runs without a Scala requirement keep the
  existing scan invocation and Node.js requirements.
- Language-level `supported` and `unsupported` counts are printed when
  the CLI provides them. The npm distribution of `aislop@0.24.0` supplies
  aggregate counts. Its Scala rule completion check leaves those counts
  as reported by the CLI.
- `maxUnsupportedRatio`: finite number in `[0, 1]`. Fails when
  `unsupportedFiles` is missing or the overall ratio exceeds the limit,
  including when the report contains language counts.
- `allowedDominantUnsupported`: fails when `dominantUnsupported` is non-null
  and not in the list (case-insensitive, surrounding whitespace ignored).
- **Specification limit (aislop 0.22.2)**: `aislop` counts every extension in
  `SOURCE_EXTENSIONS` (including `.scala`, `.sc`, `.java`, `.go`, `.rs`,
  `.rb`, `.cs`, `.c`/`.cpp`) in `supportedFiles`, and only reports
  `UNSUPPORTED_CODE_EXTENSIONS` (such as Kotlin, Swift, Dart) in
  `unsupportedFiles` / `dominantUnsupported`. Consequently, languages in
  `SOURCE_EXTENSIONS` that lack a lint engine in aislop 0.22.2 (such as
  Scala, verified empirically as `supportedFiles: 13, unsupportedFiles: 0,
  dominantUnsupported: null`) do not trigger `unsupportedFiles` /
  `dominantUnsupported`. Choose pilot repositories where `unsupportedFiles` /
  `dominantUnsupported` actually fires (for example Kotlin).

### `scope` (issue #54)

Enumerates repository files via
`git -c core.quotepath=false ls-files -z --cached --others --exclude-standard`
(failing closed if `git ls-files` exits non-zero) and detects silent-exclusion
traps matching `aislop 0.22.2`:

- `aislopVersionMismatch`: fails if `scope.aislopVersion` differs from
  `report.cliVersion`.
- `aislopignore` (always on under `scope`): checks the repository root
  even when Git ignores its `.aislopignore`. It also flags other
  `.aislopignore` files listed by the Git command above. Both checks run
  regardless of `scope.paths` and `forbidSuppressingConfigs`. Permit a
  file with a non-empty `reason` in `scope.allowExcludedFiles`.
- `suppressingConfig` (opt-in, `forbidSuppressingConfigs` defaults to `false`):
  when set to `true`, flags repository-wide configs that can suppress oxlint
  (`eslint.config.*`, `.eslintrc*`, `*.d.ts`, `deno.json(c)`, `bunfig.toml`,
  `bun.lock(b)`, `sst.config.ts`, `astro.config.*`) unless listed in
  `allowSuppressingConfigs` or `allowExcludedFiles`. **False-positive note**:
  standard TypeScript declaration files (`*.d.ts`) and ESLint/Deno/Bun configs
  exist legitimately in many repositories; keep `forbidSuppressingConfigs` at
  `false` unless you intend to audit and explicitly allowlist them.
- `unsafeName`: flags characters quoted by git `core.quotepath=true`
  (non-ASCII `>= U+0080`, `"`, `\`, control characters). Spaces and ordinary
  ASCII symbols (`+`, `@`, `=`, etc.) are not flagged.
- `symlink` / `lstatFailed`: rejects symlinks and non-regular files; missing
  files fail unless listed by `git ls-files -z --deleted`.
- `excludedDirectory`: checks the exact parent directory against
  `allowedDirs` when set. It also checks for the 57 built-in
  `EXCLUDED_SOURCE_DIRECTORIES` of aislop 0.22.2. For paths under
  `src/<source set>/{java,kotlin,scala}/`, the built-in check stops at the
  source root. The explicit parent-directory check still uses the full path.
  Use a matching file path and reason in `allowExcludedFiles` to permit an
  intentional exclusion.
- `generatedArtifactName`: matches aislop 0.22.2
  `GENERATED_ARTIFACT_FILE_PATTERNS` (`.min.(js|css|mjs|cjs)`,
  `.bundle.(js|css|mjs|cjs)`, `.pnp(.loader).[mc]?js`).
- `disallowedExtension`: flags extensions outside `allowedExtensions` when
  set. It also flags extensionless files, `.mts`, and `.cts`, including
  when listed in `allowedExtensions`. Use a matching file path and reason
  in `allowExcludedFiles` to permit an intentional exclusion.
- `otherTestName`: matches aislop 0.22.2 `TEST_FILE_PATTERNS` (including C#
  and C/C++ test names) unless matched by `allowedTestPatterns`.
- `generatedMarker`: flags both directory path patterns
  (`generated/`, `__generated__/`, `auto-generated/`, `metadata/generated/`,
  `client-sdk/*/generated/`, `src-tauri/gen/`) and markers in the first 512
  UTF-8 bytes (`isAutoGenerated`).

### Remaining risks and opt-in rollout caveat

- **Caller opt-in gap**: `coverage` and `scope` live in each caller's
  `scripts/aislop-accepted.json`, which `actions/aislop-bootstrap-verify` does
  not check. Repositories that upgrade to `aislop-check-v9` without declaring
  `coverage` or `scope` keep backward-compatible behavior and do not gain
  #28 / #54 protection until those fields are explicitly added and reviewed
  during rollout.
- Inline suppression comments (`/* eslint-disable */`), dependency changes in
  `package.json`, and workflow edits remain outside `check-aislop.mjs`; guard
  them via caller CI review and repository rulesets.

## How a caller repository adopts this

1. Add aislop as a pinned devDependency (`"aislop": "0.20.1"`).
2. Copy `bootstrap.mjs` to `scripts/aislop-check-bootstrap.mjs`, unedited.
3. Write `scripts/aislop-accepted.json`: your `engines`, your
   `missingToolsAllowed` (each entry with the reason the tool is not
   installed), and your accepted findings grouped by reason.
4. Write `scripts/aislop-check-pin.json` with the canonical ref and the
   SHA-256 of the three canonical files at that ref. The ref must be an
   `aislop-check-v<N>` tag with N of 6 or more. All three keys are
   required: from `aislop-check-v9` onward, the copy verifies its own
   raw-byte SHA-256 against `files["bootstrap.mjs"]` at startup before
   touching the cache or network (defense-in-depth against accidental
   local edits or stale copies), and the verify step (step 6) checks all
   three against the canonical tag:

   ```json
   {
     "ref": "aislop-check-v9",
     "files": {
       "bootstrap.mjs": "<sha256>",
       "check-aislop.mjs": "<sha256>",
       "check-aislop.test.mjs": "<sha256>"
     }
   }
   ```

   Generate the pin JSON cross-platform with Node.js (from a checkout of
   `j5ik2o/ci` at the target tag):

   ```sh
   node -e '
   const fs = require("node:fs");
   const crypto = require("node:crypto");
   const ref = process.argv[1];
   const names = ["bootstrap.mjs", "check-aislop.mjs", "check-aislop.test.mjs"];
   const files = Object.fromEntries(
     names.map((n) => [n, crypto.createHash("sha256").update(fs.readFileSync(`aislop/${n}`)).digest("hex")])
   );
   console.log(JSON.stringify({ ref, files }, null, 2));
   ' aislop-check-v9
   ```

   Always update `scripts/aislop-check-bootstrap.mjs` and
   `scripts/aislop-check-pin.json` together; updating only one fails
   self-hash verification. Note that SHA-256 is computed over raw bytes,
   so Windows checkouts with `core.autocrlf=true` that convert LF to CRLF
   will fail the check unless `scripts/aislop-check-bootstrap.mjs` keeps
   LF line endings.

5. Add npm scripts and wire them into the repository's CI chain:

   ```json
   "check:aislop": "node scripts/aislop-check-bootstrap.mjs check",
   "test:aislop": "node scripts/aislop-check-bootstrap.mjs test"
   ```

6. In every CI job that runs the copy, add the verify step directly after
   `actions/checkout` and `actions/setup-node`, before any step that
   installs dependencies (`npm ci`, `pnpm install`, `pip install`, a mise
   install) or runs repository code (`make`, scripts):

   ```yaml
         - uses: actions/checkout@v6
         - uses: actions/setup-node@v4
           with:
             node-version: 22
         - uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v9
         - run: npm ci
   ```

   The action has no inputs. It always checks
   `$GITHUB_WORKSPACE/scripts/aislop-check-bootstrap.mjs` and
   `$GITHUB_WORKSPACE/scripts/aislop-check-pin.json`, and uses the node
   that `actions/setup-node` installed. One step before both
   `check:aislop` and `test:aislop` is enough. A matrix that runs the copy
   many times can verify once in a separate job and connect the matrix to
   it with `needs:`. Make sure the job with the step feeds the
   repository's required status check.

The bootstrap downloads the two files from
`raw.githubusercontent.com/j5ik2o/ci/<ref>/aislop/...` (this repository is
public, so no credentials are needed), verifies each file's SHA-256
against the pin before use, and caches them in a per-user cache
directory outside the repository: `~/.cache/aislop-check/<ref>/`
(`$XDG_CACHE_HOME/aislop-check/<ref>/` when XDG_CACHE_HOME is set;
AISLOP_CHECK_CACHE_DIR overrides the cache root, with the ref appended
below it). Relative paths given through these variables are resolved to
absolute paths before use, and a resolved location inside the repository
is rejected with an error before anything is written, because the
fetched files would enter the scan's scope. Cache writes are atomic: the
verified bytes go to a per-process temporary file in the same directory
and are then renamed into place, so concurrent `check` / `test` runs
never read a half-written cache file (issue #21). The cache lives outside
the repository for two reasons: `npm ci` deletes `node_modules`
wholesale, so the earlier cache under `node_modules/.aislop-check/`
was thrown away on every install; and the fetched canonical files must
stay outside aislop's scan scope, so they cannot produce findings of
their own (a repository-root cache was
measured to fail the check for exactly that reason). Entries are keyed
by ref and every use re-verifies the SHA-256 against the pin, so one
cache is shared safely by every repository on the machine. With a valid cache
the bootstrap works without network access. A hash mismatch is a hard
failure and the fetched file is never used. Callers that ran an earlier
bootstrap revision may still have a cache at `.aislop-check/<ref>/` in
the repository root or under `node_modules/.aislop-check/`; both are
unused now, and the repository-root one should be deleted, because it
sits inside the scan's scope and its files will fail the check.

## Verifying the caller's copy (issue #52)

From `aislop-check-v9`, the copy checks its own raw-byte SHA-256 against
`pin.files["bootstrap.mjs"]` at startup (fail-closed, before cache or
network access) as defense-in-depth against accidental local edits or
stale copies. However, nothing inside the copy can defend against
intentional tampering: whoever edits the copy can also edit that check.
So the primary gate runs outside the copy, in
`actions/aislop-bootstrap-verify`, and compares against the canonical
files of this repository rather than against the caller's pin. A pin
can be changed in the same pull request as the copy; the canonical files
at a tag cannot.

The check runs these steps in order and stops at the first failure:

1. `scripts/aislop-check-bootstrap.mjs` and `scripts/aislop-check-pin.json`
   exist at the workspace root as regular files (not symbolic links).
2. The pin is UTF-8 JSON without a BOM, and is an object.
3. `pin.ref` matches `^aislop-check-v([1-9][0-9]*)$` and N is 6 or more.
   Branch names, `main`, and commit SHAs are rejected.
4. `pin.files` is an object with exactly the keys `bootstrap.mjs`,
   `check-aislop.mjs`, and `check-aislop.test.mjs`, each a 64-digit
   lowercase hex SHA-256.
5. The three canonical files are loaded as follows:
   - **Local canonical fast path (tag match)**: When invoked through
     `actions/aislop-bootstrap-verify` with
     `github.action_repository === "j5ik2o/ci"` and
     `github.action_ref === pin.ref` (passed explicitly via step `env:`
     so earlier steps cannot spoof them through `$GITHUB_ENV`), the
     verifier reads `bootstrap.mjs`, `check-aislop.mjs`, and
     `check-aislop.test.mjs` directly from the action's own `aislop/`
     directory without network access. Before reading, it verifies
     fail-closed that the canonical directory resolves (`realpath`) outside
     `$GITHUB_WORKSPACE`, and that all three files are non-empty regular
     files (not symbolic links) directly inside that canonical directory.
     If these local checks fail while repository and ref match, verification
     fails immediately with `reason=canonical-invalid` and never falls back
     to the network. This fast path relies on `j5ik2o/ci` never creating a
     branch with the same name as a release tag `aislop-check-vN`.
   - **Network fallback (tag mismatch or direct CLI)**: Otherwise, the three
     canonical files are fetched from
     `https://raw.githubusercontent.com/j5ik2o/ci/refs/tags/<pin.ref>/aislop/<name>`
     with `redirect: "error"`. The `refs/tags/` form resolves only tags; a
     bare name would also resolve a branch of the same name. Each fetch has
     a 60 s timeout, rejects empty 0-byte bodies, uses no cache, and retries
     only transient failures (HTTP 429, 5xx, and allowlisted transient
     network, timeout, or body-read errors) up to 5 times (at most once for
     timeout errors) with fixed backoff (2 s, 4 s, 8 s, 16 s, 30 s; 60 s
     total wait); `Retry-After` headers are not interpreted. Other 4xx
     statuses, redirect rejections, empty bodies, and malformed responses
     fail immediately without retry.
6. The copy's SHA-256 equals the canonical `bootstrap.mjs`.
7. Each of the three pin values equals the SHA-256 of its canonical file.

On success the check prints the ref and the three canonical hashes and
exits 0. On failure it prints the cause and exits 1. Either way it
writes `reason=<kind>` to `$GITHUB_OUTPUT`, and the action returns it as
the output `reason`:

| `reason` | When |
|---|---|
| `ok` | Every step passed. |
| `missing-file` | The copy or the pin is absent, is a symbolic link, or is not a regular file (for example a directory). |
| `bad-pin` | The pin has a BOM, is not valid JSON, or is not an object; `ref` is absent, not a string, not of the tag form, contains whitespace, or is below v6; `files` is not an object, has a missing or unknown key, or has a value that is not 64 lowercase hex digits (uppercase hex gets a message asking for lowercase). |
| `canonical-invalid` | The action repository (`j5ik2o/ci`) and ref matched `pin.ref`, but the local canonical directory could not be resolved outside `$GITHUB_WORKSPACE` or one of the three local canonical files was missing, a symbolic link, non-regular, or empty (fail-closed; no network fallback). |
| `fetch-failed` | A fetch returned any status other than 200 (other 2xx included), returned an empty 0-byte body, attempted a redirect, threw a network error, failed while reading the body, or took more than 60 s. An unexpected error, such as a file that cannot be read, is also reported as `fetch-failed`. |
| `copy-mismatch` | The copy differs from the canonical `bootstrap.mjs`. The message shows both hashes. |
| `pin-mismatch` | A pin value differs from its canonical file. The message names the key and shows both hashes. |

A `fetch-failed` caused by an outage or rate limit of
raw.githubusercontent.com is fixed by re-running the job, not by removing
the step.

The `uses:` tag and `pin.ref` move separately. The action compares
against the canonical files of `pin.ref`, not of its own tag, so a
caller on v6, v7, or v8 can use `@aislop-check-v9` without changing its
copy or pin. When a caller updates `pin.ref`, it must update
`scripts/aislop-check-bootstrap.mjs` and `scripts/aislop-check-pin.json`
together.

Local `npm run check:aislop` (on v9+) verifies the copy's SHA-256 against
the local pin as defense-in-depth, but the canonical check against
`j5ik2o/ci` runs in CI. To run the canonical check by hand, clone this
repository and run `node aislop/verify-bootstrap.mjs <caller root>`.

### Limits

The check makes tampering easier to see. It does not make it impossible.

- The action's `verify` step sets `NODE_OPTIONS: ""`, `BASH_ENV: ""`,
  `AISLOP_VERIFY_ACTION_REPOSITORY: ${{ github.action_repository }}`, and
  `AISLOP_VERIFY_ACTION_REF: ${{ github.action_ref }}` in step `env:` so
  workflow-, job-, or `$GITHUB_ENV`-level environment variables cannot
  inject preload hooks or spoof the action identity into the verification
  step.
- It proves only that the copy and pin at the workspace root equal the
  canonical files of `pin.ref` at the moment the step runs. Code that runs
  after it is out of scope: a dependency's install script run by `npm ci`
  can rewrite the copy, the pin, or the cache, or replace the `node` that
  later steps use. A second check just before the copy would not help,
  because that code can replace the check's `node` too.
- A pull request in the caller repository can switch the check off with
  a small diff: delete the step, add `if: false` or
  `continue-on-error: true` to it, replace the `uses:` ref (`@main`, a
  branch, a commit SHA), or drop its job from the `needs` of the required
  check. It can also move dependency installs before the step, run a copy
  outside the root with `working-directory:`, or change `check:aislop`
  so it no longer calls the copy. Every one of these is visible in the
  diff, but no caller requires an approving review today, so nothing
  stops it from merging once the status checks are green.
- `pin.ref` can be moved to another existing tag of v6 or later, as long
  as the copy and all three pin values match that tag.
- The aislop package in `node_modules` and `scripts/aislop-accepted.json`
  are the caller's own and are not checked.

## Timeouts (issue #20)

Every layer has an inner deadline so a hung scan cannot outlive its
caller and accumulate orphan processes across retries:

- The checker's scan: 600 s by default
  (`AISLOP_CHECK_SCAN_TIMEOUT_MS` overrides). On timeout the scan child
  is terminated and the checker fails with a timeout message.
- The bootstrap's whole run: 660 s by default
  (`AISLOP_CHECK_RUN_TIMEOUT_MS` overrides). This is a budget from the
  bootstrap's start, fetch time included; the child (the checker or its
  tests) receives only the time remaining after the fetches, and if no
  time remains the child is not started at all.
- The caller's own deadline (a CI step, a verification script) sits
  outside both and fires last.

Timeouts terminate the whole process tree, not just the direct child:
each layer starts its child in its own process group and signals the
group (SIGTERM, then SIGKILL after a grace period). The scheduled
SIGKILL is not cancelled when the direct child exits first, because a
descendant that ignores SIGTERM may still be in the group (issue #24);
a layer finishes only after the escalation has run its course or the
group is gone. Each layer also forwards a SIGTERM/SIGINT it receives to
its child's group as the same signal — not an immediate SIGKILL — so
the child can run its own cleanup (the checker terminating the scan's
group) before the grace-period escalation fires (issue #23). The grace
periods are ordered like the deadlines: the checker's grace is 3 s and
the bootstrap's is 10 s, so the checker can finish terminating the
scan's group before the bootstrap's escalation may kill the checker.
With equal graces the bootstrap could kill the checker first, and a
scan that ignores SIGTERM would survive. The caller's deadline must
leave room for the bootstrap's budget plus its grace (660 s + 10 s by
default). (A SIGKILL
delivered to a layer itself cannot be intercepted; the layers below it
then continue under the deadlines they were given.)

The bootstrap's fetch of the canonical files also has a 60 s timeout,
capped by the whole-run budget remaining at that point, so a budget
below 60 s still bounds the fetch phase (issue #25). On transient
failures (HTTP 429, 5xx, and allowlisted network, timeout, or body-read
errors), it retries up to 5 times (at most once for timeout errors,
including `AbortError`) with fixed backoff (2 s, 4 s, 8 s, 16 s, 30 s;
60 s total; `Retry-After` is not interpreted) only while the remaining
whole-run budget exceeds the wait time.
The version probes for biome, ruff, and pmd inside the checker have a 30 s
timeout; a probe that times out cannot prove a tool absent, so the
engine is treated as stopped-without-verified-absence and fails.

## Versioning

Canonical changes land on `main` through a pull request, then a new tag
(`aislop-check-v2`, `aislop-check-v3`, ...) is placed on the merge commit.
Tags are never moved.

- Before you create a tag, confirm that its commit is on `main`, for
  example with `git merge-base --is-ancestor <SHA> origin/main` (decided
  2026-11-29). The verify step trusts whatever a tag points to.
- Ruleset 28325534 of this repository blocks updating and deleting
  `aislop-check-*` tags. It does not block creating them, so the check
  above is still needed.

A caller moves to a new version by updating `scripts/aislop-check-pin.json`
(the ref and all three hashes) and re-copying `bootstrap.mjs` from that
tag in its own pull request, so every adoption is reviewed with the
version it pins. With the verify step in place, the ref must be an
`aislop-check-*` tag of v6 or later; a commit SHA or a branch name fails
the check.

`aislop-check-v8` changes only a comment in `bootstrap.mjs`, but the
file's SHA-256 differs from v7. A caller that moves `pin.ref` to v8 must
re-copy `bootstrap.mjs` from v8; callers that stay on v6 or v7 change
nothing.

`aislop-check-v9` adds startup self-hash verification (`verifySelfHash`)
and `redirect: "error"` to `bootstrap.mjs`, rejects empty HTTP 200 bodies
and redirects in `verify-bootstrap.mjs`, and clears `NODE_OPTIONS` and
`BASH_ENV` in `actions/aislop-bootstrap-verify`. Existing tags (`v1`–`v8`)
are unchanged; callers on v6–v8 can stay on their current pin or upgrade
`scripts/aislop-check-bootstrap.mjs` and `scripts/aislop-check-pin.json`
together to `aislop-check-v9`.

`aislop-check-v9` also adds optional `coverage` and `scope` checks to
`check-aislop.mjs`. The three-key pin format stays the same. Pilot the
checks in repositories where `coverage` (for example, Kotlin) and `scope`
can each demonstrate a failure followed by a pass. Then update caller
pins and declare the applicable fields in each caller's
`scripts/aislop-accepted.json` to enable the checks. If a caller gets an
unexpected false positive, revert that caller's pin PR to
`aislop-check-v8`. Never move or delete tags.

`aislop-check-v12` updates `check-aislop.mjs` for `aislop@0.24.0`:
`readHeaderUtf8` reads up to 4096 bytes for `.pb.go` files (matching
`aislop@0.24.0`'s `isAutoGenerated`), and `createProbeTool` treats
`ruff` as installed when the packaged
`tools/python/<platform>-<arch>/aislop-python` binary is executable.

## 起動役（bootstrap.mjs）の設計

`bootstrap.mjs` は呼び出し側が1ファイルだけ写して使う起動役である。写しは
`scripts/aislop-check-bootstrap.mjs` に置き、`aislop-check-pin.json` の
`files["bootstrap.mjs"]` と生バイトの SHA-256 で照合する。振る舞いを変えずに
行数を減らすため、コードの意図と過去の issue の理由はこの節にまとめ、
`bootstrap.mjs` 本体には短い案内だけを残す。

- 自己照合: 起動直後に `verifySelfHash` で自分の SHA-256 を pin と照合し、
  欠落・形式不正・不一致ならキャッシュにもネットワークにも触れずに終了する。
  これはローカル編集や古い写しの取り残しへの多層防御であり、悪意ある改ざんの
  主たる関門は `actions/aislop-bootstrap-verify` である（issue #52）。
- 取得と実行: `check-aislop.mjs`（`test` のときは
  `check-aislop.test.mjs` も）を
  `raw.githubusercontent.com/j5ik2o/ci/<ref>/aislop/` から取り寄せ、pin の
  SHA-256 と照合してから子プロセスで実行する。HTTP 429・5xx と許可リストの
  一時的なネットワーク・タイムアウト・本文読み取り例外のみ、`verify-bootstrap.mjs`
  と同一方針で最大 5 回（タイムアウト系は `AbortError` を含め最大 1 回）、
  固定バックオフ（2 秒・4 秒・8 秒・16 秒・30 秒、合計 60 秒、`Retry-After`
  非解釈）で再試行する。
  待機時間が全体予算の残り以上になる場合は待機せず即失敗し、他の非 200 応答・
  空の本文・不正応答・リダイレクト・ハッシュ不一致は再試行せず即失敗とする。
- キャッシュ: 取得したファイルは利用者ごとのキャッシュ
  （既定 `~/.cache/aislop-check/<ref>/`、`XDG_CACHE_HOME` があればその配下、
  `AISLOP_CHECK_CACHE_DIR` で変更可）へ置く。リポジトリの中に置くと
  取り寄せたファイルが aislop のスキャン対象に入るため、絶対パスへ解決した
  うえでリポジトリ内なら書き込みの前に失敗する。キャッシュは ref ごとに
  分かれ、使う前に必ずハッシュで照合するので複数のリポジトリで共有できる。
  書き込みはプロセスごとの一時ファイルから rename で原子的に行い、並行する
  `check` と `test` が書き込み途中のファイルを読まない（issue #21）。
  `npm ci` が丸ごと消す `node_modules` の外に置くのは、検証済みのキャッシュを
  毎回捨てないためでもある。
- 制限時間: 起動役全体は 660 秒（`AISLOP_CHECK_RUN_TIMEOUT_MS` で変更可）で、
  開始からの予算に取得の時間も含む。取得1回は 60 秒と残り予算の小さい方で
  頭打ちにし、残りが無ければ取得も子の起動もしない（issue #25）。子には
  残り時間だけを渡す。
- プロセスツリー: 子は専用のプロセスグループで起動する。超過時はグループへ
  SIGTERM を送り、猶予（既定10秒）の後に SIGKILL する。猶予は検査側の3秒より
  長く取り、検査が scan のグループを終わらせる前に起動役が検査を殺さない
  ようにする（issue #20）。強制終了の予約は、直接の子が先に終わっても解除
  しない（issue #24）。起動役が SIGTERM / SIGINT を受けたら同じ信号を子の
  グループへ転送し、全体タイマーを解除してから子の後始末を待つ。転送後の
  再送はしない（issue #23）。Windows にはプロセスグループが無いため、直接の
  子だけを終了する。
- 行数の上限: aislop の `complexity/file-too-large` はコメントを含む物理行を
  数え、上限400行・440行を超えると指摘する。呼び出し側は1ファイルを写す契約
  なので補助モジュールへ分けられない。そのため設計の理由をこの節へ移し、
  写しの本体は400行以下に保つ。

## Running the tests in this repository

```
node --test aislop/check-aislop.test.mjs
node --test aislop/bootstrap.test.mjs
node --test aislop/verify-bootstrap.test.mjs
```

The fixture accepted list is used by default. To run the same tests the
way a caller does, set `AISLOP_CHECK_ROOT`, `AISLOP_CHECK_ACCEPTED`, and
`AISLOP_CHECK_CLI` to the caller's values (the bootstrap does this).
