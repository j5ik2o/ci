# #52 設計：呼び出し側の写し bootstrap.mjs を、写しの外で正本と照らす

対象：[j5ik2o/ci#52](https://github.com/j5ik2o/ci/issues/52)。
この文書は設計だけを書く。コードとテストは別の PR で入れる。

## 何がまずいか

呼び出し側は `aislop/bootstrap.mjs` を `scripts/aislop-check-bootstrap.mjs` へ写して使う。写しを照らす所は、写しの中にも外にも無い。

- 写しが照らすのは、取り寄せる `check-aislop.mjs` と `check-aislop.test.mjs` の2つだけである（`aislop/bootstrap.mjs` の `fetchCanonicalFile`）。
- `scripts/aislop-check-pin.json` の `files["bootstrap.mjs"]` を読むコードは、どこにも無い。
- そのため、写しに1行足しても `check:aislop` は通る。写しの中の照合の6行を消しても通る（#52 のコメントの再現）。

元帥の決め（2026-11-29）は次のとおり。
- 「守りを素通りする」ので重い。
- 直しは小さくする。
- 照合は写しの外に置く。写しの中で自分を確かめても、写しを変えれば外せるからである。

## 調べた実態（2026-11-29、各リポジトリの main の先端）

pin を持つ呼び出し側は20リポジトリある。

| リポジトリ | pin.ref | pin の `bootstrap.mjs` | 写しの一致 | CI からの呼び方 |
|---|---|---|---|---|
| takt-dash | v6 | あり | 一致 | `.github/workflows/ci.yml:86` で `node scripts/aislop-check-bootstrap.mjs check` |
| cqrs-es-example-kotlin | v7 | あり | 一致 | `npm run check:aislop` と `test:aislop` |
| event-store-adapter-js | v6 | **無い** | 一致 | `pnpm run check:aislop` と `test:aislop` |
| cqrs-es-example-js | v6 | あり | 一致 | `pnpm run check:aislop` と `test:aislop` |
| ddd-principles | v6 | あり | 一致 | `wiki.yml:210` の `npm run ci` の連鎖の中 |
| modern-ddd-book | v6 | あり | 一致 | `verify.yml:114` が `scripts/verify.sh` を流し、その中の `scripts/verify.d/190-aislop.sh` が写しを呼ぶ。`pr-ci-checks.yml:151` が `verify.yml` を呼ぶ |
| pekko-persistence-dynamodb | v6 | あり | 一致 | どの workflow も写しを呼ばない。aislop は `.takt/workflows/ppd-*.yaml` から手元で流れる。`check:aislop` を CI の必須に入れる PR が別に進んでいる |
| ほかの13（cqrs-es-example-rs・-go・-java・-scala、event-store-adapter・-rs・-go・-java・-scala・-kotlin、pekko-cqrs-es-example、fraktor-ng-rs、dotfiles） | v6 | あり | 一致 | `npm run check:aislop`（多くは `test:aislop` も） |

- 「写しの一致」は、写しの SHA-256 が pin.ref のタグの時点の `aislop/bootstrap.mjs` と一致することを指す。v6 は `58a6946d…`（19件）、v7 は `dea8c8ec…`（1件）である。いま壊れている写しは無い。
- pin に `bootstrap.mjs` のキーが無いのは event-store-adapter-js の1件だけである。`aislop/README.md` の pin の例にこのキーが無いので、その例に従った結果と見られる。
- pekko-persistence-dynamodb は、同じリポジトリの定数 `PINNED_BOOTSTRAP_SHA256` と pin に写しを照らすテストを持つ（`tools/tests/test_aislop_adoption.py`）。これは下で退ける「同じリポジトリの値と比べる」形なので、同じ PR で両方を変えれば通る。

## 何と照らすか

案の良し悪しは、照らす場所よりも、比べる相手で決まる。

- **同じリポジトリの pin と比べる場合。** 写しと pin の `files["bootstrap.mjs"]` を同じ PR で変えると、照合は緑になる。使い捨ての takt-dash の clone で確かめた（下の (a) の1行で、写しと pin を両方変えて終了コード 0）。差分は「写しと pin のハッシュが変わった」になる。これは正当な版上げと同じ形なので、レビューで見分けにくい。
- **pin.ref のタグの時点の j5ik2o/ci の正本と比べる場合。** 写しを変えたら、pin を何に書き換えても赤になる。緑に戻すには、pin.ref を j5ik2o/ci に実在する別のタグへ変え、写しをそのタグの正本と同じにするしかない。

そこで、どの案でも「pin.ref のタグの正本と比べる」を基準にする。比べるのは写しだけではない。pin の `files` の3つのキー（`bootstrap.mjs`・`check-aislop.mjs`・`check-aislop.test.mjs`）も、すべて同じタグの正本と照らす。

3つとも照らす理由：写しは、キャッシュのファイルのハッシュが pin の値と同じなら、取り寄せずにキャッシュを使う（`aislop/bootstrap.mjs:219-223`）。pin の `check-aislop.mjs` の値だけを改ざんした検査のハッシュに変え、同じ PR でそのファイルをキャッシュへ前もって置けば、写しが正しくても改ざんした検査が流れる。3つとも正本と照らせば、この道は塞がる。

### 取得の URL は `refs/tags/` の形にする

正本は次の URL から取る。

```
https://raw.githubusercontent.com/j5ik2o/ci/refs/tags/<pin.ref>/aislop/<ファイル名>
```

裸の `<pin.ref>` の URL は使わない。raw.githubusercontent.com は、裸の名前を枝としても解決するからである。2026-11-29 に次のとおり確かめた。

| URL の ref の部分 | 結果 |
|---|---|
| `refs/tags/aislop-check-v6`、`refs/tags/aislop-check-v7` | 200 |
| `refs/heads/aislop-check-v7` | 404 |
| `aislop-check-canonical`（j5ik2o/ci に実在する枝） | 200 |
| `refs/tags/aislop-check-canonical` | 404 |

裸の形のままだと、push の権限を持つ者（PR の枝を push するエージェントを含む）が `aislop-check-v9` という名前の**枝**を作り、改ざんした bootstrap.mjs を置けば通ってしまう。`refs/tags/` の形なら、タグしか解決されない。

写しは今も裸の ref で `check-aislop.mjs` などを取る（`RAW_BASE/<ref>/aislop/...`）。同じ名前の枝とタグがあるとき、raw がどちらを返すかは確かめていない。ただし写しは、取ったファイルを pin のハッシュと照らす。pin の値はタグの正本と一致することを照合で確かめているので、枝から違う中身が返れば写しの側で赤になる。写しは変えずに済む。

### pin.ref の形の決まり

- `^aislop-check-v([1-9][0-9]*)$` に合うこと。これは名前の形の確かめで、タグに限る守りは上の `refs/tags/` の URL が担う。
- 版の数が下限（いまは **6**）以上であること。v1〜v5 へ下げると、キャッシュの置き場所が `node_modules/.aislop-check/` の版（v2・v3）や、#49・#51（エンジンが失敗したときの扱い）の直しが無い版の検査が流れるからである。下限は照合の側（j5ik2o/ci）の定数に置く。いまの20件は v6 以上なので、落ちる所は無い。#49・#51 の直しは v7 にしか無いので、呼び出し側が v7 以上へ上がったら、新しいタグで下限を 7 に上げる。
- コミットの SHA や `main` は書けない。`main` は動くので照らす相手が定まらない。SHA は、フォークにしか無いコミットが raw から読めるかを確かめていない。`refs/tags/` の URL ではどちらもそもそも解決されないので、この心配は塞がる。

## 置く場所の候補

| 観点 | (a) 呼び出し側の CI の1行 | (b) 共有のアクション（照合だけのステップ）**推し** | (b2) 照合して実行まで包むアクションか reusable workflow | (c) 正本の `check-aislop.mjs` の側で写しを照らす |
|---|---|---|---|---|
| 写しと pin を同じ PR で変えたら | pin と比べる1行なら**緑**（実測）。正本と比べる1行にすると、curl・shasum・jq を並べた長い1行になる | **赤**（タグの正本と比べる。照合の決まりの試作で実測。アクションとしては未実測） | 赤 | 写しが検査を呼ばなくすれば外せるので、**守りにならない** |
| 呼び出し側の手間（20件） | 各 ci.yml に照合の中身を写す。直しのたびに20か所へ写し直す | 各 workflow に `uses:` の1ステップを足す。照合の中身は j5ik2o/ci の1か所にある | 既存の `run:` を `uses:` へ置き換える。reusable workflow ならジョブを丸ごと置き換える | 呼び出し側の変更は無い |
| 既存の呼び出しの形 | 壊さない | 壊さない。`npm run`・`pnpm run`・`node` 直呼び・`npm run ci` の連鎖・`scripts/verify.sh` が、どれもそのまま残る | 壊す。npm と pnpm の違いや、ジョブごとの前準備（clippy の暖機、golangci-lint、mise など）が包みに合わない | 壊さない |
| 手元（`npm run check:aislop`） | 効かない | 効かない（下の「手元で流すとき」） | 効かない | 効く。ただし偶然の書き換えしか拾えない |
| pin の JSON の読み方 | jq が要る。runner の jq に頼ることになる（作業した手元では jq が mise の shim で、信頼していない clone では動かなかった。これはその環境に固有のこと） | node で読む。node は検査そのものに要るので、もう入っている | node | node |

(c) は守りにならない。写しが、照らしてくれる正本を取り寄せて呼ぶ構造だからである。ただし、手元での偶然の書き換え（エージェントが行数を減らそうと写しを縮める、など）は拾える。今回は入れず、必要になったら別の issue にする。

## 推し：(b) 照合だけの共有アクション

### j5ik2o/ci で変える所

| ファイル | 変更 |
|---|---|
| `actions/aislop-bootstrap-verify/action.yml`（新規） | composite アクション。**入力は持たない**。出力は `reason` の1つで、照合の CLI が `$GITHUB_OUTPUT` へ書く（`ok`・`copy-mismatch`・`pin-mismatch`・`fetch-failed`・`bad-pin`・`missing-file` など、赤の理由の種類）。照らすのは、いつも `$GITHUB_WORKSPACE/scripts/aislop-check-bootstrap.mjs` と `$GITHUB_WORKSPACE/scripts/aislop-check-pin.json` である。入力で照らす場所を変えられると、別のディレクトリに正しい写しと pin を置いて照合を通し、実際にはルートの写しを流す、ということができてしまう。`$GITHUB_ACTION_PATH/../../` で同じタグの j5ik2o/ci を指す形は、`actions/review-thread-resolution/action.yml:80` と同じである。node は呼び出し側の `actions/setup-node` のものを使い、アクションでは入れない。 |
| `aislop/verify-bootstrap.mjs`（新規） | 照合の本体。下の「照合の決まり」を実装する。テストから呼べるよう、`verifyBootstrapCopy({ root, fetchCanonical })` と、終了コードを返す `runCli({ root, fetchImpl })` を export する。ファイルの入口は `try { process.exit(await runCli(...)) } catch { process.exit(1) }` の形にし、思わぬ例外でも 0 にならないようにする。取得の先（ホスト）を環境変数や引数で差し替える口は作らない。workflow の `env:` で別のホストへ向けられてしまうからである。 |
| `aislop/verify-bootstrap.test.mjs`（新規） | 下の「テストの観点」。取得を差し替え、ネットワーク無しで走らせる。 |
| `scripts/validate-workflows.sh:23` | いまの `node --test --test-reporter=spec aislop/check-aislop.test.mjs aislop/bootstrap.test.mjs`（#57 で入った）に、`aislop/verify-bootstrap.test.mjs` を足す。 |
| `.github/workflows/validate.yml` | アクションを流すジョブを足す。j5ik2o/ci を `path: .shared-ci` へ checkout し、フィクスチャの呼び出し側（`tests/fixtures/aislop-caller/`：v7 の正本と同じ写しと、v7 の3つのハッシュを持つ pin）をワークスペースのルートの `scripts/` へ写してから、`uses: ./.shared-ci/actions/aislop-bootstrap-verify` で流す。`.shared-ci` へ checkout する形は `.github/workflows/review-thread-resolution.yml:110-118` と同じである。赤の場合も、写しを1行変えたフィクスチャに `continue-on-error: true` で流し、`steps.<id>.outcome == 'failure'` と、そのアクション自身の出力 `steps.<id>.outputs.reason == 'copy-mismatch'` の両方を確かめる。outcome だけでは、raw の障害で落ちても通ってしまうからである。別に CLI を流して理由を確かめる形は取らない。アクションが取得の障害で落ち、直後の CLI が取得に成功すると、両方が通ってしまうからである。 |
| `aislop/README.md` | (1) 「How a caller repository adopts this」の4の pin の例に `bootstrap.mjs` のキーを足す。(2) 5に、checkout と setup-node の直後へ `uses:` の1ステップを置くことを足す。(3) 写しの照合の節を足す（何と照らすか、ref はタグに限ることと下限、手元には効かないこと、下の「限り」）。(4) Versioning の節に、照合を使う呼び出し側では ref にコミットや枝を書けないことを足す。 |
| `aislop/bootstrap.mjs:15` の注釈 | 「タグ（またはコミット）」を「タグ」に直す。照合と食い違う案内を残さないためである。注釈だけの変更で、すでにある呼び出し側には響かない。呼び出し側は自分の pin.ref（v6・v7）の正本と比べるので、v8 の bootstrap.mjs が変わっても照合は通る。 |

`actions/aislop-bootstrap-verify/action.yml` の形：

```yaml
runs:
  using: composite
  steps:
    - shell: bash
      run: node "$GITHUB_ACTION_PATH/../../aislop/verify-bootstrap.mjs" "$GITHUB_WORKSPACE"
```

### 照合の決まり（`aislop/verify-bootstrap.mjs`）

上から順に確かめ、1つでも外れたら理由を出して終了コード 1 で終える。

1. `<root>/scripts/aislop-check-pin.json` と `<root>/scripts/aislop-check-bootstrap.mjs` が、シンボリックリンクでない普通のファイルとしてあること。無い、またはリンクなら赤。
2. pin を UTF-8 の JSON として解く。壊れていたら赤。先頭の BOM も赤とする（写しも `JSON.parse` で読むので、BOM 付きの pin は写しの側でも壊れる）。
3. `pin.ref` が上の「pin.ref の形の決まり」に合わなければ赤。空白や改行が混じるものも赤。
4. `pin.files` がオブジェクトでなければ赤（null・配列を含む）。キーは `bootstrap.mjs`・`check-aislop.mjs`・`check-aislop.test.mjs` のちょうど3つとし、欠けても余っても赤。各値は64桁の**小文字**の16進数とし、大文字は「小文字で書くこと」という理由を出して赤にする（写しはハッシュを小文字で比べるので、大文字の pin は写しの側でも合わない）。
5. 写しの SHA-256 を取る。
6. 3つのファイルを、それぞれ `https://raw.githubusercontent.com/j5ik2o/ci/refs/tags/<pin.ref>/aislop/<ファイル名>` から取得し、SHA-256 を取る。1回の取得の制限時間は60秒（`bootstrap.mjs` の `FETCH_TIMEOUT_MS` と同じ）。200 以外（404・429・5xx を含む）、制限時間の超過、ネットワークの失敗は、どれも赤。再試行はしない。キャッシュも持たない。照合の基準を毎回 j5ik2o/ci から取り直すためである。キャッシュを持つと、そのキャッシュの中身を何と照らすかが問題になる。pin は同じ PR で変えられるので、基準にならない。
7. 写しのハッシュが、正本の `bootstrap.mjs` と違えば赤。
8. pin の3つの値が、それぞれの正本と違えば赤。理由にはキーの名前と、両方のハッシュを出す。
9. どれも通れば、ref と3つの正本のハッシュを出して終了コード 0。

赤でも緑でも、`$GITHUB_OUTPUT` があればそこへ `reason=<種類>` を書く。テストとアクションの確かめで、赤の理由を文言ではなく種類で見分けるためである。

ハッシュは node の `crypto` で取る。`shasum` と `sha256sum` の違いや jq の有無に左右されない。

### 新しいタグ

実装の PR（アクション・照合・テスト・README を入れる PR）のマージのコミットに `aislop-check-v8` を置く。この文書だけの PR のマージには置かない。README の決まりどおり、タグは動かさない。呼び出し側は `uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8` と書く。

アクションのタグと pin.ref は別々に動く。アクションは自分と同じ版の正本ではなく、pin.ref のタグの正本と比べる。そのため、v6 の呼び出し側も pin を変えずにこのアクションを使える。アクションを直す必要が出たら `aislop-check-v9` 以降を置き、呼び出し側は `uses:` の行だけを上げる。

### 呼び出し側の変え方

`actions/checkout` と `actions/setup-node` の**直後**に、次の1ステップを置く。依存を入れるステップ（`npm ci`・`pnpm install`・`pip install`・mise の install など）と、リポジトリのコードを流すステップ（`make`・スクリプト）より前でなければならない。

```yaml
      - uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8
```

前に置く理由：依存を入れると、lifecycle script（`postinstall`・`prepare`、依存の install script を含む）が流れる。そうした script は、`$GITHUB_PATH` へ偽の `node` のあるディレクトリを足して、後のステップの node を乗っ取れる（GitHub Actions の一般的な振る舞い。ここでは試していない）。`$GITHUB_ENV` から `NODE_OPTIONS` を設定することは GitHub Actions が禁じているので、その道は無い。依存の install script によるものなら、lockfile の差分の中に隠れる。照合を前に置いても、照合の後に流れる依存のコードは止められない（下の「限り」）。

takt-dash の例（`.github/workflows/ci.yml:73-75` の `done` のジョブ）。`make done` や `pip install` より前に置く：

```yaml
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8
      - uses: actions/setup-python@v5
```

- 1つのジョブで `check:aislop` と `test:aislop` を続けて呼ぶリポジトリは、前に1つ置けばよい。どちらも同じ写しを呼ぶからである。
- matrix で写しを何度も呼ぶ呼び出し側は、照合を matrix の外の1つのジョブに置き、写しを呼ぶジョブを `needs:` でそれにつなぐ。1回の実行で取得が3回で済む。
- ddd-principles は `wiki.yml` の `npm ci --engine-strict`（187行）より前、setup-node の直後に置く。
- modern-ddd-book は `verify.yml` の setup-node（95-98行）の直後、mise と `npm ci`（106行）より前に置く。契約テスト `scripts/aislop-check.test.mjs` は verify.yml を固定していないので、壊れない見込みである（確かめていない）。
- pekko-persistence-dynamodb は、`check:aislop` を CI の必須に入れる PR で足されるジョブに置く。CI に照合が無いままだと、手元に効かないという限りが「どこにも効かない」になるからである。
- event-store-adapter-js は、pin に `bootstrap.mjs` のキー `58a6946d3eb48733e8e2536ef0c5b9a91545c5fac5dd5a87114cc982b49c4ae5` を足す。足さないと照合が赤になる。
- 照合のステップを持つジョブが、そのリポジトリの必須の判定（takt-dash なら `required-ci` の `needs`）につながっていることを、各 PR で確かめる。いま確かめたのは takt-dash だけである。
- package.json の `check:aislop` と `test:aislop` は変えない。

### 戻し方

- 呼び出し側：足した1ステップを消す PR を出す（差し戻しの revert でよい）。pin のキーは残してよい。照合が無ければ、誰も読まないからである。
- j5ik2o/ci：タグは動かさない。照合の誤りは新しいタグで直し、呼び出し側が `uses:` を上げる。
- 照合が誤って赤になったときは、raw.githubusercontent.com の障害か上限、または pin.ref の誤りである。
- raw.githubusercontent.com への依存は、照合と写しで同じではない。照合は、毎回3つのファイルを取得する。写しは、同じホストから `check-aislop.mjs`（test では `check-aislop.test.mjs` も）を取得するが、照合済みのキャッシュ（`~/.cache/aislop-check/<ref>/`）があれば取得しない。
  - GitHub ホストの runner はジョブごとにホームが空なので、写しも毎回取得する。この場合、増えるのは照合の取得の回数（3回）だけである。
  - 呼び出し側が `actions/cache` などでキャッシュを持ち越している場合は、照合だけが新しく raw を要る。その呼び出し側では、raw の障害のときに、前は通った CI が照合で赤になる。
  - 照合は認証なしで取得するので、共有の runner の IP で上限に当たると、赤が不定期に出るおそれがある。頻度は測っていない。赤が目立つようなら、別の issue で再試行か認証つきの取得を考える。
- raw の障害や上限で赤になったら、ジョブを再実行する。障害を理由に照合のステップを外すことはしない。外すなら、上の「呼び出し側」の戻し方として PR で行う。

## 限り（隠さずに書く）

### この設計で得られるのは「見つけやすさ」の差だけである

照合を外す差分を止める守りは、いまどこにも無い。

- 4つのリポジトリ（takt-dash、cqrs-es-example-js、event-store-adapter-rs、modern-ddd-book）を調べた。必須の承認レビューも、CODEOWNERS も無い。takt-dash の ruleset が求めるのは status check の2つ（`Check unresolved comments`、`takt-dash required CI`）だけである。
- 必須の判定をまとめるジョブは、呼び出し側自身の workflow にある（takt-dash の `ci.yml:195-216`）。照合のジョブを `needs` から外す変更も、同じ PR でできる。
- review-thread の関門が止めるのは、未解決のスレッドだけである。レビューが付いていないことでは止まらない。

そのため、照合を外す差分も、status check が緑ならマージできる。#52 の元の改ざん（写しの1行の変更）も差分としては見えていた。違いは、外すには写しの1行ではなく workflow の差分が要り、そのほうが見とがめやすい、ということだけである。

### この形では塞げない外し方

どれも呼び出し側の PR の差分として見えるが、上のとおり止める仕組みは無い。

- `uses:` のステップを消す。照合のジョブを必須の判定の `needs` から外す。
- ステップに `if: false` か `continue-on-error: true` を付ける。どちらも1行の差分である。
- `uses:` の ref を差し替える（`@main`・枝の名前・40桁の SHA）。タグから SHA への書き換えは、pinact や renovate がよく行う「固めの変更」と同じ形なので、見とがめにくい。fork のネットワークのコミットは親リポジトリの名前でも参照できる、という公知の振る舞い（imposter commit）を使えば、中身の違うアクションを指せる（ここでは試していない）。
- 写しを流すステップに `working-directory:` を付けるか、ジョブの `defaults.run.working-directory` を変えて、ルート以外の `scripts/` の写しを流す。照合が照らすのはルートの写しだけである。
- package.json の `check:aislop` を書き換えて、写しを呼ばなくする。
- 照合より前に、依存を入れるステップやリポジトリのコードを流すステップを置く（上の「前に置く理由」）。
- 照合の**後**に流れる依存のコード（`npm ci` の install script など）が、ワークスペースの写しや pin やキャッシュを書き換える。照合が保証するのは「checkout した時点の写しと pin が正本と同じ」ことまでで、その後に流れるコードは止められない。aislop の本体も同じく `node_modules` にあり、依存を入れた後は、依存のコードが写しを流す node ごと乗っ取れる。照合を写しの直前にもう一度置いても、`$GITHUB_PATH` で照合の node を差し替えられるので、守りにはならない。依存を入れた後の振る舞いは、下の「#52 の外の、同じ形の穴」と同じ扱いとする。
- pin.ref を、下限以上の別の実在するタグへ変える。ただし写しと pin の3つの値は、そのタグの正本と同じでなければならない。
- j5ik2o/ci の側で `aislop-check-*` のタグを動かす、またはマージしていないコミットに置く。j5ik2o/ci には rulesets が無く（`[]`）、main もブランチ保護されていない。タグを動かさない決まり（README の Versioning）は運用の決まりで、仕組みでは強制されていない。push の権限があれば、どちらもできる（試していない）。

### #52 の外の、同じ形の穴

- 写しが実際に流す aislop の本体は、呼び出し側の `node_modules/aislop/dist/cli.js` である（`aislop/bootstrap.mjs` の `AISLOP_CHECK_CLI`）。版は呼び出し側の lockfile で決まる。
- 受け入れの一覧 `scripts/aislop-accepted.json` も、呼び出し側が持つ。
- どちらも同じ PR で変えられる。#52 では扱わない。

### 元帥へ上げる案（中将の判断の外）

守りの仕組みとして、次のどれを足すかを元帥に決めてもらう。

1. **j5ik2o/ci のタグの保護。** rulesets で `aislop-check-*` のタグの作成・更新・削除を制限する。上の「タグを動かす、マージしていないコミットに置く」を塞ぐ。照合が基準にする正本そのものを守るので、効きが最も広い。
2. **呼び出し側の CODEOWNERS か必須の承認。** `.github/workflows/`・`scripts/aislop-check-*`・`package.json` の変更に、オーナーの承認を求める。照合を外す差分を、マージの前に人が見るようにする。20リポジトリそれぞれで設定が要る。
3. **レビュー役が workflow の差分を見る。** takt-review などに、照合のステップ・`needs`・`uses:` の ref の変更を指摘させる。仕組みとしては止めないが、見落としを減らす。

## 手元で流すとき

`npm run check:aislop` には効かない。手元のリポジトリの中に置く照合は、写しと同じく同じ PR で外せるからである。関門は CI に置く。手元で写しを偶然変えても、push した後の CI で赤になる。pekko-persistence-dynamodb のように CI に照合が無い所では、この言い分が成り立たないので、上の「呼び出し側の変え方」で CI に置く。

手元で同じ判定を見たいときは、j5ik2o/ci を clone して `node aislop/verify-bootstrap.mjs <呼び出し側のルート>` を流す。アクションと同じ判定が出る。

## テストの観点（red を先に書くため）

`aislop/verify-bootstrap.test.mjs` で `verifyBootstrapCopy` と `runCli` を直に呼ぶ。正本は、テストの中で用意したバイト列を返す取得に差し替える。各ケースは一時ディレクトリに `scripts/aislop-check-bootstrap.mjs` と `scripts/aislop-check-pin.json` を作って流す。

### 照合の決まり

| ケース | 期待 |
|---|---|
| 写しも pin の3つの値も正本と一致 | 緑（0） |
| 写しに1行足す | 赤。理由に「写しが正本と違う」と、両方のハッシュが出る |
| 写しを1行足し、pin の `bootstrap.mjs` も写しのハッシュへ変える（同じ PR で両方） | **赤**（写しが正本と違う）。この設計の要なので必ず入れる |
| pin の `bootstrap.mjs` だけを変える | 赤（pin の `bootstrap.mjs` が正本と違う） |
| pin の `check-aislop.mjs` だけを変える | 赤（キャッシュに置いた改ざんした検査の道を塞ぐ） |
| pin の `check-aislop.test.mjs` だけを変える | 赤 |
| pin に `bootstrap.mjs` のキーが無い | 赤（event-store-adapter-js の今の形） |
| pin に知らないキーがある | 赤 |
| pin の値が64桁の16進数でない | 赤 |
| pin の値が大文字の16進数 | 赤。理由に「小文字で書くこと」が出る |
| `files` が null・配列・文字列 | 赤 |
| 写しが無い | 赤 |
| 写しがシンボリックリンク | 赤 |
| pin が無い | 赤 |
| pin が JSON として壊れている | 赤 |
| pin の先頭に BOM がある | 赤 |
| pin に `ref` が無いか、文字列でない | 赤 |
| `ref` が `main`・40桁の SHA・`aislop-check-v0`・`aislop-check-canonical` | 赤（形が違う） |
| `ref` に空白や末尾の改行が混じる | 赤 |
| `ref` が下限より古い（`aislop-check-v5`） | 赤（版を下げても通らない） |
| `ref` を上げたが写しが古い版のまま（`ref: aislop-check-v7`、写しは v6） | 赤 |
| 写しの改行コードを CRLF にする | 赤（バイトで比べるため） |
| 取得に渡る URL | 3つとも `https://raw.githubusercontent.com/j5ik2o/ci/refs/tags/<ref>/aislop/<名前>` の形であること。枝の名前では解決されない形であることを、ここで確かめる（タグの形をした枝の名前は、取得を差し替えるテストでは表せないため） |

### 取得の既定の実装

`fetchImpl` に偽の `fetch` を渡して確かめる。

| ケース | 期待 |
|---|---|
| 404・429・500・503 | 赤。理由に URL と HTTP の状態が出る |
| 本文が空 | 赤（ハッシュが合わない） |
| ネットワークの例外 | 赤 |
| 制限時間を超えて返らない（制限時間を短くして流す） | 赤。待ち続けない |

### CLI の終了コード

- `runCli` が、取得の例外・思わぬ例外（Error でない値を投げる、を含む）で 1 を返すこと。
- CLI を子プロセスで流し、取得の前に決まるケース（pin が無い、ref の形が違う、写しが無い）で 1 になること。ネットワークは要らない。
- CLI を子プロセスで流し、緑のケースで 0、写しを1行変えたケースで 1 になること。これはネットワークが要るので、いまの aislop のテストと同じく、取得できないときは skip とする。

### アクション

- アクションの緑と赤は、上の `validate.yml` のジョブで確かめる（`uses: ./.shared-ci/...` の形）。赤は outcome と、そのアクション自身の出力 `reason` の両方で確かめる。
- 照合の決まりの各ケースで、`$GITHUB_OUTPUT` に書かれる `reason` の種類も確かめる。
- 20件が使う `uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8` の呼び方は、`aislop-check-v8` を置くまで流せない（`uses:` に式は書けず、タグの前には指す先が無い）。そのため、配る最初の1件（takt-dash）の PR で、この呼び方の緑を確かめてから、残りの19件へ配る。あわせてその PR で、写しを1行変えたコミットを一度 push して赤になることを確かめ、そのコミットは戻す。
- `npm run check:aislop` の手元の振る舞いは変えない。手元の写しの改ざんを拾わないのは設計どおりで、テストでは確かめない。

### 扱わないケース（理由）

- タグが動いた場合：基準のバイト列が実行ごとに変わりうるが、照合では見分けられない。タグの保護（「元帥へ上げる案」の1）で扱う。
- Windows の runner で `core.autocrlf` が効く場合：正しい写しでも CRLF になり赤になる。照合はバイトの一致を決まりとするので赤のままにする。Windows で aislop を流す呼び出し側があるかは調べていない。あれば、その呼び出し側が `.gitattributes` に `scripts/aislop-check-* -text` を書く。

## 試作での確認

試作のコードは PR に入れていない（この PR は文書だけ）。試作したのは「照合の決まり」だけで、composite アクションそのものは動かしていない。流したのは takt-dash の origin/main の使い捨ての clone の1件（v6）と、その clone の写しと pin を v7 にそろえた1件だけである。

- 決まりの試作（`refs/tags/` の URL、3つのキー、下限 6）：v6 のまま 0、v7 にそろえて 0。次のどれも 1 になった。写しと pin の `bootstrap.mjs` の両方の変更、pin の `check-aislop.mjs` の変更、pin の `check-aislop.test.mjs` の変更、`ref: aislop-check-canonical`、`ref: aislop-check-v5`、`files: null`、大文字の16進数、末尾に改行のある ref、知らないキー、BOM 付きの pin、シンボリックリンクの写し。
- その前の版の試作（裸の ref の URL、`bootstrap.mjs` のキーだけ）では、写しの1行、pin の値、pin のキーが無い、写しが無い、pin が無い、壊れた JSON、ref が v7 で写しが v6、`ref: main`、実在しないタグ、で 1 になった。
- pin と比べるだけの (a) の1行は、写しと pin の両方を変えると 0 になった。
- 試していないもの：CRLF、40桁の SHA と v0 の ref、制限時間の超過、composite アクションとしての実行、takt-dash 以外の呼び出し側。

## 配り方と #476 の扱い

[takt-dash#476](https://github.com/j5ik2o/takt-dash/issues/476) は、写し（v6 で510行）が aislop 0.22.2 の `complexity/file-too-large`（400行）に当たる件である。直すには `aislop/bootstrap.mjs` 自体を小さくし、新しいタグで配って全リポジトリで写し直す。

順序は次のとおりとし、#52 を #476 待ちにしない。

1. j5ik2o/ci：この設計に沿った実装の PR（アクション・照合・テスト・README・bootstrap.mjs の注釈）をマージし、そのマージのコミットに `aislop-check-v8` を置く。
2. takt-dash：1ステップを足す PR で、外からの `uses:` の呼び方の緑と赤を確かめる（上の「アクション」）。
3. 残りの呼び出し側：1ステップを足す PR を出す。event-store-adapter-js は pin のキーも足す。pekko-persistence-dynamodb は、`check:aislop` を CI の必須に入れる PR に合わせて置く。写しにも pin.ref にも触らないので、aislop 0.22.2 の上げの直後でも衝突しない。
4. #476：`aislop/bootstrap.mjs` を小さくして `aislop-check-v9` 以降で配る。呼び出し側の PR では、写しと pin（ref と3つのハッシュ）を変え、受け入れのエントリを消す。照合のステップはそのまま効く。pin.ref のタグの正本と比べるので、写しの中身に依存しないからである。

まとめられるかどうか：
- 3 と 4 を1つの PR にすれば、呼び出し側の PR は19本減る。
- ただし、#476 の設計とタグができるまで、重い #52 の直しが止まる。
- そのため、3 は先に配る。3 を始める時点で #476 のタグが既にあれば、そのリポジトリでは2つを1つの PR にまとめてよい。
