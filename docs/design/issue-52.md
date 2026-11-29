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

## 調べた実態（2026-11-29）

pin を持つ呼び出し側は20リポジトリある。

| リポジトリ | pin.ref | pin の `bootstrap.mjs` | 写しの一致 | CI からの呼び方 |
|---|---|---|---|---|
| takt-dash | v6 | あり | 一致 | `.github/workflows/ci.yml:86` で `node scripts/aislop-check-bootstrap.mjs check` |
| cqrs-es-example-kotlin | v7 | あり | 一致 | `npm run check:aislop` と `test:aislop` |
| event-store-adapter-js | v6 | **無い** | 一致 | `pnpm run check:aislop` と `test:aislop` |
| cqrs-es-example-js | v6 | あり | 一致 | `pnpm run check:aislop` と `test:aislop` |
| ddd-principles | v6 | あり | 一致 | `wiki.yml:210` の `npm run ci` の連鎖の中 |
| modern-ddd-book | v6 | あり | 一致 | workflow に直接の呼び出しは無い。`scripts/verify.sh` 経由と見られる（未確認） |
| pekko-persistence-dynamodb | v3 | **無い** | 一致 | workflow に呼び出しが見つからない（未確認） |
| ほかの13（cqrs-es-example-rs・-go・-java・-scala、event-store-adapter・-rs・-go・-java・-scala・-kotlin、pekko-cqrs-es-example、fraktor-ng-rs、dotfiles） | v6 | あり | 一致 | `npm run check:aislop`（多くは `test:aislop` も） |

「写しの一致」は、写しの SHA-256 が pin.ref の時点の `aislop/bootstrap.mjs` と一致することを指す。v3 は `04f58b16…`、v6 は `58a6946d…`、v7 は `dea8c8ec…` である。いま壊れている写しは無い。
`aislop/README.md` の pin の例にも `bootstrap.mjs` のキーが無い。キーが無い2件は、この例に従った結果と見られる。

## 何と照らすか

案の良し悪しは、照らす場所よりも、比べる相手で決まる。

- **同じリポジトリの pin と比べる場合。** 写しと pin の `files["bootstrap.mjs"]` を同じ PR で変えると、照合は緑になる。使い捨ての takt-dash の clone で確かめた（下の (a) の1行で、写しと pin を両方変えて終了コード 0）。差分は「写しと pin のハッシュが変わった」になる。これは正当な版上げと同じ形なので、レビューで見分けにくい。
- **pin.ref の時点の j5ik2o/ci の正本と比べる場合。** 正本は `https://raw.githubusercontent.com/j5ik2o/ci/<pin.ref>/aislop/bootstrap.mjs` にある。写しを変えたら、pin を何に書き換えても赤になる。緑に戻すには、pin.ref を j5ik2o/ci に実在する別のタグへ変え、写しをそのタグの正本と同じにするしかない。つまり、写しはいつも j5ik2o/ci でレビュー済みのどれかの版になる。

そこで、どの案でも「pin.ref の正本と比べる」を基準にする。pin の `files["bootstrap.mjs"]` も同じ正本と一致することを求め、pin に書いてある値を正しく保つ。

pin.ref は `aislop-check-v<数>` の形のタグに限る。理由は2つある。
- `main` などの枝は動くので、照らす相手が定まらない。
- コミットの SHA は、フォークのコミットでも `raw.githubusercontent.com/j5ik2o/ci/<sha>/` から読める恐れがある。

いまの20件はどれもタグを使っているので、この制限で落ちる所は無い。

## 置く場所の候補

| 観点 | (a) 呼び出し側の CI の1行 | (b) 共有のアクション（照合だけのステップ）**推し** | (b2) 照合して実行まで包むアクションか reusable workflow | (c) 正本の `check-aislop.mjs` の側で写しを照らす |
|---|---|---|---|---|
| 写しと pin を同じ PR で変えたら | pin と比べる1行なら**緑**（実測）。正本と比べる1行にすると、curl・shasum・jq を並べた長い1行になる | **赤**（pin.ref の正本と比べる。実測） | 赤 | 写しが検査を呼ばなくすれば外せるので、**守りにならない** |
| 呼び出し側の手間（20件） | 各 ci.yml に照合の中身を写す。直しのたびに20か所へ写し直す | 各 workflow に `uses:` の1ステップを足す。照合の中身は j5ik2o/ci の1か所にある | 既存の `run:` を `uses:` へ置き換える。reusable workflow ならジョブを丸ごと置き換える | 呼び出し側の変更は無い |
| 既存の呼び出しの形 | 壊さない | 壊さない。`npm run`・`pnpm run`・`node` 直呼び・`npm run ci` の連鎖が、どれもそのまま残る | 壊す。npm と pnpm の違いや、ジョブごとの前準備（clippy の暖機、golangci-lint、mise など）が包みに合わない | 壊さない |
| 手元（`npm run check:aislop`） | 効かない | 効かない（下の「手元で流すとき」） | 効かない | 効く。ただし偶然の書き換えしか拾えない |
| pin の JSON の読み方 | jq が要る。手元の jq は mise の shim で、信頼していない clone では動かなかった（実測）。runner の jq に頼ることになる | node で読む。node は検査そのものに要るので、もう入っている | node | node |

(c) は守りにならない。写しが、照らしてくれる正本を取り寄せて呼ぶ構造だからである。ただし、手元での偶然の書き換え（エージェントが行数を減らそうと写しを縮める、など）は拾える。今回は入れず、必要になったら別の issue にする。

## 推し：(b) 照合だけの共有アクション

### j5ik2o/ci で変える所

| ファイル | 変更 |
|---|---|
| `actions/aislop-bootstrap-verify/action.yml`（新規） | composite アクション。入力は `working-directory`（既定 `.`）の1つ。ステップは1つで、形は下のとおり。composite アクションには `INPUT_*` の環境変数が自動では入らないので、`env:` で入力を明示して渡す。`$GITHUB_ACTION_PATH/../../` で同じタグの j5ik2o/ci を指す形と、入力を `env:` で渡す形は、`actions/review-thread-resolution/action.yml:66-80` と同じである。node は呼び出し側の `actions/setup-node` のものを使い、アクションでは入れない。 |
| `aislop/verify-bootstrap.mjs`（新規） | 照合の本体。下の「照合の決まり」を実装する。テストから呼べるよう、取得の部分を差し替えられる関数（例：`verifyBootstrapCopy({ root, fetchCanonical })`）を export し、CLI はそれを `fetch` で呼ぶ。 |
| `aislop/verify-bootstrap.test.mjs`（新規） | 下の「テストの観点」。`fetchCanonical` を差し替え、ネットワーク無しで走らせる。 |
| `scripts/validate-workflows.sh` の22行目の後 | `node --test --test-reporter=spec aislop/verify-bootstrap.test.mjs` を足す。いまの Validate では aislop のテストが1つも走っていない（22行目は takt-review-wrapper だけ）。足さないと、新しいテストの赤が CI に出ない。既存の `aislop/*.test.mjs` を Validate に入れるかは、この issue の外とする。 |
| `.github/workflows/validate.yml` | アクション自体を、`uses: ./actions/aislop-bootstrap-verify` でフィクスチャ（`tests/fixtures/aislop-caller/`：v7 の正本と同じ写しと、`ref: aislop-check-v7` の pin）に向けて流すステップを足す。赤の場合も、写しを1行変えたフィクスチャに `continue-on-error: true` で流し、`steps.<id>.outcome == 'failure'` を確かめる。 |
| `aislop/README.md` | (1) 「How a caller repository adopts this」の4の pin の例に `bootstrap.mjs` のキーを足す。(2) 5に、写しを呼ぶ最初のステップの前へ `uses:` の1ステップを置くことを足す。(3) 写しの照合の節を足す（何と照らすか、ref はタグに限ること、手元には効かないこと）。(4) Versioning の節に、照合を使う呼び出し側では ref にコミットを書けないことを足す。`aislop/bootstrap.mjs` の頭の注釈の「タグ（またはコミット）」は、写しを変えないために今回は残す。#476 で写しを作り直すときに直す。 |

`actions/aislop-bootstrap-verify/action.yml` のステップの形：

```yaml
runs:
  using: composite
  steps:
    - shell: bash
      env:
        INPUT_WORKING_DIRECTORY: ${{ inputs.working-directory }}
      run: node "$GITHUB_ACTION_PATH/../../aislop/verify-bootstrap.mjs" "$INPUT_WORKING_DIRECTORY"
```

`aislop/bootstrap.mjs` は変えない。今の写し（v3・v6・v7）は、そのまま照合を通る。

### 照合の決まり（`aislop/verify-bootstrap.mjs`）

上から順に確かめ、1つでも外れたら理由を出して終了コード 1 で終える。

1. `<root>/scripts/aislop-check-pin.json` を読み、JSON として解く。無い、または壊れていたら赤。
2. `pin.ref` が `^aislop-check-v[1-9][0-9]*$` に合わなければ赤。
3. `pin.files["bootstrap.mjs"]` が64桁の16進数でなければ赤（キーが無い場合も含む）。
4. `<root>/scripts/aislop-check-bootstrap.mjs` を読み、SHA-256 を取る。無ければ赤。
5. `https://raw.githubusercontent.com/j5ik2o/ci/<pin.ref>/aislop/bootstrap.mjs` を取得し、SHA-256 を取る。制限時間は60秒（`bootstrap.mjs` の `FETCH_TIMEOUT_MS` と同じ）。取得の失敗（HTTP 404 を含む）は赤。キャッシュは持たない。照合の基準を毎回 j5ik2o/ci から取り直すためである。キャッシュを持つと、そのキャッシュの中身を何と照らすかが問題になる。pin は同じ PR で変えられるので、基準にならない。
6. 写しのハッシュが正本と違えば赤。
7. pin の値が正本と違えば赤。
8. どれも通れば、ref と正本のハッシュを1行出して終了コード 0。

ハッシュは node の `crypto` で取る。`shasum` と `sha256sum` の違いや jq の有無に左右されない。

### 新しいタグ

実装の PR（アクション・照合・テスト・README を入れる PR）のマージのコミットに `aislop-check-v8` を置く。この文書だけの PR のマージには置かない。README の決まりどおり、タグは動かさない。呼び出し側は `uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8` と書く。

アクションのタグと pin.ref は別々に動く。アクションは自分と同じ版の正本ではなく、pin.ref の正本と比べる。そのため、v6 の呼び出し側も pin を変えずにこのアクションを使える。アクションを直す必要が出たら `aislop-check-v9` 以降を置き、呼び出し側は `uses:` の行だけを上げる。

### 呼び出し側の変え方

写しを呼ぶ最初のステップの前に、次の1ステップを足す。`actions/checkout` と `actions/setup-node` の後に置く。

```yaml
      - uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8
```

takt-dash の例（`.github/workflows/ci.yml:85-86`）：

```yaml
      - run: npm ci
      - uses: j5ik2o/ci/actions/aislop-bootstrap-verify@aislop-check-v8
      - run: node scripts/aislop-check-bootstrap.mjs check
```

- `check:aislop` と `test:aislop` を続けて呼ぶリポジトリは、前に1つ置けばよい。どちらも同じ写しを呼ぶからである。
- ddd-principles は `wiki.yml:210` の `npm run ci` の前に置く。
- event-store-adapter-js と pekko-persistence-dynamodb は、pin に `bootstrap.mjs` のキーを足す。値は v6 なら `58a6946d3eb48733e8e2536ef0c5b9a91545c5fac5dd5a87114cc982b49c4ae5`、v3 なら `04f58b167f7b94066f7afe294cd0289f160efa5a768818ef1aa343ab26ab54e5`。足さないと照合が赤になる。
- modern-ddd-book と pekko-persistence-dynamodb は、CI のどこから写しを呼ぶかを配るときに確かめる。CI から呼んでいなければ、照合を置く所が無い。その旨を呼び出し側の PR に書く。
- package.json の `check:aislop` と `test:aislop` は変えない。

### 戻し方

- 呼び出し側：足した1ステップを消す PR を出す（差し戻しの revert でよい）。pin のキーは残してよい。照合が無ければ、誰も読まないからである。
- j5ik2o/ci：タグは動かさない。照合の誤りは新しいタグで直し、呼び出し側が `uses:` を上げる。
- 照合が誤って赤になったときは、raw.githubusercontent.com の障害か、pin.ref の誤りのどちらかである。
- raw.githubusercontent.com への依存は、照合と写しで同じではない。照合は、毎回 `bootstrap.mjs` を取得する。写しは、同じホストから `check-aislop.mjs`（test では `check-aislop.test.mjs` も）を取得するが、照合済みのキャッシュ（`~/.cache/aislop-check/<ref>/`）があれば取得しない。
  - GitHub ホストの runner はジョブごとにホームが空なので、写しも毎回取得する。この場合、依存は増えない。
  - 呼び出し側が `actions/cache` などでキャッシュを持ち越している場合は、照合だけが新しく raw を要る。その呼び出し側では、raw の障害のときに、前は通った CI が照合で赤になる。
- raw の障害で赤になったら、ジョブを再実行する。障害を理由に照合のステップを外すことはしない。外すなら、上の「呼び出し側」の戻し方として PR で行う。

### 残る穴（隠さずに書く）

- 呼び出し側の PR で `uses:` のステップを消せば、照合は外れる。ただし workflow の差分として見える。写しの1行の変更よりは、ずっと見つけやすい。
- package.json の `check:aislop` を書き換えて写しを呼ばなくすることも、同じく差分として見える。照合はこの穴を塞がない。
- pin.ref を別の実在するタグへ変えれば通る。ただし写しは、そのタグの正本と同じでなければならない。
- 見張りを強めたいときは、`.github/workflows/` と `scripts/aislop-check-*` に CODEOWNERS を付けるか、takt-review の対象にする。これは呼び出し側ごとの判断で、この issue の外とする。

### 手元で流すとき

`npm run check:aislop` には効かない。手元のリポジトリの中に置く照合は、写しと同じく同じ PR で外せるからである。関門は CI に置く。手元で写しを偶然変えても、push した後の CI で赤になる。

手元で同じ判定を見たいときは、j5ik2o/ci を clone して `node aislop/verify-bootstrap.mjs <呼び出し側のルート>` を流す。アクションと同じ判定が出る。

## テストの観点（red を先に書くため）

`aislop/verify-bootstrap.test.mjs` で `verifyBootstrapCopy` を直に呼ぶ。正本は、テストの中で用意したバイト列を `fetchCanonical` で返す。各ケースは一時ディレクトリに `scripts/aislop-check-bootstrap.mjs` と `scripts/aislop-check-pin.json` を作って流す。

| ケース | 期待 |
|---|---|
| 写しも pin も正本と一致 | 緑（0） |
| 写しに1行足す | 赤。理由に「写しが正本と違う」と、両方のハッシュが出る |
| 写しを1行足し、pin の `bootstrap.mjs` も写しのハッシュへ変える（同じ PR で両方） | **赤**（写しが正本と違う）。この設計の要なので必ず入れる |
| pin の `bootstrap.mjs` だけを変える | 赤（pin が正本と違う） |
| pin に `bootstrap.mjs` のキーが無い | 赤（event-store-adapter-js と pekko-persistence-dynamodb の今の形） |
| pin の `bootstrap.mjs` が64桁の16進数でない | 赤 |
| 写しが無い | 赤 |
| pin が無い | 赤 |
| pin が JSON として壊れている | 赤 |
| pin に `ref` が無いか、文字列でない | 赤 |
| `ref` が `main`・40桁の SHA・`aislop-check-v0` | 赤（タグの形でない） |
| `ref` を上げたが写しが古い版のまま（`ref: aislop-check-v7`、写しは v6） | 赤 |
| 正本の取得が失敗する（`fetchCanonical` が投げる、HTTP 404 にあたる） | 赤 |
| 写しの改行コードを CRLF にする | 赤（バイトで比べるため） |

手元の呼び方とアクションの呼び方：
- CLI の `node aislop/verify-bootstrap.mjs <root>` を子プロセスで流し、緑のケースで 0、写しを1行変えたケースで 1 になることを確かめる。これはネットワークが要るので、いまの aislop のテストと同じく、取得できないときは skip とする。
- アクション自体の緑と赤は、上の `validate.yml` のステップで確かめる。
- `npm run check:aislop` の手元の振る舞いは変えない。この PR では、手元の写しの改ざんを拾わない。これは設計どおりで、テストでは確かめない。

試作での確認（コードは入れていない）：takt-dash の origin/main の使い捨ての clone に、照合の決まりの試作を流した。そのままで 0。写しの1行、写しと pin の両方、pin の値、pin のキー、写しが無い、pin が無い、壊れた JSON、ref が v7 で写しが v6、`ref: main`、実在しないタグ、のどれも 1 になった。pin と比べるだけの (a) の1行は、写しと pin の両方を変えると 0 になった。

## 配り方と #476 の扱い

[takt-dash#476](https://github.com/j5ik2o/takt-dash/issues/476) は、写し（v6 で510行）が aislop 0.22.2 の `complexity/file-too-large`（400行）に当たる件である。直すには `aislop/bootstrap.mjs` 自体を小さくし、新しいタグで配って全リポジトリで写し直す。

順序は次のとおりとし、#52 を #476 待ちにしない。

1. j5ik2o/ci：この設計に沿った実装の PR（アクション・照合・テスト・README）をマージし、そのマージのコミットに `aislop-check-v8` を置く。
2. 呼び出し側20件：1ステップを足す PR を出す。2件は pin のキーも足す。写しにも pin.ref にも触らないので、aislop 0.22.2 の上げの直後でも衝突しない。
3. #476：`aislop/bootstrap.mjs` を小さくして `aislop-check-v9` 以降で配る。呼び出し側の PR では、写しと pin（ref とハッシュ）を変え、受け入れのエントリを消す。照合のステップはそのまま効く。pin.ref の正本と比べるので、写しの中身に依存しないからである。

まとめられるかどうか：
- 2 と 3 を1つの PR にすれば、呼び出し側の PR は20本減る。
- ただし、#476 の設計とタグができるまで、重い #52 の直しが止まる。
- そのため、2 は先に配る。2 を始める時点で #476 のタグが既にあれば、そのリポジトリでは2つを1つの PR にまとめてよい。
