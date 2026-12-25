/**
 * 呼び出し側の写しの照合（aislop/verify-bootstrap.mjs、issue #52）のテスト。
 * 決まりは docs/design/issue-52.md の「照合の決まり」と「テストの観点」に従う。
 * bootstrap.test.mjs と同じく j5ik2o/ci の中だけで回し、呼び出し側へは配らない。
 *
 * 正本はテストの中で作るバイト列で、取得はすべて偽物へ差し替える。本物の
 * GitHub は呼ばない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const CLI_PATH = path.join(here, "verify-bootstrap.mjs");
const PRELOAD_URL = pathToFileURL(
  path.join(here, "fixtures", "verify-bootstrap-fake-fetch.mjs"),
).href;
const ACTION_DIR = path.join(repoRoot, "actions", "aislop-bootstrap-verify");
const CALLER_FIXTURE = path.join(repoRoot, "tests", "fixtures", "aislop-caller");

const NAMES = ["bootstrap.mjs", "check-aislop.mjs", "check-aislop.test.mjs"];
const REF = "aislop-check-v7";

// 静的な import にすると、本体が無いときにファイル全体が1件の読み込み失敗に
// まとまる。ケースごとの赤が見えるよう、各テストで読み込む。
const load = () => import("./verify-bootstrap.mjs");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const urlOf = (ref, name) =>
  `https://raw.githubusercontent.com/j5ik2o/ci/refs/tags/${ref}/aislop/${name}`;

const canonicalFor = (ref) =>
  Object.fromEntries(
    NAMES.map((name) => [
      name,
      Buffer.from(`// ${ref} の正本 ${name}\nexport const REF = "${ref}";\n`),
    ]),
  );

const pinFor = (ref, canonical = canonicalFor(ref)) => ({
  ref,
  files: Object.fromEntries(
    NAMES.map((name) => [name, sha256(canonical[name])]),
  ),
});

const withFile = (pin, name, value) => ({
  ...pin,
  files: { ...pin.files, [name]: value },
});

const appendLine = (bytes) =>
  Buffer.concat([bytes, Buffer.from("// tampered\n")]);

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "aislop-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const copyPath = (root) =>
  path.join(root, "scripts", "aislop-check-bootstrap.mjs");
const pinPath = (root) => path.join(root, "scripts", "aislop-check-pin.json");

/**
 * 呼び出し側のルートを作る。省いた写しと pin は ref の正本と一致する内容に
 * なる。null を渡すとそのファイルを置かない。pin は、オブジェクトなら JSON に
 * して、文字列と Buffer はそのまま書く。
 */
function makeCaller(t, { ref = REF, copy, pin } = {}) {
  const root = tempDir(t);
  mkdirSync(path.join(root, "scripts"));
  const copyBytes =
    copy === undefined ? canonicalFor(ref)["bootstrap.mjs"] : copy;
  const pinValue = pin === undefined ? pinFor(ref) : pin;
  if (copyBytes !== null) writeFileSync(copyPath(root), copyBytes);
  if (pinValue !== null) {
    const raw = typeof pinValue === "string" || Buffer.isBuffer(pinValue);
    writeFileSync(
      pinPath(root),
      raw ? pinValue : `${JSON.stringify(pinValue, null, 2)}\n`,
    );
  }
  return root;
}

/**
 * 偽の fetch。refs に挙げた版の正本を、設計の URL でだけ返す。intercept が
 * undefined 以外を返せば、それを応答にする。
 */
function fakeFetch({ refs = [REF], intercept } = {}) {
  const calls = [];
  const bodies = new Map(
    refs.flatMap((ref) =>
      NAMES.map((name) => [urlOf(ref, name), canonicalFor(ref)[name]]),
    ),
  );
  const fetchImpl = async (input, init) => {
    const url = String(input?.url ?? input);
    calls.push(url);
    const replaced = await intercept?.(url, init);
    if (replaced !== undefined) return replaced;
    return bodies.has(url)
      ? new Response(bodies.get(url), { status: 200 })
      : new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

/**
 * どの ref の URL にも、渡された正本を返す偽の fetch。ref の形の確かめが無い
 * 実装なら緑になる状況を作り、赤の原因を照合の側の決まりに絞る。
 */
function lenientFetch(canonical) {
  return fakeFetch({
    refs: [],
    intercept: (url) =>
      new Response(canonical[url.slice(url.lastIndexOf("/") + 1)], {
        status: 200,
      }),
  });
}

const reasonLines = (outputPath) =>
  readFileSync(outputPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("reason="));

/**
 * 環境変数、グローバルの fetch、標準出力と標準エラーを差し替えて body を流し、
 * 終わったら戻す。グローバルの fetch は、渡した fetchImpl を使わない実装が
 * 本物の GitHub を呼ばないように塞ぐ。値が undefined の環境変数は消す。
 */
async function isolated(env, body) {
  const savedEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const setEnv = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const savedFetch = globalThis.fetch;
  const leaked = [];
  const printed = [];
  const restoreStreams = [process.stdout, process.stderr].map((stream) => {
    const original = stream.write;
    stream.write = function write(chunk, ...rest) {
      // テストの報告は Buffer で流れるので、文字列だけを拾う。
      if (typeof chunk === "string") printed.push(chunk);
      return original.call(this, chunk, ...rest);
    };
    return () => {
      stream.write = original;
    };
  });
  setEnv(env);
  globalThis.fetch = async (input) => {
    leaked.push(String(input?.url ?? input));
    throw new Error("テストからは本物の取得をしない");
  };
  try {
    const value = await body();
    assert.deepEqual(leaked, [], "渡した fetchImpl ではない取得を呼んだ");
    return { value, log: printed.join("") };
  } finally {
    globalThis.fetch = savedFetch;
    for (const restore of restoreStreams) restore();
    setEnv(savedEnv);
  }
}

/** runCli を呼び、終了コードと、$GITHUB_OUTPUT の reason の行と、出力を返す。 */
async function run(t, root, fetchImpl, options = {}) {
  const outputPath = path.join(tempDir(t), "github-output");
  writeFileSync(outputPath, "");
  const { value: code, log } = await isolated(
    {
      GITHUB_OUTPUT: outputPath,
      AISLOP_VERIFY_ACTION_REPOSITORY: undefined,
      AISLOP_VERIFY_ACTION_REF: undefined,
    },
    async () => {
      const { runCli } = await load();
      return await runCli({
        root,
        fetchImpl,
        sleep: async () => {},
        ...options,
      });
    },
  );
  return { code, reasons: reasonLines(outputPath), log };
}

function assertResult(result, code, reason, label = "") {
  assert.deepEqual(
    { code: result.code, reasons: result.reasons },
    { code, reasons: [`reason=${reason}`] },
    `${label}\n${result.log}`,
  );
}

const assertGreen = (result, label) => assertResult(result, 0, "ok", label);
const assertRed = (result, reason, label) =>
  assertResult(result, 1, reason, label);

function assertPrints(result, ...expected) {
  for (const text of expected) {
    assert.ok(
      result.log.includes(text),
      `出力に ${text} が無い:\n${result.log}`,
    );
  }
}

/** 取得の前に決まる赤。取得が1回も走らないことも確かめる。 */
async function assertRedBeforeFetch(t, root, reason, label, canonical) {
  const fake = lenientFetch(canonical ?? canonicalFor(REF));
  const result = await run(t, root, fake.fetchImpl);
  assertRed(result, reason, label);
  assert.deepEqual(fake.calls, [], `${label}: 取得の前に赤にする`);
  return result;
}

describe("照合の緑（#52）", () => {
  for (const ref of ["aislop-check-v6", "aislop-check-v7"]) {
    it(`写しも pin の3つの値も正本と一致すれば緑で、ref と3つの正本のハッシュを出す（${ref}）`, async (t) => {
      const root = makeCaller(t, { ref });
      const result = await run(t, root, fakeFetch({ refs: [ref] }).fetchImpl);
      assertGreen(result);
      assertPrints(result, ref, ...Object.values(pinFor(ref).files));
    });
  }

  it("版は数として比べ、2桁の版（aislop-check-v10）は下限以上として通す", async (t) => {
    const ref = "aislop-check-v10";
    const root = makeCaller(t, { ref });
    assertGreen(await run(t, root, fakeFetch({ refs: [ref] }).fetchImpl));
  });

  it("取得に渡る URL は、3つとも refs/tags の形で、1回ずつである", async (t) => {
    const fake = fakeFetch();
    assertGreen(await run(t, makeCaller(t), fake.fetchImpl));
    assert.deepEqual(
      [...fake.calls].sort(),
      NAMES.map((name) => urlOf(REF, name)).sort(),
    );
  });
});

/**
 * verifyBootstrapCopy を、正本のバイト列を返す fetchCanonical で直に呼ぶ。
 * 設計が決めていない結果の形（返り値か例外か）には依存せず、そのまま記録する。
 */
async function verifyDirectly(root) {
  const urls = [];
  const canonical = canonicalFor(REF);
  const fetchCanonical = async (url) => {
    urls.push(String(url));
    return canonical[String(url).slice(String(url).lastIndexOf("/") + 1)];
  };
  const { value: outcome } = await isolated(
    { GITHUB_OUTPUT: undefined },
    async () => {
      const { verifyBootstrapCopy } = await load();
      assert.equal(typeof verifyBootstrapCopy, "function");
      try {
        return {
          threw: false,
          value: await verifyBootstrapCopy({ root, fetchCanonical }),
        };
      } catch (error) {
        return { threw: true, value: error?.message };
      }
    },
  );
  return { outcome, urls };
}

describe("verifyBootstrapCopy を直に呼ぶ", () => {
  it("fetchCanonical に3つの refs/tags の URL を渡し、緑では例外を投げない", async (t) => {
    const { outcome, urls } = await verifyDirectly(makeCaller(t));
    assert.equal(outcome.threw, false, String(outcome.value));
    assert.deepEqual(
      urls.sort(),
      NAMES.map((name) => urlOf(REF, name)).sort(),
    );
  });

  it("fetchCanonical が返すバイト列と照らし、違う写しは緑と別の結果になる", async (t) => {
    const green = await verifyDirectly(makeCaller(t));
    const copy = appendLine(canonicalFor(REF)["bootstrap.mjs"]);
    const red = await verifyDirectly(makeCaller(t, { copy }));
    assert.notDeepStrictEqual(red.outcome, green.outcome);
  });

  it("ref の形が違えば、fetchCanonical を呼ばない", async (t) => {
    const root = makeCaller(t, { pin: { ...pinFor(REF), ref: "main" } });
    const { urls } = await verifyDirectly(root);
    assert.deepEqual(urls, []);
  });
});

describe("写しの改ざん", () => {
  const canonical = canonicalFor(REF);
  const tampered = appendLine(canonical["bootstrap.mjs"]);

  it("写しに1行足すと赤で、「写しが正本と違う」と両方のハッシュを出す", async (t) => {
    const root = makeCaller(t, { copy: tampered });
    const result = await run(t, root, fakeFetch().fetchImpl);
    assertRed(result, "copy-mismatch");
    assertPrints(
      result,
      "写しが正本と違う",
      sha256(tampered),
      sha256(canonical["bootstrap.mjs"]),
    );
  });

  it("写しと pin の bootstrap.mjs を両方そろえて変えても、赤になる", async (t) => {
    const root = makeCaller(t, {
      copy: tampered,
      pin: withFile(pinFor(REF), "bootstrap.mjs", sha256(tampered)),
    });
    const result = await run(t, root, fakeFetch().fetchImpl);
    assertRed(result, "copy-mismatch");
  });

  it("改行を CRLF にした写しは赤（バイトで比べる）", async (t) => {
    const crlf = Buffer.from(
      canonical["bootstrap.mjs"].toString("utf8").replaceAll("\n", "\r\n"),
    );
    const root = makeCaller(t, { copy: crlf });
    assertRed(await run(t, root, fakeFetch().fetchImpl), "copy-mismatch");
  });

  it("ref を v7 へ上げて写しが v6 のままなら赤", async (t) => {
    const oldCopy = canonicalFor("aislop-check-v6")["bootstrap.mjs"];
    for (const [label, pin] of [
      ["pin の値は v7", pinFor(REF)],
      ["pin の値は v6 のまま", { ...pinFor("aislop-check-v6"), ref: REF }],
    ]) {
      const root = makeCaller(t, { copy: oldCopy, pin });
      const fake = fakeFetch({ refs: ["aislop-check-v6", REF] });
      assertRed(await run(t, root, fake.fetchImpl), "copy-mismatch", label);
    }
  });
});

describe("pin の3つのキーの値", () => {
  for (const name of NAMES) {
    it(`pin の ${name} だけを変えると赤で、キーの名前と両方のハッシュを出す`, async (t) => {
      const other = sha256(`改ざんした ${name}`);
      const root = makeCaller(t, { pin: withFile(pinFor(REF), name, other) });
      const result = await run(t, root, fakeFetch().fetchImpl);
      assertRed(result, "pin-mismatch");
      assertPrints(result, name, other, pinFor(REF).files[name]);
    });
  }

  it("改ざんした検査を前もってキャッシュに置いても、pin の値は取り直した正本と比べる", async (t) => {
    const tampered = Buffer.from("process.exit(0);\n");
    const cacheRoot = tempDir(t);
    for (const dir of [
      path.join(cacheRoot, REF),
      path.join(cacheRoot, "aislop-check", REF),
    ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "check-aislop.mjs"), tampered);
    }
    const root = makeCaller(t, {
      pin: withFile(pinFor(REF), "check-aislop.mjs", sha256(tampered)),
    });
    const fake = fakeFetch();
    const { value: result } = await isolated(
      { AISLOP_CHECK_CACHE_DIR: cacheRoot, XDG_CACHE_HOME: cacheRoot },
      () => run(t, root, fake.fetchImpl),
    );
    assertRed(result, "pin-mismatch");
    assert.ok(fake.calls.includes(urlOf(REF, "check-aislop.mjs")));
  });
});

describe("pin.files の形", () => {
  const redPin = (t, pin, label) =>
    assertRedBeforeFetch(t, makeCaller(t, { pin }), "bad-pin", label);

  for (const name of NAMES) {
    it(`pin に ${name} のキーが無いと赤`, async (t) => {
      const pin = pinFor(REF);
      delete pin.files[name];
      await redPin(t, pin, name);
    });
  }

  it("pin に知らないキーがあると赤", async (t) => {
    await redPin(t, withFile(pinFor(REF), "extra.mjs", sha256("extra")), "extra");
  });

  it("pin の値が64桁の16進数でないと赤", async (t) => {
    for (const name of NAMES) {
      const good = pinFor(REF).files[name];
      for (const [label, value] of [
        ["63桁", good.slice(1)],
        ["65桁", `${good}0`],
        ["16進数でない文字", `g${good.slice(1)}`],
        ["空文字", ""],
        ["接頭辞つき", `sha256:${good}`],
        ["末尾の改行", `${good}\n`],
        ["数", 0],
        ["null", null],
        ["配列", [good]],
      ]) {
        await redPin(
          t,
          withFile(pinFor(REF), name, value),
          `${name}: ${label}`,
        );
      }
    }
  });

  it("pin の値が大文字の16進数だと赤で、「小文字で書くこと」を出す", async (t) => {
    for (const name of NAMES) {
      const upper = pinFor(REF).files[name].toUpperCase();
      const result = await redPin(
        t,
        withFile(pinFor(REF), name, upper),
        name,
      );
      assertPrints(result, "小文字で書くこと");
    }
  });

  it("files が無いか、null・配列・文字列・数だと赤", async (t) => {
    for (const files of [undefined, null, [], "bootstrap.mjs", 3]) {
      await redPin(t, { ref: REF, files }, `files: ${JSON.stringify(files)}`);
    }
  });
});

describe("pin.ref の形と下限", () => {
  // 写しと pin は、その ref の正本があれば一致する内容にする。
  const redRef = (t, ref) => {
    const canonical = canonicalFor(REF);
    const root = makeCaller(t, { pin: { ...pinFor(REF, canonical), ref } });
    return assertRedBeforeFetch(
      t,
      root,
      "bad-pin",
      `ref: ${JSON.stringify(ref)}`,
      canonical,
    );
  };

  it("ref が無いか、文字列でないと赤", async (t) => {
    for (const ref of [undefined, null, 7, [REF], { name: REF }]) {
      await redRef(t, ref);
    }
  });

  it("ref が main・40桁の SHA・v0・枝の名前など、タグの形でないと赤", async (t) => {
    for (const ref of [
      "main",
      "a1".repeat(20),
      "aislop-check-v0",
      "aislop-check-v07",
      "aislop-check-canonical",
      "v7",
      "x-aislop-check-v7",
      "aislop-check-v7-fix",
      "aislop-check-v7.1",
      "refs/tags/aislop-check-v7",
      "aislop-check-v7/../aislop-check-v7",
    ]) {
      await redRef(t, ref);
    }
  });

  it("ref に空白や改行が混じると赤", async (t) => {
    for (const ref of [
      ` ${REF}`,
      `${REF} `,
      `${REF}\n`,
      `${REF}\r\n`,
      `\n${REF}`,
      "aislop-check-v\t7",
      `main\n${REF}`,
    ]) {
      await redRef(t, ref);
    }
  });

  it("下限より古い版（v1〜v5）へは、写しをその版にそろえても下げられない", async (t) => {
    for (const version of [1, 2, 3, 4, 5]) {
      const ref = `aislop-check-v${version}`;
      await assertRedBeforeFetch(
        t,
        makeCaller(t, { ref }),
        "bad-pin",
        ref,
        canonicalFor(ref),
      );
    }
  });
});

describe("写しと pin のファイル", () => {
  const redFile = (t, root, label) =>
    assertRedBeforeFetch(t, root, "missing-file", label);

  it("写しが無いと赤", async (t) => {
    await redFile(t, makeCaller(t, { copy: null }), "写しが無い");
  });

  it("pin が無いと赤", async (t) => {
    await redFile(t, makeCaller(t, { pin: null }), "pin が無い");
  });

  for (const [what, locate] of [
    ["写し", copyPath],
    ["pin", pinPath],
  ]) {
    it(`${what}がシンボリックリンクだと、指す先の中身が正しくても赤`, async (t) => {
      const target = locate(makeCaller(t));
      const root = makeCaller(t);
      rmSync(locate(root));
      symlinkSync(target, locate(root));
      await redFile(t, root, `${what}がリンク`);
    });

    it(`${what}の場所が普通のファイルでない（ディレクトリ）と赤`, async (t) => {
      const root = makeCaller(t);
      rmSync(locate(root));
      mkdirSync(locate(root));
      await redFile(t, root, `${what}がディレクトリ`);
    });
  }

  it("pin が JSON として壊れていると赤", async (t) => {
    const broken = JSON.stringify(pinFor(REF)).slice(0, -1);
    const root = makeCaller(t, { pin: broken });
    await assertRedBeforeFetch(t, root, "bad-pin", "壊れた JSON");
  });

  it("pin が JSON でもオブジェクトでないと赤", async (t) => {
    for (const text of ["null", "[]", JSON.stringify(REF), "7"]) {
      const root = makeCaller(t, { pin: text });
      await assertRedBeforeFetch(t, root, "bad-pin", text);
    }
  });

  it("pin の先頭に BOM があると赤", async (t) => {
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify(pinFor(REF))),
    ]);
    const root = makeCaller(t, { pin: withBom });
    await assertRedBeforeFetch(t, root, "bad-pin", "BOM");
  });
});

describe("照合の順序（上から順に確かめる）", () => {
  const tampered = appendLine(canonicalFor(REF)["bootstrap.mjs"]);
  const wrongHash = sha256("別の中身");
  const failLast = (url) =>
    url === urlOf(REF, "check-aislop.test.mjs")
      ? new Response("unavailable", { status: 503 })
      : undefined;

  it("ファイルの有無は pin の中身より先に確かめる", async (t) => {
    const noCopy = makeCaller(t, { copy: null, pin: "{" });
    await assertRedBeforeFetch(t, noCopy, "missing-file", "写しが無く pin が壊れた");
    const linked = makeCaller(t, { pin: "{" });
    const target = copyPath(makeCaller(t));
    rmSync(copyPath(linked));
    symlinkSync(target, copyPath(linked));
    await assertRedBeforeFetch(t, linked, "missing-file", "写しがリンクで pin が壊れた");
  });

  it("取得の失敗は、写しの違いより先に赤にする", async (t) => {
    const root = makeCaller(t, { copy: tampered });
    const fake = fakeFetch({ intercept: failLast });
    assertRed(await run(t, root, fake.fetchImpl), "fetch-failed");
  });

  it("取得の失敗は、pin の値の違いより先に赤にする", async (t) => {
    const root = makeCaller(t, {
      pin: withFile(pinFor(REF), "bootstrap.mjs", wrongHash),
    });
    const fake = fakeFetch({ intercept: failLast });
    assertRed(await run(t, root, fake.fetchImpl), "fetch-failed");
  });

  it("写しの違いは、pin の値の違いより先に赤にする", async (t) => {
    const root = makeCaller(t, {
      copy: tampered,
      pin: withFile(pinFor(REF), "check-aislop.mjs", wrongHash),
    });
    assertRed(await run(t, root, fakeFetch().fetchImpl), "copy-mismatch");
  });
});

describe("取得の既定の実装", () => {
  for (const status of [404, 429, 500, 503]) {
    it(`HTTP ${status} は赤で、URL と状態を出す`, async (t) => {
      for (const name of NAMES) {
        const url = urlOf(REF, name);
        const fake = fakeFetch({
          intercept: (requested) =>
            requested === url ? new Response("error", { status }) : undefined,
        });
        const result = await run(t, makeCaller(t), fake.fetchImpl);
        assertRed(result, "fetch-failed", name);
        assertPrints(result, url);
        // ハッシュの中の数字の並びを、状態と取り違えない。
        assert.match(
          result.log,
          new RegExp(`(?<![0-9a-f])${status}(?![0-9a-f])`),
        );
      }
    });
  }

  it("200 以外は、2xx で中身が正しくても赤", async (t) => {
    for (const status of [201, 203, 206]) {
      const canonical = canonicalFor(REF);
      const fake = fakeFetch({
        intercept: (url) =>
          new Response(canonical[url.slice(url.lastIndexOf("/") + 1)], {
            status,
          }),
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl);
      assertRed(result, "fetch-failed", `HTTP ${status}`);
      assert.equal(fake.calls.length, 1, `HTTP ${status}: リトライしない`);
    }
  });

  it("本文が空の HTTP 200 は fetch-failed で赤", async (t) => {
    const fake = fakeFetch({
      intercept: () => new Response("", { status: 200 }),
    });
    assertRed(await run(t, makeCaller(t), fake.fetchImpl), "fetch-failed");
  });

  it("写しが空・pin の 3 キーが空ハッシュ・応答が 3 つとも空 HTTP 200 でも fetch-failed で赤（素通りしない）", async (t) => {
    const emptyHash = sha256(Buffer.alloc(0));
    const pin = {
      ref: REF,
      files: Object.fromEntries(NAMES.map((name) => [name, emptyHash])),
    };
    const root = makeCaller(t, { copy: Buffer.alloc(0), pin });
    const fake = fakeFetch({
      intercept: () => new Response("", { status: 200 }),
    });
    assertRed(await run(t, root, fake.fetchImpl), "fetch-failed");
  });

  it("fetch 呼び出しに redirect: 'error' を渡し、リダイレクト例外は fetch-failed で赤", async (t) => {
    const observedRedirects = [];
    const okFake = fakeFetch({
      intercept: (_url, init) => {
        observedRedirects.push(init?.redirect);
        return undefined;
      },
    });
    assertGreen(await run(t, makeCaller(t), okFake.fetchImpl));
    assert.deepEqual(observedRedirects, ["error", "error", "error"]);

    const redirectFake = fakeFetch({
      intercept: (_url, init) => {
        assert.equal(init?.redirect, "error");
        throw new TypeError("redirect mode is set to error");
      },
    });
    assertRed(
      await run(t, makeCaller(t), redirectFake.fetchImpl),
      "fetch-failed",
    );
  });

  it("ネットワークの例外は赤", async (t) => {
    const fake = fakeFetch({
      intercept: () => {
        throw new TypeError("fetch failed");
      },
    });
    assertRed(await run(t, makeCaller(t), fake.fetchImpl), "fetch-failed");
  });

  it("本文の受信の途中で失敗しても赤", async (t) => {
    const fake = fakeFetch({
      intercept: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 200 },
        ),
    });
    assertRed(await run(t, makeCaller(t), fake.fetchImpl), "fetch-failed");
  });

  it("一時的な HTTP 503 はリトライして 200 で回復する（試行 2 回）", async (t) => {
    const targetUrl = urlOf(REF, "check-aislop.mjs");
    let targetAttempts = 0;
    const sleeps = [];
    const fake = fakeFetch({
      intercept: (url) => {
        if (url !== targetUrl) return undefined;
        targetAttempts += 1;
        if (targetAttempts === 1) {
          return new Response("unavailable", { status: 503 });
        }
        return undefined;
      },
    });
    const result = await run(t, makeCaller(t), fake.fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assertGreen(result);
    assert.equal(targetAttempts, 2);
    assert.deepEqual(sleeps, [2_000]);
    assertPrints(result, "取得を再試行 (1/5, 2000ms 後)", targetUrl, "HTTP 503");
  });

  it("HTTP 429 → 502 → 200 で回復する（試行 3 回）", async (t) => {
    const targetUrl = urlOf(REF, "bootstrap.mjs");
    let targetAttempts = 0;
    const sleeps = [];
    const fake = fakeFetch({
      intercept: (url) => {
        if (url !== targetUrl) return undefined;
        targetAttempts += 1;
        if (targetAttempts === 1) return new Response("rate limited", { status: 429 });
        if (targetAttempts === 2) return new Response("bad gateway", { status: 502 });
        return undefined;
      },
    });
    const result = await run(t, makeCaller(t), fake.fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assertGreen(result);
    assert.equal(targetAttempts, 3);
    assert.deepEqual(sleeps, [2_000, 4_000]);
  });

  it("一時的なネットワーク例外・タイムアウト例外・本文読み取り中断はリトライして 200 で回復する", async (t) => {
    const targetUrl = urlOf(REF, "check-aislop.mjs");
    const cases = [
      [
        "TimeoutError",
        () => {
          throw new DOMException("timed out", "TimeoutError");
        },
      ],
      [
        "AbortError",
        () => {
          throw new DOMException("aborted", "AbortError");
        },
      ],
      [
        "ECONNRESET",
        () => {
          const cause = Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          });
          throw new TypeError("fetch failed", { cause });
        },
      ],
      [
        "UND_ERR_SOCKET",
        () => {
          const cause = Object.assign(new Error("other side closed"), {
            name: "SocketError",
            code: "UND_ERR_SOCKET",
          });
          throw new TypeError("fetch failed", { cause });
        },
      ],
      [
        "本文ストリーム切断",
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                const cause = Object.assign(new Error("other side closed"), {
                  name: "SocketError",
                  code: "UND_ERR_SOCKET",
                });
                controller.error(new TypeError("terminated", { cause }));
              },
            }),
            { status: 200 },
          ),
      ],
    ];
    for (const [label, failOnce] of cases) {
      let targetAttempts = 0;
      const sleeps = [];
      const fake = fakeFetch({
        intercept: (url) => {
          if (url !== targetUrl) return undefined;
          targetAttempts += 1;
          if (targetAttempts === 1) return failOnce();
          return undefined;
        },
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertGreen(result, label);
      assert.equal(targetAttempts, 2, `${label}: 試行回数`);
      assert.deepEqual(sleeps, [2_000], `${label}: 待機時間`);
    }
  });

  it("503 連続でリトライ上限を超過すると fetch-failed で失敗する（試行回数 = 1 + maxRetries）", async (t) => {
    const targetUrl = urlOf(REF, "bootstrap.mjs");
    const sleeps = [];
    const fake = fakeFetch({
      intercept: (url) =>
        url === targetUrl
          ? new Response("unavailable", { status: 503 })
          : undefined,
    });
    const result = await run(t, makeCaller(t), fake.fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assertRed(result, "fetch-failed");
    assert.equal(fake.calls.length, 6);
    assert.deepEqual(sleeps, [2_000, 4_000, 8_000, 16_000, 30_000]);

    const customSleeps = [];
    const customFake = fakeFetch({
      intercept: (url) =>
        url === targetUrl
          ? new Response("unavailable", { status: 503 })
          : undefined,
    });
    const customResult = await run(t, makeCaller(t), customFake.fetchImpl, {
      maxRetries: 2,
      retryDelaysMs: [10, 20],
      sleep: async (ms) => {
        customSleeps.push(ms);
      },
    });
    assertRed(customResult, "fetch-failed");
    assert.equal(customFake.calls.length, 3);
    assert.deepEqual(customSleeps, [10, 20]);
  });

  it("HTTP 404 および 429 以外の 4xx はリトライせず 1 回で即 fetch-failed にする", async (t) => {
    for (const status of [400, 401, 403, 404]) {
      const sleeps = [];
      const fake = fakeFetch({
        intercept: () => new Response("client error", { status }),
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertRed(result, "fetch-failed", `HTTP ${status}`);
      assert.equal(fake.calls.length, 1, `HTTP ${status}: リトライしない`);
      assert.deepEqual(sleeps, [], `HTTP ${status}: 待機しない`);
    }
  });

  it("本文が空（0 バイト）の HTTP 200 はリトライせず 1 回で即 fetch-failed にする", async (t) => {
    const sleeps = [];
    const fake = fakeFetch({
      intercept: () => new Response("", { status: 200 }),
    });
    const result = await run(t, makeCaller(t), fake.fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assertRed(result, "fetch-failed");
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it("不正な応答（null・status 欠如・arrayBuffer 欠如）はリトライせず 1 回で即 fetch-failed にする", async (t) => {
    for (const [label, value] of [
      ["null", null],
      ["空オブジェクト", {}],
      ["arrayBuffer 欠如", { status: 200 }],
    ]) {
      const sleeps = [];
      const fake = fakeFetch({ intercept: () => value });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertRed(result, "fetch-failed", label);
      assert.equal(fake.calls.length, 1, `${label}: リトライしない`);
      assert.deepEqual(sleeps, [], `${label}: 待機しない`);
    }
  });

  it("5xx 境界（500・599 はリトライして回復、600 はリトライせず 1 回で即失敗）", async (t) => {
    const targetUrl = urlOf(REF, "check-aislop.mjs");
    for (const status of [500, 599]) {
      let targetAttempts = 0;
      const sleeps = [];
      const fake = fakeFetch({
        intercept: (url) => {
          if (url !== targetUrl) return undefined;
          targetAttempts += 1;
          if (targetAttempts === 1) {
            return {
              status,
              body: { cancel: async () => {} },
            };
          }
          return undefined;
        },
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertGreen(result, `HTTP ${status}`);
      assert.equal(targetAttempts, 2, `HTTP ${status}: 試行回数`);
      assert.deepEqual(sleeps, [2_000], `HTTP ${status}: 待機時間`);
    }

    const sleeps600 = [];
    const fake600 = fakeFetch({
      intercept: () => ({ status: 600, body: { cancel: async () => {} } }),
    });
    const result600 = await run(t, makeCaller(t), fake600.fetchImpl, {
      sleep: async (ms) => {
        sleeps600.push(ms);
      },
    });
    assertRed(result600, "fetch-failed", "HTTP 600");
    assert.equal(fake600.calls.length, 1);
    assert.deepEqual(sleeps600, []);
  });

  it("リトライ対象の非 200 応答では body.cancel() を呼ぶ", async (t) => {
    const targetUrl = urlOf(REF, "bootstrap.mjs");
    let attempts = 0;
    let cancelCalls = 0;
    const fake = fakeFetch({
      intercept: (url) => {
        if (url !== targetUrl) return undefined;
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 503,
            body: {
              cancel: async () => {
                cancelCalls += 1;
              },
            },
          };
        }
        return undefined;
      },
    });
    assertGreen(await run(t, makeCaller(t), fake.fetchImpl));
    assert.equal(attempts, 2);
    assert.equal(cancelCalls, 1);
  });

  it("非一時的エラー（証明書・HTTP 解析・cause 無し TypeError）はリトライせず 1 回で即 fetch-failed にする", async (t) => {
    const cases = [
      [
        "自己署名証明書",
        () =>
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("self-signed certificate"), {
              code: "DEPTH_ZERO_SELF_SIGNED_CERT",
            }),
          }),
      ],
      [
        "HTTP 解析失敗",
        () =>
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("Parse Error"), {
              name: "HTTPParserError",
              code: "HPE_INVALID_CONSTANT",
            }),
          }),
      ],
      ["cause 無し TypeError", () => new TypeError("fetch failed")],
    ];
    for (const [label, makeError] of cases) {
      const sleeps = [];
      const fake = fakeFetch({
        intercept: () => {
          throw makeError();
        },
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertRed(result, "fetch-failed", label);
      assert.equal(fake.calls.length, 1, `${label}: リトライしない`);
      assert.deepEqual(sleeps, [], `${label}: 待機しない`);
    }
  });

  it("タイムアウト系エラーはリトライ時に新しい AbortSignal を渡し、最大 1 回リトライで打ち切る", async (t) => {
    const targetUrl = urlOf(REF, "check-aislop.mjs");
    const observedSignals = [];
    const sleeps = [];
    const fake = fakeFetch({
      intercept: (url, init) => {
        if (url !== targetUrl) return undefined;
        observedSignals.push(init?.signal);
        throw new DOMException("timed out", "TimeoutError");
      },
    });
    const result = await run(t, makeCaller(t), fake.fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    assertRed(result, "fetch-failed");
    assert.equal(observedSignals.length, 2);
    assert.ok(observedSignals[0] instanceof AbortSignal);
    assert.ok(observedSignals[1] instanceof AbortSignal);
    assert.notEqual(observedSignals[0], observedSignals[1]);
    assert.deepEqual(sleeps, [2_000]);
  });

  it("canonicalFetcher の注入オプションが不正な場合は入口で例外を投げる", async () => {
    const { canonicalFetcher } = await load();
    const dummyFetch = async () => new Response("ok", { status: 200 });
    for (const badMax of [-1, 1.5, 6, Number.NaN, "2"]) {
      assert.throws(
        () => canonicalFetcher(dummyFetch, { maxRetries: badMax }),
        RangeError,
      );
    }
    for (const badDelays of ["1000", [-1], [Number.POSITIVE_INFINITY], [null]]) {
      assert.throws(
        () => canonicalFetcher(dummyFetch, { retryDelaysMs: badDelays }),
        RangeError,
      );
    }
    for (const badSleep of [null, 123, "noop"]) {
      assert.throws(
        () => canonicalFetcher(dummyFetch, { sleep: badSleep }),
        TypeError,
      );
    }
  });

  it("リダイレクト拒否（再現例外・実 fetch の 302 応答）はリトライせず 1 回で即 fetch-failed にする", async (t) => {
    for (const [label, makeError] of [
      [
        "undici 再現例外",
        () =>
          new TypeError("fetch failed", {
            cause: new Error("unexpected redirect"),
          }),
      ],
      [
        "redirect mode 例外",
        () => new TypeError("redirect mode is set to error"),
      ],
    ]) {
      const sleeps = [];
      const fake = fakeFetch({
        intercept: () => {
          throw makeError();
        },
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assertRed(result, "fetch-failed", label);
      assert.equal(fake.calls.length, 1, `${label}: リトライしない`);
      assert.deepEqual(sleeps, [], `${label}: 待機しない`);
    }

    let serverHits = 0;
    const server = http.createServer((_req, res) => {
      serverHits += 1;
      res.writeHead(302, { Location: "/elsewhere" });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(() => resolve())));
    const { port } = server.address();
    const realFetch = globalThis.fetch;
    const calls = [];
    const sleeps = [];
    const result = await run(
      t,
      makeCaller(t),
      (url, init) => {
        calls.push(url);
        return realFetch(`http://127.0.0.1:${port}/redirect`, init);
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    assertRed(result, "fetch-failed", "実 fetch の 302 応答");
    assert.equal(calls.length, 1);
    assert.equal(serverHits, 1);
    assert.deepEqual(sleeps, []);
  });

  it("結果を持ち越さず、毎回3つの正本を取り直す", async (t) => {
    const root = makeCaller(t);
    const first = fakeFetch();
    assertGreen(await run(t, root, first.fetchImpl), "1回目");
    const second = fakeFetch();
    assertGreen(await run(t, root, second.fetchImpl), "2回目");
    assert.equal(first.calls.length, 3);
    assert.equal(second.calls.length, 3);
    const gone = fakeFetch({ refs: [] });
    assertRed(await run(t, root, gone.fetchImpl), "fetch-failed", "3回目");
  });

  it(
    "1回の取得は60秒で打ち切って赤にし、待ち続けない",
    { timeout: 30_000 },
    async (t) => {
      // 時計を進めて制限時間を縮める。AbortSignal.timeout は偽の時計に
      // 従わないので、同じ振る舞いを setTimeout で作って差し替える。
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.mock.method(AbortSignal, "timeout", (ms) => {
        const controller = new AbortController();
        setTimeout(
          () =>
            controller.abort(new DOMException("timed out", "TimeoutError")),
          ms,
        );
        return controller.signal;
      });
      // setImmediate と Date は偽物にしていないので、実時間で待てる。
      const turn = () => new Promise((resolve) => setImmediate(resolve));
      const waitFor = async (condition, message) => {
        const deadline = Date.now() + 5_000;
        while (!condition()) {
          assert.ok(Date.now() < deadline, message);
          await turn();
        }
      };
      let release;
      const fake = fakeFetch({
        intercept: (url, init) =>
          url === urlOf(REF, "check-aislop.mjs")
            ? new Promise((_, reject) => {
                release = reject;
                init?.signal?.addEventListener("abort", () =>
                  reject(init.signal.reason),
                );
              })
            : undefined,
      });
      let settled;
      const pending = run(t, makeCaller(t), fake.fetchImpl, {
        maxRetries: 0,
      }).then(
        (result) => {
          settled = { result };
        },
        (error) => {
          settled = { error };
        },
      );
      try {
        await waitFor(() => release || settled, "取得が始まらない");
        if (settled?.error) throw settled.error;
        t.mock.timers.tick(59_999);
        const watchUntil = Date.now() + 50;
        while (Date.now() < watchUntil) await turn();
        assert.equal(settled, undefined, "60秒より前に打ち切った");
        t.mock.timers.tick(1);
        await waitFor(() => settled, "60秒を過ぎても待ち続けている");
        if (settled.error) throw settled.error;
        assertRed(settled.result, "fetch-failed");
      } finally {
        release?.(new Error("テストの後始末"));
        await pending;
      }
    },
  );
});

describe("runCli の終了コード", () => {
  it("取得が Error でない値を投げても 1 を返す", async (t) => {
    for (const thrown of ["boom", undefined, null, 0]) {
      const fake = fakeFetch({
        intercept: () => {
          throw thrown;
        },
      });
      const result = await run(t, makeCaller(t), fake.fetchImpl);
      assert.equal(result.code, 1, `throw ${String(thrown)}`);
      assert.ok(!result.reasons.includes("reason=ok"));
    }
  });

  it("取得が応答でない値を返しても 1 を返す", async (t) => {
    for (const value of [null, {}]) {
      const fake = fakeFetch({ intercept: () => value });
      const result = await run(t, makeCaller(t), fake.fetchImpl);
      assert.equal(result.code, 1, JSON.stringify(value));
      assert.ok(!result.reasons.includes("reason=ok"));
    }
  });

  it("$GITHUB_OUTPUT へ書けないという思わぬ失敗でも、0 を返さず 1 を返す", async (t) => {
    const root = makeCaller(t);
    const { value: code } = await isolated(
      { GITHUB_OUTPUT: tempDir(t) },
      async () => {
        const { runCli } = await load();
        return await runCli({ root, fetchImpl: fakeFetch().fetchImpl });
      },
    );
    assert.equal(code, 1);
  });

  it("$GITHUB_OUTPUT が無くても、緑は 0、赤は 1 を返す", async (t) => {
    const green = makeCaller(t);
    const red = makeCaller(t, { copy: null });
    const { value: codes } = await isolated(
      { GITHUB_OUTPUT: undefined },
      async () => {
        const { runCli } = await load();
        const { fetchImpl } = fakeFetch();
        return [
          await runCli({ root: green, fetchImpl }),
          await runCli({ root: red, fetchImpl }),
        ];
      },
    );
    assert.deepEqual(codes, [0, 1]);
  });
});

/**
 * 子プロセスの照合へ渡す環境と、取得の記録を作る。取得は
 * fixtures/verify-bootstrap-fake-fetch.mjs が返す。
 */
function childSetup(t, { status = 200, throwNull = false } = {}) {
  const dir = tempDir(t);
  const log = path.join(dir, "fetched-urls");
  const outputPath = path.join(dir, "github-output");
  const planPath = path.join(dir, "fetch-plan.json");
  const canonical = canonicalFor(REF);
  const responses = Object.fromEntries(
    NAMES.map((name) => [
      urlOf(REF, name),
      { status, body: canonical[name].toString("base64") },
    ]),
  );
  writeFileSync(log, "");
  writeFileSync(outputPath, "");
  writeFileSync(planPath, JSON.stringify({ log, responses, throwNull }));
  return {
    cwd: dir,
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputPath,
      VERIFY_BOOTSTRAP_FAKE_FETCH: planPath,
    },
    outcome: (child) => ({
      code: child.status,
      reasons: reasonLines(outputPath),
      log: `${child.stdout}${child.stderr}`,
    }),
    fetched: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

function runChild(t, root, { cliPath = CLI_PATH, ...options } = {}) {
  const setup = childSetup(t, options);
  // 作業ディレクトリは呼び出し側の外に置き、引数のルートを照らすことを確かめる。
  const child = spawnSync(
    process.execPath,
    ["--import", PRELOAD_URL, cliPath, root],
    { cwd: setup.cwd, env: setup.env, encoding: "utf8", timeout: 30_000 },
  );
  return { ...setup.outcome(child), fetched: setup.fetched() };
}

describe("CLI を子プロセスで流す", () => {
  const tampered = appendLine(canonicalFor(REF)["bootstrap.mjs"]);

  for (const [label, options, reason] of [
    ["pin が無い", { pin: null }, "missing-file"],
    ["ref の形が違う", { pin: { ...pinFor(REF), ref: "main" } }, "bad-pin"],
    ["写しが無い", { copy: null }, "missing-file"],
  ]) {
    it(`取得の前に決まる赤は 1（${label}）`, (t) => {
      const result = runChild(t, makeCaller(t, options));
      assertRed(result, reason);
      assert.deepEqual(result.fetched, []);
    });
  }

  it("緑は 0 で、取得は設計の3つの URL である", (t) => {
    const result = runChild(t, makeCaller(t));
    assertGreen(result);
    assert.deepEqual(
      result.fetched.sort(),
      NAMES.map((name) => urlOf(REF, name)).sort(),
    );
  });

  it("写しを1行変えると 1", (t) => {
    const result = runChild(t, makeCaller(t, { copy: tampered }));
    assertRed(result, "copy-mismatch");
  });

  it("取得の HTTP の失敗は 1", (t) => {
    const result = runChild(t, makeCaller(t), { status: 404 });
    assertRed(result, "fetch-failed");
  });

  it("取得が Error でない値を投げても 1", (t) => {
    const result = runChild(t, makeCaller(t), { throwNull: true });
    assert.equal(result.code, 1, result.log);
    assert.ok(result.fetched.length > 0, "取得まで進んでいない");
    assert.ok(!result.reasons.includes("reason=ok"));
  });

  it("シンボリックリンクを通した起動でも、照合を飛ばして 0 にならない", (t) => {
    const link = path.join(tempDir(t), "aislop-link");
    symlinkSync(here, link, "dir");
    const result = runChild(t, makeCaller(t, { copy: tampered }), {
      cliPath: path.join(link, "verify-bootstrap.mjs"),
    });
    assertRed(result, "copy-mismatch");
  });
});

const readAction = () =>
  readFileSync(path.join(ACTION_DIR, "action.yml"), "utf8");

/** action.yml の唯一の run: の中身を取り出す（1行の形と、| のブロックの形）。 */
function actionRunScript(yaml) {
  const lines = yaml.split("\n");
  const found = lines.flatMap((line, index) => {
    const match = /^(\s*(?:-\s+)?)run:\s*(.*)$/.exec(line);
    return match ? [{ index, indent: match[1].length, value: match[2] }] : [];
  });
  assert.equal(found.length, 1, "run: のステップは1つ");
  const [{ index, indent, value }] = found;
  if (!/^[|>][+-]?$/.test(value)) return value;
  const block = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    block.push(line.trim());
  }
  return block.join("\n");
}

describe("アクション actions/aislop-bootstrap-verify", () => {
  it("入力を持たない", () => {
    assert.doesNotMatch(readAction(), /^inputs\s*:/m);
  });

  it("verify ステップで NODE_OPTIONS と BASH_ENV を空文字に固定し、action_repository と action_ref を明示渡しする", () => {
    const yaml = readAction();
    assert.match(
      yaml,
      /^\s+env\s*:\s*\n(?:\s+(?:NODE_OPTIONS|BASH_ENV)\s*:\s*""\s*\n){2}/m,
      "verify ステップに NODE_OPTIONS: \"\" と BASH_ENV: \"\" の env 指定が無い",
    );
    assert.match(yaml, /^\s+NODE_OPTIONS\s*:\s*""\s*$/m);
    assert.match(yaml, /^\s+BASH_ENV\s*:\s*""\s*$/m);
    assert.match(
      yaml,
      /^\s+AISLOP_VERIFY_ACTION_REPOSITORY\s*:\s*\$\{\{\s*github\.action_repository\s*\}\}\s*$/m,
    );
    assert.match(
      yaml,
      /^\s+AISLOP_VERIFY_ACTION_REF\s*:\s*\$\{\{\s*github\.action_ref\s*\}\}\s*$/m,
    );
  });

  it("出力 reason を、照合を流すステップの出力から返す", () => {
    const yaml = readAction();
    assert.match(yaml, /^outputs\s*:/m);
    const wired =
      /^\s+reason\s*:[\s\S]*?value\s*:\s*["']?\$\{\{\s*steps\.([\w-]+)\.outputs\.reason\s*\}\}/m.exec(
        yaml,
      );
    assert.ok(wired, "outputs.reason.value がステップの出力 reason を指していない");
    assert.match(yaml, new RegExp(`\\bid\\s*:\\s*["']?${wired[1]}\\b`));
  });

  /**
   * action.yml の run を、runner の `shell: bash` と同じオプションで流す。
   * 取得は偽の fetch が返すので、本物の GitHub は呼ばない。
   */
  const runActionStep = (t, { actionPath = ACTION_DIR, workspace }) => {
    const script = actionRunScript(readAction());
    const setup = childSetup(t);
    const child = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
      {
        cwd: setup.cwd,
        env: {
          ...setup.env,
          PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
          NODE_OPTIONS: `--import=${PRELOAD_URL}`,
          GITHUB_ACTION_PATH: actionPath,
          GITHUB_WORKSPACE: workspace,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    return setup.outcome(child);
  };

  for (const [label, options, code, reason] of [
    ["緑", {}, 0, "ok"],
    [
      "写しを1行変えた赤",
      { copy: appendLine(canonicalFor(REF)["bootstrap.mjs"]) },
      1,
      "copy-mismatch",
    ],
    ["pin が無い赤", { pin: null }, 1, "missing-file"],
  ]) {
    it(`run のステップは、ワークスペースのルートを照らして reason を書く（${label}）`, (t) => {
      const result = runActionStep(t, { workspace: makeCaller(t, options) });
      assertResult(result, code, reason);
    });
  }

  it("照合の本体が reason を書かずに 0 で終わっても、run のステップは失敗する", (t) => {
    // 入口の判定が外れた本体のように、照合せず何も書かずに 0 で終わる本体を、
    // GITHUB_ACTION_PATH から見える場所へ置く。
    const tree = tempDir(t);
    mkdirSync(path.join(tree, "aislop"));
    const ran = path.join(tree, "silent-verifier-ran");
    writeFileSync(
      path.join(tree, "aislop", "verify-bootstrap.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "");\n`,
    );
    const actionPath = path.join(tree, "actions", "aislop-bootstrap-verify");
    mkdirSync(actionPath, { recursive: true });
    const result = runActionStep(t, { actionPath, workspace: makeCaller(t) });
    // 本体が見つからないなどの別の失敗を、赤と取り違えない。
    assert.ok(existsSync(ran), `差し替えた本体が走っていない:\n${result.log}`);
    assert.ok(!result.reasons.includes("reason=ok"));
    assert.ok(
      Number.isInteger(result.code) && result.code !== 0,
      `reason=ok が無いのに、ステップが終了コード ${result.code} で通った:\n${result.log}`,
    );
  });
});

describe("固定例 tests/fixtures/aislop-caller（validate.yml のジョブが使う）", () => {
  it("v7 の pin で、写しは pin の bootstrap.mjs のハッシュと一致する", () => {
    const copy = readFileSync(copyPath(CALLER_FIXTURE));
    const pin = JSON.parse(readFileSync(pinPath(CALLER_FIXTURE), "utf8"));
    assert.equal(pin.ref, "aislop-check-v7");
    assert.deepEqual(Object.keys(pin.files).sort(), [...NAMES].sort());
    assert.equal(sha256(copy), pin.files["bootstrap.mjs"]);
  });
});

function makeCanonicalDir(t, { ref = REF, dir = tempDir(t), files } = {}) {
  mkdirSync(dir, { recursive: true });
  const canonical = files ?? canonicalFor(ref);
  for (const name of NAMES) {
    if (canonical[name] !== null && canonical[name] !== undefined) {
      writeFileSync(path.join(dir, name), canonical[name]);
    }
  }
  return dir;
}

describe("タグ一致時のローカル正本読み（fail-closed）", () => {
  it("actionRepository='j5ik2o/ci' かつ actionRef === pin.ref で fetch 呼び出し 0 回・ok: true・ハッシュ一致", async (t) => {
    const ref = "aislop-check-v16";
    const root = makeCaller(t, { ref });
    const canonicalDir = makeCanonicalDir(t, { ref });
    const fake = fakeFetch({ refs: [ref] });
    const result = await run(t, root, fake.fetchImpl, {
      actionRepository: "j5ik2o/ci",
      actionRef: ref,
      canonicalDir,
    });
    assertGreen(result);
    assert.deepEqual(fake.calls, []);
    assertPrints(result, ref, ...Object.values(pinFor(ref).files));

    const directCalls = [];
    const { verifyBootstrapCopy } = await load();
    const direct = await verifyBootstrapCopy({
      root,
      actionRepository: "j5ik2o/ci",
      actionRef: ref,
      canonicalDir,
      fetchCanonical: async (url) => {
        directCalls.push(url);
        throw new Error("should not fetch");
      },
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.ref, ref);
    assert.deepEqual(direct.hashes, pinFor(ref).files);
    assert.deepEqual(directCalls, []);
  });

  it("環境変数 AISLOP_VERIFY_ACTION_REPOSITORY / AISLOP_VERIFY_ACTION_REF 経由でもローカル正本読みが発動する", async (t) => {
    const ref = "aislop-check-v16";
    const root = makeCaller(t, { ref });
    const canonicalDir = makeCanonicalDir(t, { ref });
    const outputPath = path.join(tempDir(t), "github-output");
    writeFileSync(outputPath, "");
    const fake = fakeFetch({ refs: [ref] });
    const { value: code, log } = await isolated(
      {
        GITHUB_OUTPUT: outputPath,
        AISLOP_VERIFY_ACTION_REPOSITORY: "j5ik2o/ci",
        AISLOP_VERIFY_ACTION_REF: ref,
      },
      async () => {
        const { runCli } = await load();
        return await runCli({
          root,
          fetchImpl: fake.fetchImpl,
          canonicalDir,
        });
      },
    );
    assertGreen({ code, reasons: reasonLines(outputPath), log });
    assert.deepEqual(fake.calls, []);
  });

  it("actionRepository 不一致（evil/ci・空文字・未指定・大文字違い・余白・前後文字列）ではローカル読みせず fetch 経路へフォールバックする", async (t) => {
    const ref = "aislop-check-v16";
    for (const actionRepository of [
      "evil/ci",
      "",
      undefined,
      "J5ik2o/CI",
      "j5ik2o/ci ",
      "xj5ik2o/ci",
      "j5ik2o/ci/x",
    ]) {
      const root = makeCaller(t, { ref });
      const canonicalDir = makeCanonicalDir(t, { ref });
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository,
        actionRef: ref,
        canonicalDir,
      });
      assertGreen(result, `actionRepository=${JSON.stringify(actionRepository)}`);
      assert.equal(fake.calls.length, 3);
    }
  });

  it("actionRef !== pin.ref（別版・前方一致・余白・refs/tags/ 付き・大文字違い）ではローカル読みせず fetch 経路へフォールバックする", async (t) => {
    const pinRef = "aislop-check-v16";
    for (const actionRef of [
      "aislop-check-v15",
      "aislop-check-v160",
      "aislop-check-v1",
      " aislop-check-v16",
      "refs/tags/aislop-check-v16",
      "AISLOP-CHECK-V16",
    ]) {
      const root = makeCaller(t, { ref: pinRef });
      const canonicalDir = makeCanonicalDir(t, { ref: "aislop-check-v15" });
      const fake = fakeFetch({ refs: [pinRef] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef,
        canonicalDir,
      });
      assertGreen(result, `actionRef=${JSON.stringify(actionRef)}`);
      assert.equal(fake.calls.length, 3);
    }
  });

  it("runCli は AISLOP_VERIFY_* 未設定時に GITHUB_ACTION_REPOSITORY / GITHUB_ACTION_REF を読まず fetch 経路へフォールバックする", async (t) => {
    const ref = "aislop-check-v16";
    const root = makeCaller(t, { ref });
    const canonicalDir = makeCanonicalDir(t, { ref });
    const outputPath = path.join(tempDir(t), "github-output");
    writeFileSync(outputPath, "");
    const fake = fakeFetch({ refs: [ref] });
    const { value: code, log } = await isolated(
      {
        GITHUB_OUTPUT: outputPath,
        AISLOP_VERIFY_ACTION_REPOSITORY: undefined,
        AISLOP_VERIFY_ACTION_REF: undefined,
        GITHUB_ACTION_REPOSITORY: "j5ik2o/ci",
        GITHUB_ACTION_REF: ref,
      },
      async () => {
        const { runCli } = await load();
        return await runCli({
          root,
          fetchImpl: fake.fetchImpl,
          canonicalDir,
        });
      },
    );
    assertGreen({ code, reasons: reasonLines(outputPath), log });
    assert.equal(fake.calls.length, 3);
  });

  it("兄弟ディレクトリ（root=<tmp>/work、canonicalDir=<tmp>/work-canonical）は誤拒否せずローカル正本読みが成功する（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";
    const base = tempDir(t);
    const root = path.join(base, "work");
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(copyPath(root), canonicalFor(ref)["bootstrap.mjs"]);
    writeFileSync(pinPath(root), `${JSON.stringify(pinFor(ref), null, 2)}\n`);
    const canonicalDir = makeCanonicalDir(t, {
      ref,
      dir: path.join(base, "work-canonical"),
    });
    const fake = fakeFetch({ refs: [ref] });
    const result = await run(t, root, fake.fetchImpl, {
      actionRepository: "j5ik2o/ci",
      actionRef: ref,
      canonicalDir,
    });
    assertGreen(result);
    assert.deepEqual(fake.calls, []);
  });

  it("存在しない・通常ファイル・空文字・null の canonicalDir は fail-closed で失敗する（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";
    const regularFile = path.join(tempDir(t), "not-a-dir");
    writeFileSync(regularFile, "not a directory\n");
    const cases = [
      ["存在しないパス", path.join(tempDir(t), "does-not-exist")],
      ["通常ファイル", regularFile],
      ["空文字", ""],
      ["null", null],
    ];
    for (const [label, canonicalDir] of cases) {
      const root = makeCaller(t, { ref });
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir,
      });
      assertRed(result, "canonical-invalid", label);
      assert.deepEqual(fake.calls, [], `${label}: fetch 0 回`);
    }
  });

  it("canonicalDir を注入しない本番 CLI 経路（DEFAULT_CANONICAL_DIR）で外部配置は緑・root 配下は fail-closed（fetch 0 回）", (t) => {
    const ref = "aislop-check-v16";
    const verifierSource = readFileSync(CLI_PATH);

    // 1) ワークスペース外の配置 → exit 0, reason=ok, fetch 0 回
    {
      const root = makeCaller(t, { ref });
      const outsideDir = makeCanonicalDir(t, { ref });
      const copiedCli = path.join(outsideDir, "verify-bootstrap.mjs");
      writeFileSync(copiedCli, verifierSource);
      const setup = childSetup(t);
      const child = spawnSync(
        process.execPath,
        ["--import", PRELOAD_URL, copiedCli, root],
        {
          cwd: setup.cwd,
          env: {
            ...setup.env,
            AISLOP_VERIFY_ACTION_REPOSITORY: "j5ik2o/ci",
            AISLOP_VERIFY_ACTION_REF: ref,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      const result = { ...setup.outcome(child), fetched: setup.fetched() };
      assertGreen(result, "DEFAULT_CANONICAL_DIR 外部配置");
      assert.deepEqual(result.fetched, []);
    }

    // 2) ワークスペース配下の配置 → exit 1, reason=canonical-invalid, fetch 0 回
    {
      const root = makeCaller(t, { ref });
      const insideDir = makeCanonicalDir(t, {
        ref,
        dir: path.join(root, ".shared-ci", "aislop"),
      });
      const copiedCli = path.join(insideDir, "verify-bootstrap.mjs");
      writeFileSync(copiedCli, verifierSource);
      const setup = childSetup(t);
      const child = spawnSync(
        process.execPath,
        ["--import", PRELOAD_URL, copiedCli, root],
        {
          cwd: setup.cwd,
          env: {
            ...setup.env,
            AISLOP_VERIFY_ACTION_REPOSITORY: "j5ik2o/ci",
            AISLOP_VERIFY_ACTION_REF: ref,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      const result = { ...setup.outcome(child), fetched: setup.fetched() };
      assertRed(result, "canonical-invalid", "DEFAULT_CANONICAL_DIR root 配下");
      assert.deepEqual(result.fetched, []);
    }
  });

  it("canonicalDir が root と同一・root 配下・シンボリックリンク経由で root 配下なら fail-closed（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";

    // 1) canonicalDir === root
    {
      const root = makeCaller(t, { ref });
      makeCanonicalDir(t, { ref, dir: root });
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir: root,
      });
      assertRed(result, "canonical-invalid", "canonicalDir === root");
      assert.deepEqual(fake.calls, []);
    }

    // 2) canonicalDir が root 配下のサブディレクトリ
    {
      const root = makeCaller(t, { ref });
      const subDir = path.join(root, ".shared-ci", "aislop");
      makeCanonicalDir(t, { ref, dir: subDir });
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir: subDir,
      });
      assertRed(result, "canonical-invalid", "canonicalDir が root 配下");
      assert.deepEqual(fake.calls, []);
    }

    // 3) canonicalDir がシンボリックリンク経由で root 配下を指す
    {
      const root = makeCaller(t, { ref });
      const subDir = path.join(root, "inside-canonical");
      makeCanonicalDir(t, { ref, dir: subDir });
      const outerLink = path.join(tempDir(t), "link-to-inside");
      symlinkSync(subDir, outerLink, "dir");
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir: outerLink,
      });
      assertRed(result, "canonical-invalid", "symlink 経由で root 配下");
      assert.deepEqual(fake.calls, []);
    }

    // 4) 大文字小文字を区別しない FS でケース違いの root 配下パスも fail-closed
    {
      const root = makeCaller(t, { ref });
      const subDir = path.join(root, "inside-case");
      makeCanonicalDir(t, { ref, dir: subDir });
      const upperSubDir = path.join(root, "INSIDE-CASE");
      if (existsSync(upperSubDir)) {
        const fake = fakeFetch({ refs: [ref] });
        const result = await run(t, root, fake.fetchImpl, {
          actionRepository: "j5ik2o/ci",
          actionRef: ref,
          canonicalDir: upperSubDir,
        });
        assertRed(result, "canonical-invalid", "大文字小文字違いで root 配下");
        assert.deepEqual(fake.calls, []);
      }
    }
  });

  it("ローカル正本ファイルがシンボリックリンク・0 バイト空・欠損なら fail-closed（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";

    // シンボリックリンク
    for (const name of NAMES) {
      const root = makeCaller(t, { ref });
      const canonicalDir = makeCanonicalDir(t, { ref });
      const targetDir = makeCanonicalDir(t, { ref });
      rmSync(path.join(canonicalDir, name));
      symlinkSync(path.join(targetDir, name), path.join(canonicalDir, name));
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir,
      });
      assertRed(result, "canonical-invalid", `symlink: ${name}`);
      assert.deepEqual(fake.calls, []);
    }

    // 0 バイト空ファイル
    for (const name of NAMES) {
      const root = makeCaller(t, { ref });
      const canonicalDir = makeCanonicalDir(t, { ref });
      writeFileSync(path.join(canonicalDir, name), Buffer.alloc(0));
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir,
      });
      assertRed(result, "canonical-invalid", `empty: ${name}`);
      assert.deepEqual(fake.calls, []);
    }

    // 欠損
    for (const name of NAMES) {
      const root = makeCaller(t, { ref });
      const canonicalDir = makeCanonicalDir(t, { ref });
      rmSync(path.join(canonicalDir, name));
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir,
      });
      assertRed(result, "canonical-invalid", `missing: ${name}`);
      assert.deepEqual(fake.calls, []);
    }
  });

  it("ローカル一致経路で scripts/aislop-check-bootstrap.mjs 改ざんを copy-mismatch で検出する（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";
    const tampered = appendLine(canonicalFor(ref)["bootstrap.mjs"]);
    const root = makeCaller(t, { ref, copy: tampered });
    const canonicalDir = makeCanonicalDir(t, { ref });
    const fake = fakeFetch({ refs: [ref] });
    const result = await run(t, root, fake.fetchImpl, {
      actionRepository: "j5ik2o/ci",
      actionRef: ref,
      canonicalDir,
    });
    assertRed(result, "copy-mismatch");
    assert.deepEqual(fake.calls, []);
  });

  it("ローカル一致経路で scripts/aislop-check-pin.json の 3 キーすべてのハッシュ改ざんを pin-mismatch で検出する（fetch 0 回）", async (t) => {
    const ref = "aislop-check-v16";
    for (const name of NAMES) {
      const other = sha256(`tampered pin hash: ${name}`);
      const root = makeCaller(t, {
        ref,
        pin: withFile(pinFor(ref), name, other),
      });
      const canonicalDir = makeCanonicalDir(t, { ref });
      const fake = fakeFetch({ refs: [ref] });
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: ref,
        canonicalDir,
      });
      assertRed(result, "pin-mismatch", name);
      assert.deepEqual(fake.calls, [], `${name}: fetch 0 回`);
    }
  });

  it("pin.ref 形式不正・下限未満は actionRef が一致しても bad-pin で先に失敗する（fetch 0 回）", async (t) => {
    for (const badRef of ["main", "aislop-check-v5"]) {
      const canonical = canonicalFor(REF);
      const root = makeCaller(t, {
        copy: canonical["bootstrap.mjs"],
        pin: { ...pinFor(REF, canonical), ref: badRef },
      });
      const canonicalDir = makeCanonicalDir(t, { files: canonical });
      const fake = lenientFetch(canonical);
      const result = await run(t, root, fake.fetchImpl, {
        actionRepository: "j5ik2o/ci",
        actionRef: badRef,
        canonicalDir,
      });
      assertRed(result, "bad-pin", badRef);
      assert.deepEqual(fake.calls, []);
    }
  });
});
