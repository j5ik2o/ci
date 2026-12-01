# 項目899 手元準備と検証（ESA release gate properties と隔離 caller）

2026-12-01 JST。j5ik2o/ci の隔離作業ツリーで作成した。push、PR 作成、GitHub Actions の起動、保護変更、タグ作成、公開は行っていない。元の枝 `j5ik2o/esa-shared-release-split` とその作業ツリーは変更していない。

## 対象と固定

|項目|値|
|---|---|
|基点（親）|`0490c82926e21df562bad1a05160a4c107522196`|
|設計892 SHA-256|`a4f653eb6d4385ba8b9276ff3f484374cbeb153d3a9b3d2a7a36cb4a4cca2995`|
|検証記録 SHA-256|`d03c6642e58a2de5867dbda9635af40624dc2e174941c3480b990e165fda56f9`|
|製品コード `scripts/esa-release-gate/gate.py`|blob `9012323eea7a6cb56e05cee288e038ff1fc2dc48`、SHA-256 `3a29d286c2965922ab122408abe34e644580f7449dd4a44c2f0a6297ab147ca8`|
|固定試験一式 `tests/esa-release-gate`|tree `a9725e3465b3fa36178df027882e73350c3f2aa3`|
|`tests/esa-release-gate/pins.json`|blob `620330523a9b01b8217d21b0018989d931c3205d`、SHA-256 `d2d1f11a0896ef303e6f311b570b87e5d4ca86b47c0ce28a5fa572e2a58162ce`|

6言語の固定版は `pins.json` のとおり。

|言語|固定コミット|
|---|---|
|rs|`a6a03cb7eb64cc9627d18dfeda133f3ec84ba1c5`|
|js|`f39e94ee8357c3775353328bd28f25aab71525b1`|
|java|`e542baa23a351309b7130c40089ae50e7c4dd5a4`|
|kotlin|`3b20372142674e82f4feb7b37630148982cc223b`|
|scala|`5764f7e40b072328d0ab7ae101627e623a8a0da1`|
|go|`c896bcd0c90ca6dd7f334c7fd8d3d5f9d3df1952`|

## 準備したもの

### 読み取り専用チェック

`.github/workflows/esa-release-gate-properties.yml` を追加した。ジョブ名は `ESA release gate properties`。`pull_request` と `main` への `push` で発行し、パスフィルタも条件付き skip も置いていない。試験が失敗すればステップが失敗し、ジョブも失敗する。

|項目|内容|
|---|---|
|権限|`contents: read` のみ|
|秘密・環境・OIDC|使わない。`secrets`、`environment`、`id-token: write` は無い|
|書込み|タグ、公開、GitHub Release、保護の変更は無い|
|依存|Python 3.11、`hypothesis==6.170.17`、`PyYAML==6.0.3`|
|固定参照|`actions/checkout@v6`、`actions/setup-python@v5`|
|実行する試験|既存の `tests/esa-release-gate` のみ。製品コードと固定試験は変更しない|

ステップは次の順に流れる。

1. 6言語の固定版を `fetch-pins.py` で取得する。`GH_TOKEN` はこのステップだけに置く。
2. 固定版の関門、PBT、合成応答、Go proxy、crates.io / npm / Central の既存試験を流す。
3. 共有入口の関門、PBT、収集器、ワークフロー形の試験を `fixture_adapter.py` 経由で流す。`ESA_TEST_TARGET=shared` と `ESA_SHARED_ADAPTER` を使う。

### 隔離 caller とテスト専用 workflow_call

`tests/fixtures/esa-release-gate-caller/` に、公開処理を持たない caller の案を置いた。ci の `.github/workflows/` には置いていないので、この時点では動かない。

|ファイル|役割|
|---|---|
|`.github/workflows/caller.yml`|外側の `pull_request`。テスト専用 workflow と集約ジョブを呼ぶ|
|`.github/workflows/synthetic-gate.yml`|テスト専用の `workflow_call`。`j5ik2o/ci` を `ci_ref` で checkout し、合成関門を流す|
|`scripts/synthetic_gate.py`|合成の `push` と偽の応答で製品の `collect` を呼ぶ|
|`scripts/aggregate.py`|ジョブ結果と業務 decision を別々に確認する|
|`scripts/test_caller.py`|集約と合成関門のオフライン試験|
|`fixtures/normal-skip.json`|正常実行で `skip` になる合成入力|
|`fixtures/reject-two-parents.json`|業務上の `reject` になる合成入力|

外側のイベントは `pull_request` のままにし、判定器へ渡すイベントは合成の `push` に分けた。`synthetic_gate.py` は `event=push`、`event_sha=<fixture の sha>`、`ci_ref=<checkout の HEAD>` を組み立て、`EvidenceReader` に偽の応答を渡す。`git rev-parse HEAD` が `ci_ref` と違えば実行エラーにする。

権限は両ワークフローとも `contents: read` のみ。秘密、公開用 environment、書込み権限、OIDC、タグ・公開ジョブへの接続は無い。

## 合成入力

`normal-skip.json` は rs の tag モードで、親と現在の版をともに `5.1.0` にした。`remote_tags` は空、親数は1、main 到達性は真、PR のページは空にした。`ci_head` と `event_commit` は実行時に合成する。結果は `skip` を期待する。

`reject-two-parents.json` は rs の tag モードで、親を `5.1.0`、現在を `5.3.0`、親数を2にした。結果は `reject` を期待する。どちらもネットワーク、レジストリ、タグ、PR を使わない。

## ローカル結果

|検査|コマンド|結果|
|---|---|---|
|ワークフローと既存スクリプト|`bash scripts/validate-workflows.sh`|182 tests、180 pass、2 skipped、0 fail。ルートの新ワークフローも YAML として通る|
|fixture のワークフロー|PyYAML の `BaseLoader` で解析|`caller.yml` は `gate` と `aggregate`、`synthetic-gate.yml` は `gate` を持つ|
|6言語の固定回帰|`ESA_PINNED_SOURCES=$T python3 -m unittest discover -s tests/esa-release-gate`|15 メソッド、2 skipped、OK|
|共有入口の回帰・PBT・形|`ESA_TEST_TARGET=shared ESA_SHARED_ADAPTER=... python3 -m unittest discover -s tests/esa-release-gate`|15 メソッド、5 skipped、OK|
|隔離 caller の集約と合成関門|`python3 -m unittest discover -s tests/fixtures/esa-release-gate-caller/scripts -p 'test_*.py'`|18 tests、OK|

固定回帰の 2 skipped は、共有入口専用の収集器試験とワークフロー形試験である。共有入口の 5 skipped は、固定版専用の Go proxy とレジストリ試験である。どちらも別の実行で通している。

### 成功・失敗・未実行の伝わり方

`aggregate.py` の試験で次の組を確認した。

|ジョブ結果|decision|期待|集約|業務分類|
|---|---|---|---|---|
|success|skip|skip|passed|skip（業務上の skip。ジョブの skip ではない）|
|success|reject|reject|passed|reject（業務上の拒否）|
|success|reject|skip|failed|reject（期待と違う拒否）|
|success|skip|reject|failed|skip（期待と違う skip）|
|skipped|なし|なし|failed|unexecuted（未実行）|
|failure または cancelled|なし|なし|failed|error（実行エラー）|
|success|なし|skip|failed|error（decision の欠落。skip にしない）|
|success|未知|skip|failed|error（未知の decision。reject にしない）|
|success|skip|なし|failed|skip（期待値の欠落。集約は失敗）|
|success|new-tag|new-tag|passed|write|

合成関門は `normal-skip.json` で `skip`、`reject-two-parents.json` で `reject` を返した。`ci_ref` の不一致と証拠の欠落は終了コード1になり、業務上の skip や reject にはならない。

## 承認後の実 PR で観測する事項

次はこの段階では決めない。実 PR の結果で記録する。

- 実際のチェック名、ワークフロー名、ジョブ名、app.id、発行元
- 成功、失敗、skip の conclusion
- `GH_TOKEN` が6つの公開リポジトリの contents を読めるか
- `workflow_call` の出力が呼出し元へ伝わるか
- 呼出しジョブが skipped になったときの `needs.<job>.result` と出力
- 必須チェックへの登録、bypass の範囲、`merge_group` を足すかどうか
- ランナー上での実行時間と、`hypothesis` の例数に対する 20 分の timeout の余裕

## チェック名と実行の対応を採る手順

保護担当が実 PR で流す。`REPO` は `j5ik2o/ci`、`PR` は実際の番号にする。結果が不明なときやアクセスが拒否されたときは「保護なし」と記録しない。

```bash
set -euo pipefail
T=$(mktemp -d) || exit 1
cd "${T:?}"
: "${REPO:?}" "${PR:?}"
gh api "repos/$REPO/pulls/$PR" > pull.json
head=$(jq -r '.head.sha' pull.json)
merge=$(jq -r '.merge_commit_sha // empty' pull.json)
printf '%s\n' "$head" "$merge" | awk 'NF' | sort -u > shas
while IFS= read -r sha; do
  echo "== $sha check-runs =="
  gh api --paginate "repos/$REPO/commits/$sha/check-runs?per_page=100" \
    --jq '.check_runs[] | [.name,.app.slug,.app.id,.conclusion,.details_url]'
  echo "== $sha statuses =="
  gh api --paginate "repos/$REPO/commits/$sha/statuses?per_page=100" \
    --jq '.[] | [.context,.state,.target_url]'
done < shas
for run in $(gh api --paginate "repos/$REPO/actions/runs?event=pull_request&per_page=100" \
  --jq ".workflow_runs[] | select(.head_sha == \"$head\") | .id"); do
  gh api "repos/$REPO/actions/runs/$run" \
    --jq '[.id,.path,.event,.head_sha,.conclusion]'
  gh api --paginate "repos/$REPO/actions/runs/$run/jobs" \
    --jq '.jobs[] | [.id,.name,.status,.conclusion]'
done
```

PR head と GitHub のテストマージ SHA の両方を読み、check-run と status を Actions の run ID、workflow path、event、job に対応させる。再利用ワークフローのジョブは呼出し元の名前が付く場合があるので、名前だけで同一視しない。必須チェックは次の REST で再照合する。

```bash
gh api "repos/$REPO/branches/main/protection/required_status_checks"
gh api "repos/$REPO/rules/branches/main"
gh api "repos/$REPO/rulesets"
```

## 変更ファイル

|コミット|内容|
|---|---|
|`2abeaf63d02b627d00a73148a34aa136c39f86f7`|`.github/workflows/esa-release-gate-properties.yml` を追加|
|`acf588b7a6a45a75eca391401ce1dc97a899c382`|`tests/fixtures/esa-release-gate-caller/` の8ファイルを追加|
|本文書を含むコミット|この記録を追加|

## 実施しなかったこと

push、draft PR の作成、GitHub Actions の起動、保護の変更、タグの作成、公開を行っていない。製品コード、固定試験、既存の共有ワークフロー、既存の保護、他のリポジトリも変更していない。
