import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as checker from "./check-aislop.mjs";
import {
  AISLOP_ENV,
  SCAN_TIMEOUT_MS,
  TOOL_SPECIFIERS,
  assertBiomeRuns,
  assertReportShape,
  checkCoverage,
  checkEngines,
  checkReport,
  compareFindings,
  createAislopRequire,
  createProbeTool,
  findUnresolvableTools,
  resolveConfig,
  runChecks,
  scan,
  scanFileCount,
} from "./check-aislop.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const config = resolveConfig([], process.env);

const createFinding = (overrides = {}) => ({
  engine: "code-quality",
  rule: "complexity/file-too-large",
  file: "scripts/example.py",
  message: "File too large",
  ...overrides,
});

const createDiagnostic = (overrides = {}) => ({
  engine: "code-quality",
  rule: "complexity/file-too-large",
  filePath: "scripts/example.py",
  message: "File too large",
  severity: "warning",
  line: 0,
  ...overrides,
});

const createAccepted = (findings) => [{ reason: "理由", findings }];

const diagnosticOf = (finding) =>
  createDiagnostic({
    engine: finding.engine,
    rule: finding.rule,
    filePath: finding.file,
    message: finding.message,
  });

describe("Scala の scan 完了証跡", () => {
  const receipt = JSON.stringify({
    version: 1, completed: ["src/試料.scala"], unreadable: [], rejectedTasks: 0,
  }) + "\n";
  const report = {
    schemaVersion: "1", cliVersion: "0.24.0", score: 100,
    coverage: { supportedFiles: 2, unsupportedFiles: 0 },
    engines: { "ai-slop": { skipped: false, issues: 0 } },
    diagnostics: [],
  };

  async function runScanCase(code, { result = report, status = 0, timeoutMs = 5_000 } = {}) {
    const source = `
      const { writeSync, closeSync } = require("node:fs");
      const receipt = Buffer.from(${JSON.stringify(receipt)});
      const printReport = () => { process.stdout.write(${JSON.stringify(JSON.stringify(result))}); process.exitCode = ${status}; };
      ${code}
    `;
    const messages = [];
    let reads = 0;
    const outcome = await runChecks({
      readList: () => {
        reads += 1;
        return { accepted: [], engines: ["ai-slop"], coverage: { requiredLanguages: [" SCALA "] } };
      },
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: (observeScala) => {
        assert.equal(observeScala, true);
        return checker.spawnScan(process.execPath, ["--eval", source], {
          timeoutMs, maxBuffer: 1024 * 1024, observeScala,
        });
      },
      probeTool: () => true,
      logSuccess: () => {},
      logFailure: (message) => messages.push(message),
    });
    assert.equal(reads, 1);
    return { outcome, messages: messages.join("\n") };
  }

  it("分割した UTF-8 と通常 JSON を結合し、証跡と JSON がどちらから届いても照合する", async () => {
    const receiptFirst = `
      const offset = receipt.indexOf(Buffer.from("試")) + 1;
      writeSync(3, receipt.subarray(0, offset));
      setTimeout(() => { writeSync(3, receipt.subarray(offset)); closeSync(3); }, 30);
      setTimeout(printReport, 60);
    `;
    const jsonFirst = `
      printReport();
      const offset = receipt.indexOf(Buffer.from("試")) + 1;
      writeSync(3, receipt.subarray(0, offset));
      setTimeout(() => { writeSync(3, receipt.subarray(offset)); closeSync(3); }, 30);
    `;
    const results = await Promise.all([runScanCase(receiptFirst), runScanCase(jsonFirst, { status: 1 })]);
    assert.deepEqual(results.map(({ outcome }) => outcome), [0, 0]);
  });

  it("並行実行で別の scan や stderr の同形レコードを受け取らない", async () => {
    const [complete, missing] = await Promise.all([
      runScanCase("printReport(); setTimeout(() => writeSync(3, receipt), 40);"),
      runScanCase("printReport(); process.stderr.write(receipt);"),
    ]);
    assert.equal(complete.outcome, 0);
    assert.equal(missing.outcome, 1);
    assert.match(missing.messages, /完了証跡がありません/);
  });

  it("直接の子が先に終了しても FD の EOF と遅れて届くバイトを待つ", {
    skip: process.platform === "win32",
  }, async () => {
    const result = await runScanCase(`
      printReport();
      writeSync(3, receipt);
      const grandchild = require("node:child_process").spawn(
        process.execPath,
        ["--eval", "setTimeout(() => require('node:fs').writeSync(3, 'trailing'), 80)"],
        { stdio: ["ignore", "ignore", "ignore", 3] }
      );
      grandchild.unref();
    `);
    assert.equal(result.outcome, 1);
    assert.match(result.messages, /終端が不正/);
  });

  it("切断・重複・余剰バイトを拒否する", async () => {
    for (const code of [
      "writeSync(3, receipt.subarray(0, -1));",
      "writeSync(3, receipt); writeSync(3, receipt);",
      "writeSync(3, receipt); writeSync(3, 'x');",
      "writeSync(3, receipt.subarray(0, -1)); writeSync(3, ' \\n');",
      "writeSync(3, '{no}\\n');",
      "writeSync(3, Buffer.from([0xff, 0x0a]));",
    ]) {
      const result = await runScanCase(`printReport(); ${code}`);
      assert.equal(result.outcome, 1);
      assert.match(result.messages, /完了証跡/);
    }
  });

  it("版・型・パス・完了件数・部分失敗を検証する", async () => {
    const valid = JSON.parse(receipt);
    const overrides = [
      { version: 2 },
      { completed: ["src/A.scala", "src/A.scala"] },
      { completed: ["/abs/A.scala"] },
      { completed: ["src/../A.scala"] },
      { completed: ["src/A.SCALA"] },
      { completed: ["src/A.scala", "src/B.scala", "src/C.scala"] },
      { unreadable: ["src/B.sc"] },
      { rejectedTasks: 1 },
      { rejectedTasks: -1 },
      { completed: [] },
    ];
    for (const override of overrides) {
      const record = JSON.stringify({ ...valid, ...override }) + "\n";
      const result = await runScanCase(`printReport(); writeSync(3, ${JSON.stringify(record)});`);
      assert.equal(result.outcome, 1, record);
      assert.match(result.messages, /Scala/);
    }
  });

  it("通常 JSON と状態が合わない結果や異常終了を拒否する", async () => {
    for (const override of [
      { cliVersion: "0.24.1" },
      { engines: { "ai-slop": { skipped: true } } },
      { engines: { "ai-slop": { skipped: false, failed: true } } },
      { coverage: { ...report.coverage, failedEngines: ["ai-slop"] } },
    ]) {
      const result = await runScanCase("printReport(); writeSync(3, receipt);", { result: { ...report, ...override } });
      assert.equal(result.outcome, 1);
      assert.match(result.messages, /通常結果が一致しません/);
    }
    const abnormal = await runScanCase("printReport(); writeSync(3, receipt);", { status: 2 });
    assert.equal(abnormal.outcome, 1);
    assert.match(abnormal.messages, /終了コードが 2/);
    await assert.rejects(runScanCase("process.stdout.write('{'); writeSync(3, receipt);"), /JSON|出力を読めません/);
  });

  it("証跡の上限超過と scan のタイムアウトを拒否する", async () => {
    await assert.rejects(
      runScanCase("printReport(); for (let i = 0; i < 65; i += 1) writeSync(3, Buffer.alloc(65536));"),
      /証跡がサイズ上限を超えました/,
    );
    await assert.rejects(
      runScanCase("printReport(); writeSync(3, receipt); setInterval(() => {}, 60_000);", { timeoutMs: 250 }),
      /scan が制限時間を超えた/,
    );
  });

  it("子だけが終了しても FD を開いたままの子孫がいれば期限で検査を打ち切る", {
    skip: process.platform === "win32",
  }, async () => {
    await assert.rejects(
      runScanCase(`
        printReport();
        writeSync(3, receipt);
        const grandchild = require("node:child_process").spawn(
          process.execPath,
          ["--eval", "setInterval(() => {}, 60_000)"],
          { stdio: ["ignore", "ignore", "ignore", 3] }
        );
        grandchild.unref();
      `, { timeoutMs: 400 }),
      /scan が制限時間を超えた/,
    );
  });

  it("固定 CLI と正本の入口で同じ Scala を解析した場合と除外した場合を区別する", (t) => {
    if (!existsSync(config.aislopCli) || typeof nodeModule.registerHooks !== "function") {
      return t.skip("対応 Node.js と aislop@0.24.0 が必要");
    }
    const version = spawnSync(process.execPath, [config.aislopCli, "--version"], { encoding: "utf8" });
    if (version.stdout?.trim() !== "0.24.0") return t.skip("aislop@0.24.0 が必要");
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-scala-entry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const accepted = path.join(dir, "accepted.json");
    writeFileSync(accepted, JSON.stringify({
      accepted: [],
      engines: ["ai-slop"],
      coverage: { requiredLanguages: [" SCALA "] },
    }));
    writeFileSync(path.join(dir, "Sample.scala"), "object Sample { def value: Int = 42 }\n");
    writeFileSync(path.join(dir, "sample.mjs"), "export const value = 42;\n");
    const runEntry = () => spawnSync(process.execPath, [
      path.join(here, "check-aislop.mjs"), "--root", dir,
      "--accepted", accepted, "--aislop-cli", config.aislopCli,
    ], { cwd: dir, encoding: "utf8", timeout: 30_000 });
    const included = runEntry();
    assert.equal(included.status, 0, included.stderr);
    writeFileSync(path.join(dir, ".aislopignore"), "**/*.scala\n");
    const excluded = runEntry();
    assert.equal(excluded.status, 1, excluded.stdout);
    assert.match(excluded.stderr, /完了したファイルは 0 件/);
  });
});

describe("resolveConfig", () => {
  it("既定ではカレントディレクトリをルートにし、一覧と aislop 本体をその下に置く", () => {
    const resolved = resolveConfig([], {}, "/repo");
    assert.equal(resolved.root, "/repo");
    assert.equal(resolved.acceptedPath, "/repo/scripts/aislop-accepted.json");
    assert.equal(resolved.aislopCli, "/repo/node_modules/aislop/dist/cli.js");
  });

  it("引数が環境変数より優先し、環境変数が既定より優先する", () => {
    const byEnv = resolveConfig(
      [],
      { AISLOP_CHECK_ROOT: "/env-root", AISLOP_CHECK_ACCEPTED: "env.json" },
      "/repo",
    );
    assert.equal(byEnv.root, "/env-root");
    assert.equal(byEnv.acceptedPath, "/env-root/env.json");
    const byArg = resolveConfig(
      ["--root", "/arg-root", "--accepted", "/abs/list.json"],
      { AISLOP_CHECK_ROOT: "/env-root" },
      "/repo",
    );
    assert.equal(byArg.root, "/arg-root");
    assert.equal(byArg.acceptedPath, "/abs/list.json");
  });
});

describe("compareFindings", () => {
  it("一覧にある指摘だけなら、行が変わっても一覧も解消も出さない", () => {
    const result = compareFindings(
      createAccepted([createFinding()]),
      [createDiagnostic({ line: 12 })],
    );
    assert.deepEqual(result, { unlisted: [], resolved: [] });
  });

  it("一覧に無い warn と error を、行番号付きで一覧に無い指摘として返す", () => {
    const finding = createFinding();
    const result = compareFindings(createAccepted([finding]), [
      createDiagnostic(),
      createDiagnostic({ rule: "security/new-function", severity: "error", line: 3 }),
      createDiagnostic({ message: "File too large (other)", line: 5 }),
    ]);
    assert.deepEqual(result.unlisted, [
      { ...finding, rule: "security/new-function", line: 3 },
      { ...finding, message: "File too large (other)", line: 5 },
    ]);
    assert.deepEqual(result.resolved, []);
  });

  it("同じ指摘が一覧の数より多く出たら、超えた分だけを一覧に無い指摘として返す", () => {
    const finding = createFinding();
    const result = compareFindings(createAccepted([finding]), [
      createDiagnostic({ line: 1 }),
      createDiagnostic({ line: 2 }),
    ]);
    assert.deepEqual(result.unlisted, [{ ...finding, line: 2 }]);
    assert.deepEqual(result.resolved, []);
  });

  it("同じ指摘が一覧と同じ数だけ出たら、同数として受け入れる", () => {
    const finding = createFinding();
    const result = compareFindings(createAccepted([finding, finding]), [
      createDiagnostic({ line: 1 }),
      createDiagnostic({ line: 2 }),
    ]);
    assert.deepEqual(result, { unlisted: [], resolved: [] });
  });

  it("規則・ファイル・文言が同じでもエンジンが違えば別の指摘とみなす", () => {
    const finding = createFinding();
    const result = compareFindings(createAccepted([finding]), [
      createDiagnostic({ engine: "lint" }),
    ]);
    assert.deepEqual(result.unlisted, [{ ...finding, engine: "lint", line: 0 }]);
    assert.deepEqual(result.resolved, [finding]);
  });

  it("info の指摘は一覧に無くても報告しない", () => {
    const result = compareFindings([], [createDiagnostic({ severity: "info" })]);
    assert.deepEqual(result.unlisted, []);
  });

  it("一覧にあるのに出なくなった指摘を解消として返す", () => {
    const finding = createFinding();
    assert.deepEqual(compareFindings(createAccepted([finding]), []).resolved, [finding]);
  });

  it("行番号だけが違う指摘は一致し、文言が違えば一致しない（行番号を見ない照合）", () => {
    const finding = createFinding();
    const byLine = compareFindings(createAccepted([finding]), [
      createDiagnostic({ line: 9999 }),
    ]);
    assert.deepEqual(byLine, { unlisted: [], resolved: [] });
    const byMessage = compareFindings(createAccepted([finding]), [
      createDiagnostic({ message: "File too large (limit: 400)" }),
    ]);
    assert.deepEqual(byMessage.unlisted, [
      { ...finding, message: "File too large (limit: 400)", line: 0 },
    ]);
    assert.deepEqual(byMessage.resolved, [finding]);
  });
});

describe("findUnresolvableTools", () => {
  it("すべて解決できれば何も返さない", () => {
    assert.deepEqual(findUnresolvableTools(() => "/resolved"), []);
  });

  it("解決できない道具の名前を TOOL_SPECIFIERS の名前で返す", () => {
    const resolve = (specifier) => {
      if (specifier.startsWith("@biomejs/") || specifier === "knip") {
        throw new Error("MODULE_NOT_FOUND");
      }
      return "/resolved";
    };
    assert.deepEqual(findUnresolvableTools(resolve), ["@biomejs/biome", "knip"]);
  });

  it("aislop が resolve に渡す指定子で問い合わせる", () => {
    const seen = [];
    findUnresolvableTools((specifier) => {
      seen.push(specifier);
      return "/resolved";
    });
    assert.deepEqual(seen, Object.values(TOOL_SPECIFIERS));
  });
});

describe("createProbeTool", () => {
  it("Node の道具は、resolve できなければ未導入を確認できたことにする", () => {
    const probe = createProbeTool({
      resolve: () => {
        throw new Error("MODULE_NOT_FOUND");
      },
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(probe("oxlint"), true);
    const present = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(present("oxlint"), false);
  });

  it("実行ファイルの道具は、ファイルが無い（ENOENT）ときだけ未導入を確認できたことにする", () => {
    const enoent = Object.assign(new Error("spawn ruff ENOENT"), { code: "ENOENT" });
    const absent = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ error: enoent }),
    });
    assert.equal(absent("ruff"), true);
    const present = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(present("ruff"), false);
  });

  it("実行ファイルの道具は、実行権限の不足や起動後の失敗では未導入と見なさない", () => {
    const eacces = Object.assign(new Error("spawn ruff EACCES"), { code: "EACCES" });
    const denied = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ error: eacces }),
    });
    assert.equal(denied("ruff"), false);
    const failing = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 1 }),
    });
    assert.equal(failing("ruff"), false);
  });

  it("確かめる方法が無い道具は、未導入を確認できないものとして扱う", () => {
    const probe = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(probe("unknown-tool"), false);
  });
});

describe("createAislopRequire", () => {
  it("aislop がシンボリックリンクでも、実体の隣にある依存を解決できる", (t) => {
    const base = mkdtempSync(path.join(tmpdir(), "aislop-link-"));
    try {
      const realModules = path.join(base, "real", "node_modules");
      const aislopDist = path.join(realModules, "aislop", "dist");
      mkdirSync(aislopDist, { recursive: true });
      writeFileSync(path.join(aislopDist, "cli.js"), "");
      const oxlintDir = path.join(realModules, "oxlint");
      mkdirSync(oxlintDir, { recursive: true });
      writeFileSync(
        path.join(oxlintDir, "package.json"),
        JSON.stringify({ name: "oxlint", main: "index.js" }),
      );
      writeFileSync(path.join(oxlintDir, "index.js"), "");
      const linkModules = path.join(base, "link", "node_modules");
      mkdirSync(linkModules, { recursive: true });
      try {
        symlinkSync(
          path.join(realModules, "aislop"),
          path.join(linkModules, "aislop"),
          "dir",
        );
      } catch {
        t.skip("シンボリックリンクを作れない環境のため");
        return;
      }
      const cliViaLink = path.join(linkModules, "aislop", "dist", "cli.js");
      const resolved = createAislopRequire(cliViaLink).resolve("oxlint");
      assert.equal(resolved, realpathSync(path.join(oxlintDir, "index.js")));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("scanFileCount と checkCoverage（空振りを防ぐ確認1）", () => {
  it("coverage.supportedFiles を優先し、無ければ summary.files を使う", () => {
    assert.equal(
      scanFileCount({ coverage: { supportedFiles: 170 }, summary: { files: 3 } }),
      170,
    );
    assert.equal(scanFileCount({ summary: { files: 170 } }), 170);
    assert.equal(scanFileCount({}), null);
    assert.equal(scanFileCount({ coverage: { supportedFiles: "170" } }), null);
  });

  it("対象が1件以上あれば通す", () => {
    assert.equal(checkCoverage({ coverage: { supportedFiles: 170 } }), null);
  });

  it("対象が0件なら、空振りとして問題にする", () => {
    assert.match(checkCoverage({ coverage: { supportedFiles: 0 } }), /対象ファイルが 0 件/);
    assert.match(checkCoverage({ summary: { files: 0 } }), /対象ファイルが 0 件/);
  });

  it("対象ファイル数を確認できなければ、空振りの疑いとして問題にする", () => {
    assert.match(checkCoverage({}), /対象ファイル数を確認できません/);
  });
});

describe("checkEngines", () => {
  const absent = () => true;
  const present = () => false;
  const createList = () => ({
    engines: ["lint", "security"],
    missingToolsAllowed: { ruff: "Python の道具が環境に無い" },
    accepted: [],
  });

  it("一覧のエンジンが全部動き、欠けた道具が許したものだけなら何も返さない", () => {
    const problems = checkEngines(
      createList(),
      { lint: { skipped: false, missingTools: ["ruff"] }, security: { skipped: false } },
      [],
      present,
    );
    assert.deepEqual(problems, []);
  });

  it("設定で外されて scan に出ないエンジンを挙げる", () => {
    const problems = checkEngines(createList(), { lint: { skipped: false } }, [], present);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].engine, "security");
    assert.match(problems[0].reason, /^動いていません/);
  });

  it("許していない欠けた道具を問題として挙げる", () => {
    const problems = checkEngines(
      createList(),
      { lint: { skipped: false, missingTools: ["oxlint"] }, security: { skipped: false } },
      [],
      present,
    );
    assert.deepEqual(problems.map((p) => p.engine), ["lint"]);
    assert.match(problems[0].reason, /^道具 oxlint が見つかりません/);
  });

  it("skipped でも、欠けた道具が許可済みで未導入を確認できれば、停止と見なさない", () => {
    const list = createList();
    list.engines = ["format", "lint"];
    const problems = checkEngines(
      list,
      { format: { skipped: true, missingTools: ["ruff"] }, lint: { skipped: false } },
      [],
      absent,
    );
    assert.deepEqual(problems, []);
  });

  it("skipped で、欠けた道具の未導入を確かめられなければ、停止の疑いとして挙げる", () => {
    const list = createList();
    list.engines = ["format", "lint"];
    const problems = checkEngines(
      list,
      { format: { skipped: true, missingTools: ["ruff"] }, lint: { skipped: false } },
      [],
      present,
    );
    assert.equal(problems.length, 1);
    assert.equal(problems[0].engine, "format");
    assert.match(problems[0].reason, /未導入を、検査側で確かめられませんでした/);
  });

  it("skipped で、欠けた道具が許可されていなければ、停止の疑いとして挙げる", () => {
    const list = createList();
    list.engines = ["format", "lint"];
    const problems = checkEngines(
      list,
      { format: { skipped: true, missingTools: ["oxlint"] }, lint: { skipped: false } },
      [],
      absent,
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0].reason, /欠落が許可されていません/);
  });

  it("skipped で、欠けた道具の記録が無ければ、確かめられないものとして挙げる", () => {
    const list = createList();
    list.engines = ["format", "lint"];
    const problems = checkEngines(
      list,
      { format: { skipped: true }, lint: { skipped: false } },
      [],
      absent,
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0].reason, /欠けた道具の記録が無いため/);
  });

  it("一覧にあるエンジンの指摘がすべて出なくなったら、道具停止の疑いとして挙げる", () => {
    const list = createList();
    list.accepted = [{ reason: "理由", findings: [createFinding({ engine: "lint" })] }];
    const problems = checkEngines(
      list,
      { lint: { skipped: false }, security: { skipped: false } },
      [createFinding({ engine: "lint" })],
      present,
    );
    assert.equal(problems.length, 1);
    assert.equal(problems[0].engine, "lint");
    assert.match(problems[0].reason, /一覧にある指摘 1 件がすべて出なくなりました/);
  });

  it("一部だけ出なくなったら道具停止の疑いは挙げない", () => {
    const list = createList();
    const kept = createFinding({ engine: "lint", file: "a.py" });
    const gone = createFinding({ engine: "lint", file: "b.py" });
    list.accepted = [{ reason: "理由", findings: [kept, gone] }];
    const problems = checkEngines(
      list,
      { lint: { skipped: false }, security: { skipped: false } },
      [gone],
      present,
    );
    assert.deepEqual(problems, []);
  });
});

describe("assertReportShape", () => {
  it("読める形なら何もしない", () => {
    assert.doesNotThrow(() =>
      assertReportShape({ schemaVersion: "1", engines: {}, diagnostics: [] }),
    );
  });

  it("schemaVersion が違う、engines や diagnostics が無いときは、何が違うかを書いて投げる", () => {
    assert.throws(
      () => assertReportShape({ schemaVersion: 1, cliVersion: "0.99.0" }),
      /aislop@0\.99\.0[\s\S]*schemaVersion が 1[\s\S]*engines がありません[\s\S]*diagnostics が配列ではありません/,
    );
  });
});

describe("main の失敗終端（spawnSync の結果を差し替えて観測する）", () => {
  const okReport = { schemaVersion: "1", cliVersion: "0.20.1", engines: {}, diagnostics: [] };

  it("biome の起動が終了コード 0 なら throw しない", () => { assert.doesNotThrow(() => assertBiomeRuns({ status: 0, stderr: "" })); });

  it("biome の起動が終了コード 0 でなければ、biome の名前と終了コードを含む Error を投げる", () => {
    assert.throws(() => assertBiomeRuns({ status: 1, stderr: "boom" }), /biome を起動できません（終了コード 1）[\s\S]*boom/);
  });

  it("aislop の起動自体が失敗したら理由付きで throw する", () => { assert.throws(() => scan({ error: new Error("spawn ENOENT") }), /aislop を起動できませんでした: spawn ENOENT/); });

  it("scan の出力が JSON として読めなければ、終了コードと stderr を含む Error を投げる", () => {
    assert.throws(() => scan({ stdout: "not json", status: 1, stderr: "boom" }), /aislop scan --json の出力を読めませんでした（終了コード 1）[\s\S]*boom/);
  });

  it("scan の出力の形が想定と違えば、schemaVersion の値を示して throw する", () => {
    const stdout = JSON.stringify({ schemaVersion: "2", engines: {}, diagnostics: [] });
    assert.throws(() => scan({ stdout, status: 0 }), /想定と違います[\s\S]*schemaVersion が "2"/);
  });

  it("scan の出力が読める形なら report をそのまま返す", () => { assert.deepEqual(scan({ stdout: JSON.stringify(okReport), status: 0 }), okReport); });
});

describe("runChecks（main の結線）", () => {
  const okReport = {
    schemaVersion: "1",
    cliVersion: "0.20.1",
    engines: {},
    diagnostics: [],
    coverage: { supportedFiles: 1 },
  };
  const okScan = () => ({ stdout: JSON.stringify(okReport), status: 0 });
  const baseDeps = {
    readList: () => ({ engines: [], missingToolsAllowed: {}, accepted: [] }),
    resolve: () => "/resolved",
    runBiome: () => ({ status: 0 }),
    runScan: okScan,
    probeTool: () => false,
    acceptedLabel: "scripts/aislop-accepted.json",
    logSuccess: () => {},
    logFailure: () => {},
  };
  const createDeps = (overrides = {}) => ({ ...baseDeps, ...overrides });
  it("道具の resolve が失敗したら、道具名を含む Error を投げて終了コード 1 側に回す", async () => {
    const resolve = (s) => { if (s === "oxlint") throw new Error("MODULE_NOT_FOUND"); return "/resolved"; };
    await assert.rejects(runChecks(createDeps({ resolve })), /道具を解決できません: oxlint/);
  });
  it("biome の起動が失敗したら throw し、scan へ進まない", async () => {
    let scanned = false;
    const deps = createDeps({ runBiome: () => ({ status: 1, stderr: "boom" }), runScan: () => ((scanned = true), okScan()) });
    await assert.rejects(runChecks(deps), /biome を起動できません（終了コード 1）/);
    assert.equal(scanned, false);
  });

  it("失敗理由が無ければ 0 を返し、成功メッセージを出す", async () => {
    const messages = [];
    assert.equal(await runChecks(createDeps({ logSuccess: (m) => messages.push(m) })), 0);
    assert.match(messages[0], /一致します/);
  });

  it("対象ファイルが 0 件の report では、失敗として 1 を返す", async () => {
    const failures = [];
    const deps = createDeps({
      runScan: () => ({
        stdout: JSON.stringify({ ...okReport, coverage: { supportedFiles: 0 } }),
        status: 0,
      }),
      logFailure: (m) => failures.push(m),
    });
    assert.equal(await runChecks(deps), 1);
    assert.match(failures[0], /対象ファイルが 0 件/);
  });
});

describe("checkReport", () => {
  const finding = createFinding();
  const other = createFinding({ file: "scripts/index.py" });
  const lintFinding = createFinding({ engine: "lint", rule: "lint/example-rule", file: "scripts/lint_target.py", message: "Example lint message" });
  const createList = () => ({
    engines: ["lint", "code-quality"],
    missingToolsAllowed: {},
    accepted: [{ reason: "理由", findings: [finding, other] }, { reason: "理由", findings: [lintFinding] }],
  });
  const engines = {
    lint: { issues: 1, skipped: false },
    "code-quality": { issues: 2, skipped: false },
  };
  const coverage = { supportedFiles: 3 };
  const all = [finding, other, lintFinding].map(diagnosticOf);
  const present = () => false;

  it("エンジンが動き、指摘が一覧と一致すれば通る", () => {
    assert.deepEqual(checkReport(createList(), { engines, diagnostics: all, coverage }, present), []);
  });

  it("対象ファイルが 0 件なら、指摘が一致していても落ちる", () => {
    const failures = checkReport(
      createList(),
      { engines, diagnostics: all, coverage: { supportedFiles: 0 } },
      present,
    );
    assert.equal(failures.length, 1);
    assert.match(failures[0], /対象ファイルが 0 件/);
  });

  it("一覧に無い指摘があれば、その指摘を挙げて落ちる", () => {
    const failures = checkReport(createList(), {
      engines,
      diagnostics: [...all, createDiagnostic({ rule: "security/eval" })],
      coverage,
    }, present);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /security\/eval/);
  });

  it("ある指摘だけが出なくなったら、一覧から消すよう求めて落ちる", () => {
    const failures = checkReport(createList(), {
      engines,
      diagnostics: [finding, lintFinding].map(diagnosticOf),
      coverage,
    }, present);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /受け入れ一覧から消してください/);
    assert.match(failures[0], new RegExp(other.file.replace(/[.]/g, "\\.")));
  });

  it("エンジン 1 つ分の指摘がすべて出なくなったら、一覧から消せとは言わず、エンジンの疑いとして落ちる", () => {
    const failures = checkReport(createList(), {
      engines: { ...engines, lint: { issues: 0, skipped: false } },
      diagnostics: [finding, other].map(diagnosticOf),
      coverage,
    }, present);
    const joined = failures.join("\n");
    assert.match(joined, /lint: 一覧にある指摘 1 件がすべて出なくなりました/);
    assert.match(joined, /一覧から指摘を消さずに/);
    assert.doesNotMatch(joined, /受け入れ一覧から消してください/);
  });

  it("エンジンが外されたときは、そのエンジンの分を一覧から消せとは言わない", () => {
    const failures = checkReport(createList(), {
      engines: { "code-quality": engines["code-quality"] },
      diagnostics: [finding, other].map(diagnosticOf),
      coverage,
    }, present);
    const joined = failures.join("\n");
    assert.match(joined, /lint: 動いていません/);
    assert.match(joined, /lint: 一覧にある指摘 1 件がすべて出なくなりました/);
  });
});

describe("受け入れ一覧の形", () => {
  const listPath =
    process.env.AISLOP_CHECK_ACCEPTED ??
    path.join(here, "fixtures", "aislop-accepted.json");
  const list = JSON.parse(readFileSync(listPath, "utf8"));

  it("見るエンジンを挙げ、欠けてよい道具にはそれぞれ理由がある", () => {
    assert.ok(Array.isArray(list.engines) && list.engines.length > 0);
    for (const reason of Object.values(list.missingToolsAllowed ?? {})) {
      assert.match(reason, /\S/);
    }
  });

  it("どの群にも理由と1件以上の指摘があり、指摘は engine・rule・file・message を持つ", () => {
    for (const group of list.accepted) {
      assert.match(group.reason, /\S/);
      assert.ok(group.findings.length > 0);
      for (const finding of group.findings) {
        assert.ok(list.engines.includes(finding.engine));
        const keys = Object.keys(finding)
          .filter((key) => key !== "contextHash")
          .sort();
        assert.deepEqual(keys, [
          "engine",
          "file",
          "message",
          "rule",
        ]);
      }
    }
  });

  it("任意の accepted.contextHash・coverage・scope 欄があればスキーマを満たす", () => {
    assert.equal(typeof checker.validateAcceptedFindings, "function");
    assert.equal(typeof checker.validateCoverageConfig, "function");
    assert.equal(typeof checker.validateScopeConfig, "function");
    assert.deepEqual(checker.validateAcceptedFindings(list.accepted), []);
    if (list.coverage !== undefined) {
      assert.deepEqual(checker.validateCoverageConfig(list.coverage), []);
    }
    if (list.scope !== undefined) {
      assert.deepEqual(checker.validateScopeConfig(list.scope), []);
    }
  });
});

describe("実際の aislop との照合", () => {
  // TOOL_SPECIFIERS で確かめない指定子と、その理由。
  const notChecked = {
    "expo-doctor/package.json": "Expo のプロジェクトでだけ使う",
    "expo-doctor-node20/package.json":
      "Expo のプロジェクトでだけ使う（Node 20 向け互換エイリアス）",
    "typescript/lib/tsc.js": "lint.typecheck が既定の false のままなら使わない",
  };
  const extractResolveSpecifiers = (source) =>
    new Set(
      [
        ...source.matchAll(
          /(?:[\w$]*[Rr]equire[\w$]*|import\.meta)\.resolve\(\s*(["'`])([^"'`]+)\1(?:\s*,|\s*\))/g,
        ),
      ].map((match) => match[2]),
    );
  const checkResolvedSpecifiers = (source) => {
    const specifiers = extractResolveSpecifiers(source);
    const required = Object.values(TOOL_SPECIFIERS);
    const allowed = new Set([...required, ...Object.keys(notChecked)]);
    return {
      missingRequired: required.filter((spec) => !specifiers.has(spec)).sort(),
      unknownSpecifiers: [...specifiers]
        .filter((spec) => !allowed.has(spec))
        .sort(),
    };
  };
  const hasAislop = existsSync(config.aislopCli);

  it("resolve 指定子の照合は import.meta.resolve を含め、未登録指定子と TOOL_SPECIFIERS 欠落を検出する", () => {
    const base = [
      'requireFromAislop.resolve("knip")',
      'esmRequire$2.resolve("@biomejs/biome/package.json")',
      'esmRequire$1.resolve("oxlint")',
      'esmRequire.resolve("typescript/lib/tsc.js")',
    ].join("\n");
    const v0240 = `${base}\nesmRequire.resolve("expo-doctor/package.json")`;
    const v0241 = [
      base,
      'import.meta.resolve("expo-doctor/package.json")',
      'import.meta.resolve("expo-doctor-node20/package.json")',
    ].join("\n");

    assert.deepEqual(checkResolvedSpecifiers(v0240), {
      missingRequired: [],
      unknownSpecifiers: [],
    });
    assert.deepEqual(checkResolvedSpecifiers(v0241), {
      missingRequired: [],
      unknownSpecifiers: [],
    });
    assert.deepEqual(
      checkResolvedSpecifiers(
        `${v0241}\nimport.meta.resolve("unknown-tool/package.json")\nrequire.resolve("extra-tool")`,
      ),
      {
        missingRequired: [],
        unknownSpecifiers: ["extra-tool", "unknown-tool/package.json"],
      },
    );
    assert.deepEqual(
      checkResolvedSpecifiers(v0241.replace('requireFromAislop.resolve("knip")', "")),
      {
        missingRequired: ["knip"],
        unknownSpecifiers: [],
      },
    );
  });

  it("aislop の dist が自分の場所から resolve する道具は、TOOL_SPECIFIERS と確かめない一覧で尽きる", { skip: !hasAislop }, () => {
    const source = readFileSync(config.aislopCli, "utf8");
    assert.deepEqual(checkResolvedSpecifiers(source), {
      missingRequired: [],
      unknownSpecifiers: [],
    });
  });

  it("AISLOP_ENV を渡すと、CI=true の既定の設定でも利用統計を組み立てない", { skip: !hasAislop }, () => {
    const home = mkdtempSync(path.join(tmpdir(), "aislop-home-"));
    const run = (extra) =>
      spawnSync(process.execPath, [config.aislopCli, "rules"], {
        cwd: home,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          CI: "true",
          AISLOP_NO_TELEMETRY: "",
          AISLOP_NO_UPDATE_NOTIFIER: "",
          DO_NOT_TRACK: "",
          AISLOP_TELEMETRY_DEBUG: "1",
          AISLOP_TELEMETRY_DRY_RUN: "1",
          // DRY_RUN が効かなくなっても外へ出ないよう、送信先をつながらない手元の口にする
          AISLOP_POSTHOG_HOST: "http://127.0.0.1:9",
          ...extra,
        },
      }).stderr;
    try {
      assert.match(run({}), /\[telemetry\]/);
      assert.doesNotMatch(run(AISLOP_ENV), /\[telemetry\]/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("scan の制限時間（issue #20）", () => {
  it("既定は600秒で、AISLOP_CHECK_SCAN_TIMEOUT_MS の正の整数だけで上書きできる", () => {
    assert.equal(SCAN_TIMEOUT_MS, 600_000);
    assert.equal(resolveConfig([], {}, "/repo").scanTimeoutMs, 600_000);
    assert.equal(
      resolveConfig([], { AISLOP_CHECK_SCAN_TIMEOUT_MS: "1234" }, "/repo")
        .scanTimeoutMs,
      1234,
    );
    for (const bad of ["abc", "0", "-5", "1.5", ""]) {
      assert.equal(
        resolveConfig([], { AISLOP_CHECK_SCAN_TIMEOUT_MS: bad }, "/repo")
          .scanTimeoutMs,
        600_000,
        `AISLOP_CHECK_SCAN_TIMEOUT_MS=${bad} は既定に戻る`,
      );
    }
  });

  it("scan は ETIMEDOUT を、起動失敗ではなく制限時間の失敗として投げる", () => {
    const error = new Error("spawnSync node ETIMEDOUT");
    error.code = "ETIMEDOUT";
    assert.throws(
      () => scan({ error, stdout: "", stderr: "", status: null }),
      /制限時間を超えたため、失敗にします/,
    );
    const enoent = new Error("spawnSync node ENOENT");
    enoent.code = "ENOENT";
    assert.throws(
      () => scan({ error: enoent, stdout: "", stderr: "", status: null }),
      /起動できませんでした/,
    );
  });

  // 止まった scan を装う偽の aislop 本体の置き場所を作る。偽の本体は、
  // 寝続ける孫プロセスを起動して、その pid を dist の隣へ書き出す。
  const createHungFixture = (base) => {
    const write = (rel, content) => {
      const target = path.join(base, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    write(
      "scripts/aislop-accepted.json",
      JSON.stringify({ engines: ["lint"], missingToolsAllowed: {}, accepted: [] }),
    );
    write(
      "node_modules/aislop/dist/cli.js",
      [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
        'fs.writeFileSync(path.join(__dirname, "grandchild.pid"), String(gc.pid));',
        "setTimeout(() => {}, 30_000);",
        "",
      ].join("\n"),
    );
    // scan 前の解決確認を通すための道具の置き場所。
    write("node_modules/oxlint/package.json", '{"name":"oxlint","version":"0.0.0"}');
    write("node_modules/oxlint/index.js", "");
    write("node_modules/knip/package.json", '{"name":"knip","version":"0.0.0"}');
    write("node_modules/knip/index.js", "");
    write(
      "node_modules/@biomejs/biome/package.json",
      '{"name":"@biomejs/biome","version":"0.0.0"}',
    );
    write("node_modules/@biomejs/biome/bin/biome", 'console.log("1.0.0");\n');
    return path.join(base, "node_modules", "aislop", "dist", "grandchild.pid");
  };
  // 起動役経由でテストが回るとき、呼び出し側向けの AISLOP_CHECK_* が
  // 環境に入っている。fixture の既定解決を使わせるため、その3つを外す。
  const fixtureEnv = (extra) => {
    const env = { ...process.env };
    delete env.AISLOP_CHECK_ROOT;
    delete env.AISLOP_CHECK_ACCEPTED;
    delete env.AISLOP_CHECK_CLI;
    return { ...env, ...extra };
  };
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitUntilDead = async (pid, limitMs = 5_000) => {
    const deadline = Date.now() + limitMs;
    while (isAlive(pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return !isAlive(pid);
  };

  it("止まった scan は制限時間で落ち、孫プロセスも残らない", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aislop-timeout-"));
    try {
      const pidFile = createHungFixture(base);
      const started = Date.now();
      const result = spawnSync(
        process.execPath,
        [path.join(here, "check-aislop.mjs"), "--root", base],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: fixtureEnv({ AISLOP_CHECK_SCAN_TIMEOUT_MS: "300" }),
        },
      );
      const elapsed = Date.now() - started;
      assert.equal(result.status, 1);
      assert.match(result.stderr, /制限時間を超えたため、失敗にします/);
      assert.ok(
        elapsed < 10_000,
        `制限時間300ミリ秒に対し ${elapsed} ミリ秒かかった`,
      );
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が制限時間の後も残っている`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // SIGTERM を無視する孫プロセスを起動する偽の本体。scan 本体は
  // SIGTERM で死ぬが、孫はグループに残ろうとする（issue #24）。
  const createStubbornFixture = (base) => {
    const write = (rel, content) => {
      const target = path.join(base, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    write(
      "scripts/aislop-accepted.json",
      JSON.stringify({ engines: ["lint"], missingToolsAllowed: {}, accepted: [] }),
    );
    write(
      "node_modules/aislop/dist/cli.js",
      [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
        'fs.writeFileSync(path.join(__dirname, "grandchild.pid"), String(gc.pid));',
        "setTimeout(() => {}, 30_000);",
        "",
      ].join("\n"),
    );
    write("node_modules/oxlint/package.json", '{"name":"oxlint","version":"0.0.0"}');
    write("node_modules/oxlint/index.js", "");
    write("node_modules/knip/package.json", '{"name":"knip","version":"0.0.0"}');
    write("node_modules/knip/index.js", "");
    write(
      "node_modules/@biomejs/biome/package.json",
      '{"name":"@biomejs/biome","version":"0.0.0"}',
    );
    write("node_modules/@biomejs/biome/bin/biome", 'console.log("1.0.0");\n');
    return path.join(base, "node_modules", "aislop", "dist", "grandchild.pid");
  };

  it("scan 本体が先に終わっても、SIGTERM を無視する孫プロセスは強制終了で残らない（issue #24）", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aislop-timeout-stubborn-"));
    try {
      const pidFile = createStubbornFixture(base);
      const result = spawnSync(
        process.execPath,
        [path.join(here, "check-aislop.mjs"), "--root", base],
        {
          encoding: "utf8",
          timeout: 15_000,
          env: fixtureEnv({ AISLOP_CHECK_SCAN_TIMEOUT_MS: "300" }),
        },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /制限時間を超えたため、失敗にします/);
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が強制終了の予約の解除で残っている`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("検査が SIGTERM を受けたら、scan の孫プロセスも残らない", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aislop-sigterm-"));
    try {
      const pidFile = createHungFixture(base);
      const checker = spawn(
        process.execPath,
        [path.join(here, "check-aislop.mjs"), "--root", base],
        {
          env: fixtureEnv({ AISLOP_CHECK_SCAN_TIMEOUT_MS: "30000" }),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const closed = new Promise((r) => checker.on("close", r));
      // 孫プロセスの pid が書かれるまで待ってから、検査へ SIGTERM を送る。
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(pidFile), "偽の scan が孫プロセスを起動しなかった");
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      checker.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が SIGTERM の後も残っている`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("aislop 0.22.2 の失敗の記録（issue #47）", () => {
  // 固定例は aislop 0.22.2 の `scan --json` の実出力から、検査が読む所だけを写したもの
  // （elapsed と、diagnostics の検査が読まない欄は除いた）。
  // 出どころ（確かめの報告の生データ <tag>.json）: all-linters-failed は obs1-0222、
  // oxlint-unavailable は obs2u-0222、mixed-linter-failed は obs3-0222、
  // js-real は js-0222（event-store-adapter-js 78e6118）、
  // go-real-missing-tools は go-0222（event-store-adapter-go 0617d79）。
  // kotlin-unsupported は issue #49 のために足したもので、cqrs-es-example-kotlin
  // （933699d、aislop 0.22.2）で流した `npx aislop scan --json` の実出力（終了コード 0）。
  // 別のファイルに置かないのは、bootstrap の test の口が check-aislop.mjs と
  // このファイルだけを取ってきて流すため。
  const AISLOP_0222_REPORTS = {
    "mixed-linter-failed": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: null,
      label: "not scored",
      scoreable: false,
      coverage: {"supportedFiles":2,"unsupportedFiles":0,"dominantUnsupported":null,"scoreable":false,"failedEngines":["lint"]},
      engines: {
        "format": {"issues":0,"skipped":false},
        "lint": {"issues":2,"skipped":false,"failed":true,"skipReason":"golangci-lint failed (exit 3)"},
        "code-quality": {"issues":1,"skipped":false},
        "ai-slop": {"issues":1,"skipped":false},
        "security": {"issues":1,"skipped":false},
      },
      diagnostics: [
        {"filePath":"src/index.js","engine":"lint","rule":"eslint/no-unused-vars","severity":"warning","message":"Variable 'answer' is declared but never used. Unused variables should start with a '_'.","line":1},
        {"filePath":"src/index.js","engine":"lint","rule":"eslint/no-debugger","severity":"warning","message":"`debugger` statement is not allowed","line":2},
        {"filePath":"package.json","engine":"code-quality","rule":"knip/skipped","severity":"info","message":"Unused code check skipped: Knip is not set up in this project","line":0},
        {"filePath":"src/index.js","engine":"ai-slop","rule":"ai-slop/console-leftover","severity":"warning","message":"console.log/debug/info statement left in production code","line":3},
        {"filePath":"package.json","engine":"security","rule":"security/dependency-audit-skipped","severity":"info","message":"Dependency audit skipped (npm audit): lockfile is missing","line":0},
      ],
      summary: {"errors":0,"warnings":3,"fixable":1,"files":2},
    },
    "all-linters-failed": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: null,
      label: "not scored",
      scoreable: false,
      coverage: {"supportedFiles":1,"unsupportedFiles":0,"dominantUnsupported":null,"scoreable":false,"failedEngines":["lint"]},
      engines: {
        "format": {"issues":0,"skipped":false},
        "lint": {"issues":0,"skipped":true,"failed":true,"skipReason":"golangci-lint failed (exit 3)"},
        "code-quality": {"issues":0,"skipped":false},
        "ai-slop": {"issues":0,"skipped":false},
        "security": {"issues":0,"skipped":false},
      },
      diagnostics: [],
      summary: {"errors":0,"warnings":0,"fixable":0,"files":1},
    },
    "oxlint-unavailable": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: null,
      label: "not scored",
      scoreable: false,
      coverage: {"supportedFiles":1,"unsupportedFiles":0,"dominantUnsupported":null,"scoreable":false,"failedEngines":["lint"]},
      engines: {
        "format": {"issues":0,"skipped":false},
        "lint": {"issues":0,"skipped":true,"failed":true,"skipReason":"oxlint is unavailable"},
        "code-quality": {"issues":1,"skipped":false},
        "ai-slop": {"issues":1,"skipped":false},
        "security": {"issues":1,"skipped":false},
      },
      diagnostics: [
        {"filePath":"package.json","engine":"code-quality","rule":"knip/skipped","severity":"info","message":"Unused code check skipped: Knip is not set up in this project","line":0},
        {"filePath":"src/index.js","engine":"ai-slop","rule":"ai-slop/console-leftover","severity":"warning","message":"console.log/debug/info statement left in production code","line":3},
        {"filePath":"package.json","engine":"security","rule":"security/dependency-audit-skipped","severity":"info","message":"Dependency audit skipped (npm audit): lockfile is missing","line":0},
      ],
      summary: {"errors":0,"warnings":1,"fixable":1,"files":1},
    },
    "js-real": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: 87,
      label: "Healthy",
      scoreable: true,
      coverage: {"supportedFiles":281,"unsupportedFiles":0,"dominantUnsupported":null,"scoreable":true},
      engines: {
        "format": {"issues":0,"skipped":false,"missingTools":["ruff"]},
        "lint": {"issues":1,"skipped":false,"missingTools":["ruff"]},
        "code-quality": {"issues":5,"skipped":false},
        "ai-slop": {"issues":6,"skipped":false},
        "security": {"issues":15,"skipped":false},
      },
      diagnostics: [
        {"filePath":"packages/library/src/internal/sqlite-blocking-execution.ts","engine":"lint","rule":"unicorn/no-useless-spread","severity":"warning","message":"Using a spread operator here creates a new array unnecessarily.","line":101},
        {"filePath":"package.json","engine":"code-quality","rule":"knip/skipped","severity":"info","message":"Unused code check skipped: Knip is not set up in this project","line":0},
        {"filePath":"packages/library/src/internal/spanner-migration-plan.ts","engine":"code-quality","rule":"complexity/file-too-large","severity":"warning","message":"File too large (limit: 400, flagged above 441 lines)","line":0},
        {"filePath":"tools/user-docs/check.py","engine":"code-quality","rule":"complexity/file-too-large","severity":"warning","message":"File too large (limit: 400, flagged above 441 lines)","line":0},
        {"filePath":"tools/user-docs/check.py","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":180},
        {"filePath":"packages/library/src/internal/memory-event-store.ts","engine":"code-quality","rule":"code-quality/duplicate-block","severity":"warning","message":"Duplicate code block — extract a shared helper","line":241},
        {"filePath":".github/bump-snapshot-version.js","engine":"ai-slop","rule":"ai-slop/console-leftover","severity":"warning","message":"console.log/debug/info statement left in production code","line":46},
        {"filePath":".github/set-package-version.js","engine":"ai-slop","rule":"ai-slop/console-leftover","severity":"warning","message":"console.log/debug/info statement left in production code","line":34},
        {"filePath":".github/create-release-note-body.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":".github/create-release-note-header.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":".github/next-semver.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":".github/semver-level.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":"packages/library/src/internal/sqlite-layout.ts","engine":"security","rule":"security/shell-injection","severity":"error","message":"Possible shell injection — user input in command execution","line":12},
        {"filePath":"packages/library/src/internal/sqlite-layout.ts","engine":"security","rule":"security/sql-injection","severity":"error","message":"Possible SQL injection — template literal in query","line":12},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"uuid (moderate) — uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"error","message":"js-yaml (high) — JS-YAML: Quadratic-complexity DoS in merge key handling via repeated aliases (4 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"protobufjs (moderate) — protobufjs : Schema-derived names can shadow runtime-significant properties (2 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"@babel/core (low) — @babel/core: Arbitrary File Read via sourceMappingURL Comment","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"error","message":"brace-expansion (high) — brace-expansion: DoS via exponential-time expansion of consecutive non-expanding {} groups (12 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"error","message":"browserslist (high) — Browserslist: Unbounded memory growth (no cache eviction) via distinct query results, leading to eventual OOM (2 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"@opentelemetry/core (moderate) — OpenTelemetry Core: Unbounded memory allocation in W3C Baggage propagation","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"baseline-browser-mapping (moderate) — baseline-browser-mapping process termination on invalid input causes denial of service","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"error","message":"@grpc/grpc-js (high) — @grpc/grpc-js: In certain configurations, getAuthContext can return unauthorized certificates as though they were authorized (2 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"error","message":"undici (high) — undici vulnerable to Denial of Service via unbounded memory in the EventSource parser (8 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"fast-uri (moderate) — fast-uri vulnerable to URI scheme spoofing via percent-encoded scheme decoding (4 advisories)","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"glob (moderate) — Glob: AbortSignal cancellation bypass allows post-timeout filesystem traversal","line":0},
        {"filePath":"package.json","engine":"security","rule":"security/vulnerable-dependency","severity":"warning","message":"minimatch (moderate) — minimatch has potential denial of service via globparts amplification","line":0},
      ],
      summary: {"errors":7,"warnings":19,"fixable":6,"files":281},
    },
    "go-real-missing-tools": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: 96,
      label: "Healthy",
      scoreable: true,
      coverage: {"supportedFiles":224,"unsupportedFiles":0,"dominantUnsupported":null,"scoreable":true},
      engines: {
        "format": {"issues":0,"skipped":false,"missingTools":["ruff"]},
        "lint": {"issues":0,"skipped":true,"skipReason":"missing tools: ruff, golangci-lint","missingTools":["ruff","golangci-lint"]},
        "code-quality": {"issues":15,"skipped":false},
        "ai-slop": {"issues":7,"skipped":false},
        "security": {"issues":0,"skipped":false},
      },
      diagnostics: [
        {"filePath":"bigtable/persist_event.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":33},
        {"filePath":"bigtable/persist_event.go","engine":"code-quality","rule":"complexity/too-many-params","severity":"warning","message":"Function has too many parameters (max: 6)","line":184},
        {"filePath":"internal/apisurface/check.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":293},
        {"filePath":"internal/conformance/manifest.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":53},
        {"filePath":"internal/conformance/observation.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":15},
        {"filePath":"internal/conformance/observation.go","engine":"code-quality","rule":"complexity/too-many-params","severity":"warning","message":"Function has too many parameters (max: 6)","line":15},
        {"filePath":"internal/conformance/scenario.go","engine":"code-quality","rule":"complexity/file-too-large","severity":"warning","message":"File too large (limit: 600, flagged above 660 lines)","line":0},
        {"filePath":"internal/conformance/scenario.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":97},
        {"filePath":"internal/conformance/scenario_runner.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":28},
        {"filePath":"internal/dynamodbtest/request_observation.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":105},
        {"filePath":"internal/dynamodbtest/retention.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":29},
        {"filePath":"spanner/layout.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":106},
        {"filePath":"spanner/layout.go","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":198},
        {"filePath":"tools/user-docs/check.py","engine":"code-quality","rule":"complexity/file-too-large","severity":"warning","message":"File too large (limit: 400, flagged above 441 lines)","line":0},
        {"filePath":"tools/user-docs/check.py","engine":"code-quality","rule":"complexity/function-too-long","severity":"warning","message":"Function too long (limit: 80, flagged above 88 lines)","line":180},
        {"filePath":".github/create-release-note-body.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":".github/create-release-note-header.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":".github/next-semver.py","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (decorative separator)","line":2},
        {"filePath":"bigtable/persist_event.go","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (phase/section header)","line":80},
        {"filePath":"bigtable/persist_event.go","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (phase/section header)","line":95},
        {"filePath":"bigtable/persist_event.go","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (phase/section header)","line":107},
        {"filePath":"internal/conformance/doc.go","engine":"ai-slop","rule":"ai-slop/narrative-comment","severity":"warning","message":"Narrative comment block (justification prose)","line":1},
      ],
      summary: {"errors":0,"warnings":22,"fixable":7,"files":224},
    },
    "kotlin-unsupported": {
      schemaVersion: "1",
      cliVersion: "0.22.2",
      version: "0.22.2",
      score: null,
      label: "not scored",
      scoreable: false,
      coverage: {"supportedFiles":2,"unsupportedFiles":88,"dominantUnsupported":"Kotlin","scoreable":false},
      engines: {
        "format": {"issues":0,"skipped":false},
        "lint": {"issues":0,"skipped":false},
        "code-quality": {"issues":2,"skipped":false},
        "ai-slop": {"issues":0,"skipped":false},
        "security": {"issues":0,"skipped":false},
      },
      diagnostics: [
        {"filePath":"package.json","engine":"code-quality","rule":"knip/skipped","severity":"info","message":"Unused code check skipped: Knip is not set up in this project","line":0},
        {"filePath":"scripts/aislop-check-bootstrap.mjs","engine":"code-quality","rule":"complexity/file-too-large","severity":"warning","message":"File too large (limit: 400, flagged above 441 lines)","line":0},
      ],
      summary: {"errors":0,"warnings":1,"fixable":0,"files":2},
    },
  };
  const readFixture = (name) => structuredClone(AISLOP_0222_REPORTS[name]);
  // scan の終了コード（同じ生データの <tag>.code の値）。
  const SCAN_STATUS = {
    "all-linters-failed": 1,
    "oxlint-unavailable": 1,
    "mixed-linter-failed": 1,
    "js-real": 1,
    "go-real-missing-tools": 0,
    "kotlin-unsupported": 0,
  };
  // 一覧は、確かめのときと同じく warn 以上の指摘をそのまま受け入れて作る。
  // 指摘の照合では落ちない形にして、エンジンと点と終了コードの読み方だけを見る。
  const listFor = (report) => ({
    engines: Object.keys(report.engines),
    missingToolsAllowed: {
      ruff: "テスト用: この環境には導入しない",
      "golangci-lint": "テスト用: この環境には導入しない",
    },
    accepted: [
      {
        reason: "テスト用: 0.22.2 の出力をそのまま受け入れる",
        findings: report.diagnostics
          .filter((d) => d.severity === "error" || d.severity === "warning")
          .map((d) => ({
            engine: d.engine,
            rule: d.rule,
            file: d.filePath,
            message: d.message,
          })),
      },
    ],
  });
  // ruff は実行ファイルの有無で未導入を確かめられるが、golangci-lint は確かめる方法が無い
  // （createProbeTool の今の扱い）。
  const probeLikeCreateProbeTool = (tool) => tool === "ruff";
  const absentAll = () => true;
  // 道具の解決と biome の起動は通る（scan の前の確かめを通った後の、JSON の側を見る）。
  const runWith = async (report, { status, probeTool = probeLikeCreateProbeTool } = {}) => {
    const successes = [];
    const failures = [];
    const code = await runChecks({
      readList: () => listFor(report),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({ stdout: JSON.stringify(report), stderr: "", status }),
      probeTool,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: (m) => successes.push(m),
      logFailure: (m) => failures.push(m),
    });
    return { code, successes, failures, output: [...successes, ...failures].join("\n") };
  };
  const runFixture = (name, options = {}) =>
    runWith(readFixture(name), { status: SCAN_STATUS[name], ...options });
  // mixed-linter-failed から、エンジンの記録の failed と skipReason だけを消す。
  // 点を伏せたこと（score: null・scoreable: false・coverage.failedEngines）は残る。
  const withoutEngineFailure = () => {
    const report = readFixture("mixed-linter-failed");
    const { failed, skipReason, ...lint } = report.engines.lint;
    assert.equal(failed, true);
    assert.equal(skipReason, "golangci-lint failed (exit 3)");
    return { ...report, engines: { ...report.engines, lint } };
  };

  describe("一部のリンターだけ失敗（lint: skipped false・failed true）", () => {
    it("checkEngines は lint を問題に挙げ、理由に skipReason を出す", () => {
      const report = readFixture("mixed-linter-failed");
      const problems = checkEngines(
        listFor(report),
        report.engines,
        [],
        absentAll,
      );
      const lint = problems.filter((p) => p.engine === "lint");
      assert.equal(lint.length, 1, JSON.stringify(problems));
      assert.match(lint[0].reason, /golangci-lint failed \(exit 3\)/);
    });

    it("指摘が一覧と一致しても、終了コード 1 で落ち、説明に skipReason を出す", async () => {
      const { code, output } = await runFixture("mixed-linter-failed");
      assert.equal(code, 1, output);
      assert.match(output, /lint/);
      assert.match(output, /golangci-lint failed \(exit 3\)/);
      assert.doesNotMatch(output, /一致します/);
    });
  });

  describe("全部のリンターが失敗（lint: skipped true・failed true）", () => {
    it("checkEngines の理由は failed の理由で、欠けた道具の記録が無い skipped とは言わない", () => {
      const report = readFixture("all-linters-failed");
      const problems = checkEngines(
        listFor(report),
        report.engines,
        [],
        absentAll,
      );
      const lint = problems.filter((p) => p.engine === "lint");
      assert.equal(lint.length, 1, JSON.stringify(problems));
      assert.match(lint[0].reason, /golangci-lint failed \(exit 3\)/);
      assert.doesNotMatch(lint[0].reason, /欠けた道具の記録が無い/);
    });

    it("終了コード 1 で落ち、説明は failed の理由になる", async () => {
      const { code, output } = await runFixture("all-linters-failed");
      assert.equal(code, 1, output);
      assert.match(output, /golangci-lint failed \(exit 3\)/);
      assert.doesNotMatch(output, /欠けた道具の記録が無い/);
    });
  });

  describe("oxlint が解決できない（lint: failed true・skipReason oxlint is unavailable）", () => {
    it("scan の前の道具の解決を通った後でも、JSON の失敗の記録で落ち、その理由を出す", async () => {
      const { code, output } = await runFixture("oxlint-unavailable");
      assert.equal(code, 1, output);
      assert.match(output, /oxlint is unavailable/);
      assert.doesNotMatch(output, /欠けた道具の記録が無い/);
      assert.doesNotMatch(output, /道具を解決できません/);
    });
  });

  describe("点を伏せた結果（エンジンの記録に failed が無い形）", () => {
    it("score: null・scoreable: false なら、指摘が一致しても落ち、coverage.failedEngines を名指しする", async () => {
      const report = withoutEngineFailure();
      assert.equal(report.score, null);
      assert.equal(report.scoreable, false);
      assert.deepEqual(report.coverage.failedEngines, ["lint"]);
      const failures = checkReport(listFor(report), report, absentAll);
      assert.ok(failures.length > 0, "点を伏せた結果が通った");
      assert.match(failures.join("\n"), /lint/);
      const run = await runWith(report, { status: 1, probeTool: absentAll });
      assert.equal(run.code, 1, run.output);
    });

    it("score が null なら、scoreable と failedEngines が無くても落ちる", () => {
      const base = withoutEngineFailure();
      const { failedEngines, ...coverage } = base.coverage;
      assert.deepEqual(failedEngines, ["lint"]);
      const report = {
        ...base,
        scoreable: true,
        coverage: { ...coverage, scoreable: true },
      };
      assert.equal(report.score, null);
      assert.ok(
        checkReport(listFor(report), report, absentAll).length > 0,
        "score: null の結果が通った",
      );
    });

    it("scoreable が false なら、score が数でも落ちる", () => {
      const report = { ...withoutEngineFailure(), score: 84 };
      assert.equal(report.scoreable, false);
      assert.ok(
        checkReport(listFor(report), report, absentAll).length > 0,
        "scoreable: false の結果が通った",
      );
    });
  });

  describe("scan の終了コード", () => {
    // 0.22.2 の scan は、終了コードを computeScanExitCode（0 か 1）だけで決める。
    // 1 は失敗したエンジン・error の指摘・設定（ci.failBelow・ci.failOnMissingTools・
    // baseline）のどれでも立つので、1 だけでは落とさない。0 でも 1 でもない終了は
    // aislop の判定の外で終わったものなので、JSON が読めて一覧と一致しても落とす。
    for (const status of [2, null]) {
      it(`終了コード ${status} は、JSON が読めて一覧と一致しても落とす`, async () => {
        const { code, output } = await runFixture("js-real", { status });
        assert.equal(code, 1, output);
        assert.doesNotMatch(output, /一致します/);
      });
    }
  });

  describe("今の扱いを変えない（回帰）", () => {
    it("JS の実プロジェクトの形（終了コード 1・score 87・error 7 件・一覧と一致）は通る", async () => {
      const report = readFixture("js-real");
      assert.equal(report.score, 87);
      assert.equal(report.summary.errors, 7);
      const { code, output } = await runFixture("js-real");
      assert.equal(code, 0, output);
      assert.match(output, /aislop@0\.22\.2 の warn 以上の指摘は、scripts\/aislop-accepted\.json と一致します/);
    });

    it("Go の実プロジェクトの形で、golangci-lint の未導入を確かめられなければ、今の理由で落ちる", async () => {
      const report = readFixture("go-real-missing-tools");
      assert.equal(report.engines.lint.skipReason, "missing tools: ruff, golangci-lint");
      assert.equal(report.engines.lint.failed, undefined);
      const { code, output } = await runFixture("go-real-missing-tools");
      assert.equal(code, 1, output);
      assert.match(output, /lint: skipped になりました。欠けた道具 golangci-lint の未導入を、検査側で確かめられませんでした/);
    });

    it("Go の実プロジェクトの形で、欠けた道具の未導入をすべて確かめられれば通る", async () => {
      const { code, output } = await runFixture("go-real-missing-tools", { probeTool: absentAll });
      assert.equal(code, 0, output);
      assert.match(output, /一致します/);
    });
  });

  describe("言語に対応していないための点なし（issue #49）", () => {
    // 0.22.2 は点を伏せた理由を JSON の次の欄で分けて出す（dist/json-*.js の buildJsonOutput、
    // dist/index.js の deriveScanCoverage）。score・label・scoreable は理由によらず同じ
    // （null・"not scored"・false）なので、理由の見分けには使えない。
    // - エンジンの失敗: coverage.failedEngines（失敗したときだけ出る）と engines.<名前>.failed。
    // - 対応していない言語: failedEngines も failed も無く、coverage.unsupportedFiles が
    //   10 以上かつ supportedFiles の3倍より多い（dominantUnsupported にその言語）。
    const kotlin = () => readFixture("kotlin-unsupported");
    // 混在の実出力（mixed-linter-failed）の lint の失敗の記録。
    const mixedLintFailure = () => {
      const { failed, skipReason } = readFixture("mixed-linter-failed").engines.lint;
      return { failed, skipReason };
    };

    it("固定例は、点が無く、エンジンの失敗の記録も無い形である", () => {
      const report = kotlin();
      assert.equal(report.score, null);
      assert.equal(report.label, "not scored");
      assert.equal(report.scoreable, false);
      assert.equal(report.coverage.scoreable, false);
      assert.equal(report.coverage.dominantUnsupported, "Kotlin");
      assert.equal(Object.hasOwn(report.coverage, "failedEngines"), false);
      for (const [name, engine] of Object.entries(report.engines)) {
        assert.equal(engine.failed, undefined, name);
        assert.equal(engine.skipped, false, name);
      }
    });

    it("エンジンが失敗しておらず、指摘が一覧と一致すれば、checkReport は通す", () => {
      const report = kotlin();
      assert.deepEqual(checkReport(listFor(report), report, absentAll), []);
    });

    it("runChecks は終了コード 0 を返し、一致したと出す", async () => {
      const { code, output } = await runFixture("kotlin-unsupported");
      assert.equal(code, 0, output);
      assert.match(output, /aislop@0\.22\.2 の warn 以上の指摘は、scripts\/aislop-accepted\.json と一致します/);
      assert.doesNotMatch(output, /点が付いていません/);
    });

    it("score が null なのに scoreable が欠けていれば、失敗の記録が無くても落とす（形の食い違い）", () => {
      // 0.22.2 の buildJsonOutput では score が null になるのは scoreable が false のときだけなので、
      // scoreable の欠けた点なしは出ない形である。言語に対応していないための点なしとは見なさない。
      const { scoreable, ...report } = kotlin();
      assert.equal(scoreable, false);
      assert.equal(report.score, null);
      const failures = checkReport(listFor(report), report, absentAll);
      assert.ok(failures.length > 0, "scoreable の欠けた点なしの結果が通った");
      assert.match(failures.join("\n"), /scoreable/);
    });

    it("点なしでも、一覧に無い指摘は今までどおり落とす", async () => {
      const report = kotlin();
      const list = listFor(report);
      list.accepted = [];
      const failures = checkReport(list, report, absentAll);
      assert.ok(failures.length > 0, "一覧に無い指摘が通った");
      assert.match(failures.join("\n"), /受け入れ一覧に無い warn 以上の指摘が 1 件あります/);
    });

    // 次の2つの固定例は、Kotlin の実出力に、混在の実出力（mixed-linter-failed）の
    // lint の failed・skipReason と coverage.failedEngines を足して作ったもの（実出力そのものではない）。
    it("同じ Kotlin の形でも、lint が failed（failedEngines あり）なら落とし、説明に失敗したエンジンを出す", async () => {
      const base = kotlin();
      const report = {
        ...base,
        coverage: { ...base.coverage, failedEngines: ["lint"] },
        engines: { ...base.engines, lint: { ...base.engines.lint, ...mixedLintFailure() } },
      };
      const failures = checkReport(listFor(report), report, absentAll);
      assert.ok(failures.length > 0, "失敗したエンジンのある点なしの結果が通った");
      const joined = failures.join("\n");
      assert.match(joined, /lint/);
      assert.match(joined, /golangci-lint failed \(exit 3\)/);
      const run = await runWith(report, { status: 1, probeTool: absentAll });
      assert.equal(run.code, 1, run.output);
      assert.doesNotMatch(run.output, /一致します/);
    });

    it("同じ Kotlin の形で、coverage.failedEngines だけがあっても落とし、そのエンジンを名指しする", () => {
      const base = kotlin();
      const report = { ...base, coverage: { ...base.coverage, failedEngines: ["lint"] } };
      const failures = checkReport(listFor(report), report, absentAll);
      assert.ok(failures.length > 0, "coverage.failedEngines のある点なしの結果が通った");
      assert.match(failures.join("\n"), /lint/);
    });

    it("同じ Kotlin の形で、engines.<名前>.failed だけがあっても落とす", () => {
      const base = kotlin();
      const report = {
        ...base,
        engines: { ...base.engines, lint: { ...base.engines.lint, ...mixedLintFailure() } },
      };
      const failures = checkReport(listFor(report), report, absentAll);
      assert.ok(failures.length > 0, "engines.lint.failed のある点なしの結果が通った");
      assert.match(failures.join("\n"), /lint: failed になりました。golangci-lint failed \(exit 3\)/);
    });

    describe("失敗したエンジンの実出力は、今までどおり落とし、説明に失敗したエンジンを出す（回帰）", () => {
      for (const [name, reason] of [
        ["mixed-linter-failed", /golangci-lint failed \(exit 3\)/],
        ["all-linters-failed", /golangci-lint failed \(exit 3\)/],
        ["oxlint-unavailable", /oxlint is unavailable/],
      ]) {
        it(name, async () => {
          const report = readFixture(name);
          assert.deepEqual(report.coverage.failedEngines, ["lint"]);
          const failures = checkReport(listFor(report), report, absentAll);
          assert.ok(failures.length > 0, `${name} が通った`);
          assert.match(failures.join("\n"), /lint: failed になりました/);
          assert.match(failures.join("\n"), reason);
          const { code, output } = await runFixture(name, { probeTool: absentAll });
          assert.equal(code, 1, output);
          assert.doesNotMatch(output, /一致します/);
        });
      }

      it("score null で coverage.failedEngines があり、エンジンの記録に failed が無い形も落とし、そのエンジンを名指しする", () => {
        const report = withoutEngineFailure();
        assert.equal(report.score, null);
        assert.deepEqual(report.coverage.failedEngines, ["lint"]);
        const failures = checkReport(listFor(report), report, absentAll);
        assert.ok(failures.length > 0, "failedEngines のある点なしの結果が通った");
        assert.match(failures.join("\n"), /lint/);
      });
    });

    it("点の付くふつうの結果（JS の実物の形）は、今までどおり通す（回帰）", () => {
      const report = readFixture("js-real");
      assert.deepEqual(checkReport(listFor(report), report, absentAll), []);
    });

    describe("点なしでも、エンジンの記録の確かめは弱めない（回帰）", () => {
      it("一覧にあるエンジンの記録が無ければ落とす", () => {
        const base = kotlin();
        const { lint, ...engines } = base.engines;
        assert.ok(lint);
        const report = { ...base, engines };
        const failures = checkReport(listFor(base), report, absentAll);
        assert.match(failures.join("\n"), /lint: 動いていません/);
      });

      it("skipped で欠けた道具の記録が無ければ落とす", () => {
        const base = kotlin();
        const report = {
          ...base,
          engines: { ...base.engines, lint: { ...base.engines.lint, skipped: true } },
        };
        const failures = checkReport(listFor(report), report, absentAll);
        assert.match(failures.join("\n"), /lint: skipped になりました。欠けた道具の記録が無いため/);
      });

      it("skipped で欠けた道具の未導入を確かめられなければ落とす", () => {
        const base = kotlin();
        const report = {
          ...base,
          engines: {
            ...base.engines,
            lint: { ...base.engines.lint, skipped: true, missingTools: ["golangci-lint"] },
          },
        };
        const failures = checkReport(listFor(report), report, probeLikeCreateProbeTool);
        assert.match(failures.join("\n"), /lint: skipped になりました。欠けた道具 golangci-lint の未導入を、検査側で確かめられませんでした/);
      });
    });
  });
});

describe("言語別カバレッジと scope 整合性の検査（issue #59・#28・#54）", () => {
  const EXPECTED_EXCLUDED_SOURCE_DIRECTORIES = [
    "node_modules",
    "dist",
    "build",
    ".git",
    ".agents",
    ".pnpm-store",
    ".yarn",
    "bower",
    "bower_components",
    "jspm_packages",
    "schemaspy",
    "generated",
    "__generated__",
    "auto-generated",
    "vendor",
    "vendors",
    "_vendor",
    "vendored",
    "third_party",
    "third-party",
    "3rdparty",
    "examples",
    "example",
    "demos",
    "demo",
    "bench",
    "benches",
    "benchmarks",
    "fixtures",
    "fixture",
    "stories",
    "story",
    "storybook",
    "__stories__",
    "samples",
    "sample",
    "tutorials",
    "tutorial",
    "code_samples",
    "code-samples",
    "notebooks",
    "tests",
    "test",
    "testdata",
    "e2e",
    "__tests__",
    "__test__",
    "spec",
    "__mocks__",
    "test_data",
    ".next",
    ".nuxt",
    ".wasp",
    "coverage",
    ".turbo",
    "test-outputs",
    ".bundle",
  ];

  const okReportBase = (overrides = {}) => ({
    schemaVersion: "1",
    cliVersion: "0.22.2",
    score: 95,
    scoreable: true,
    engines: {
      format: { issues: 0, skipped: false },
      lint: { issues: 0, skipped: false },
      "code-quality": { issues: 0, skipped: false },
      "ai-slop": { issues: 0, skipped: false },
      security: { issues: 0, skipped: false },
    },
    diagnostics: [],
    coverage: {
      supportedFiles: 10,
      unsupportedFiles: 0,
      dominantUnsupported: null,
      scoreable: true,
    },
    ...overrides,
  });

  const baseList = (overrides = {}) => ({
    engines: ["format", "lint", "code-quality", "ai-slop", "security"],
    missingToolsAllowed: {},
    accepted: [],
    ...overrides,
  });

  const mockScopeDeps = (files, { headers = {}, deleted = [], lstatMap = {}, gitStatus = 0 } = {}) => ({
    runGit: (args) => {
      if (args.includes("--deleted")) {
        return { status: 0, stdout: deleted.length > 0 ? `${deleted.join("\0")}\0` : "", stderr: "" };
      }
      if (gitStatus !== 0) {
        return { status: gitStatus, stdout: "", stderr: "fatal: not a git repository" };
      }
      return { status: 0, stdout: files.length > 0 ? `${files.join("\0")}\0` : "", stderr: "" };
    },
    lstat: (absPath) => {
      const rel = path.relative("/repo", absPath).split(path.sep).join("/");
      if (Object.hasOwn(lstatMap, rel)) {
        const entry = lstatMap[rel];
        if (entry instanceof Error) throw entry;
        return entry;
      }
      if (rel === ".aislopignore" && !files.includes(rel)) {
        throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
      }
      return { isSymbolicLink: () => false, isFile: () => true };
    },
    readHeader: (absPath) => {
      const rel = path.relative("/repo", absPath).split(path.sep).join("/");
      return headers[rel] ?? "export const ok = 1;\n";
    },
  });

  describe("A. #28 言語別カバレッジ・未解析言語", () => {
    it("1. requiredLanguages に一致する dominantUnsupported があれば失敗し、言語名と件数を出す", () => {
      const report = okReportBase({
        coverage: { supportedFiles: 20, unsupportedFiles: 228, dominantUnsupported: "Scala", scoreable: false },
      });
      const problem = checkCoverage(report, { requiredLanguages: ["Scala"] });
      assert.ok(problem !== null, "Scala 未解析が通過した");
      assert.match(problem, /Scala/);
      assert.match(problem, /20/);
      assert.match(problem, /228/);
    });

    it("2. requiredLanguages: ['Kotlin'] で kotlin-unsupported の実出力形を exit 1 にする", async () => {
      const report = {
        schemaVersion: "1",
        cliVersion: "0.22.2",
        score: null,
        label: "not scored",
        scoreable: false,
        coverage: { supportedFiles: 2, unsupportedFiles: 88, dominantUnsupported: "Kotlin", scoreable: false },
        engines: {
          format: { issues: 0, skipped: false },
          lint: { issues: 0, skipped: false },
          "code-quality": { issues: 0, skipped: false },
          "ai-slop": { issues: 0, skipped: false },
          security: { issues: 0, skipped: false },
        },
        diagnostics: [],
      };
      const failures = [];
      const code = await runChecks({
        readList: () => baseList({ coverage: { requiredLanguages: ["Kotlin"] } }),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(report), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: () => {},
        logFailure: (m) => failures.push(m),
      });
      assert.equal(code, 1);
      assert.match(failures.join("\n"), /Kotlin/);
    });

    it("3. dominantUnsupported が null でも unsupportedFiles > 0 なら既定 maxUnsupportedRatio=0 超過で失敗する", () => {
      const report = okReportBase({
        coverage: { supportedFiles: 100, unsupportedFiles: 5, dominantUnsupported: null, scoreable: true },
      });
      const problem = checkCoverage(report, { requiredLanguages: ["Scala"] });
      assert.ok(problem !== null, "少数未解析が通過した");
      assert.match(problem, /5/);
    });

    it("3b. report.coverage.languages が存在するとき、要求言語の supported===0 または unsupported>0 で失敗する", () => {
      const report = okReportBase({
        coverage: {
          supportedFiles: 100,
          unsupportedFiles: 0,
          dominantUnsupported: null,
          languages: { TypeScript: { supported: 100, unsupported: 0 }, Scala: { supported: 0, unsupported: 2 } },
        },
      });
      const problem = checkCoverage(report, { requiredLanguages: ["Scala"] });
      assert.ok(problem !== null);
      assert.match(problem, /Scala/);
    });

    it("3c. report.coverage.languages の件数が負数・NaN・無限大・小数・非数値なら fail-closed で失敗する", () => {
      const badCounts = [
        { supported: -1, unsupported: 0 },
        { supported: Number.NaN, unsupported: 0 },
        { supported: Number.POSITIVE_INFINITY, unsupported: 0 },
        { supported: 0.5, unsupported: 0 },
        { supported: "1", unsupported: 0 },
        { supported: 2, unsupported: -1 },
        { supported: 2, unsupported: Number.NaN },
        { supported: 2, unsupported: Number.NEGATIVE_INFINITY },
        { supported: 2, unsupported: "0" },
      ];
      for (const counts of badCounts) {
        const report = okReportBase({
          coverage: {
            supportedFiles: 10,
            unsupportedFiles: 0,
            dominantUnsupported: null,
            languages: { TypeScript: { supported: 10, unsupported: 0 }, Rust: counts },
          },
        });
        const problem = checkCoverage(report, { requiredLanguages: ["Rust"] });
        assert.ok(problem !== null, `不正件数 ${JSON.stringify(counts)} が通過した`);
        assert.match(problem, /Rust/);
      }
      const validReport = okReportBase({
        coverage: {
          supportedFiles: 12,
          unsupportedFiles: 0,
          dominantUnsupported: null,
          languages: { TypeScript: { supported: 10, unsupported: 0 }, Rust: { supported: 2, unsupported: 0 } },
        },
      });
      assert.equal(checkCoverage(validReport, { requiredLanguages: ["Rust"] }), null);
    });

    it("3d. 非 Scala の requiredLanguages / allowedDominantUnsupported でも前後空白を正規化して照合する", async () => {
      const kotlinDominant = okReportBase({
        coverage: { supportedFiles: 2, unsupportedFiles: 10, dominantUnsupported: "Kotlin", scoreable: false },
      });
      const dominantProblem = checkCoverage(kotlinDominant, { requiredLanguages: [" Kotlin "] });
      assert.ok(dominantProblem !== null, "前後空白つき requiredLanguages が未解析言語を見逃した");
      assert.match(dominantProblem, /要求言語 Kotlin が未解析です/);

      const kotlinBreakdownFail = okReportBase({
        coverage: {
          supportedFiles: 1,
          unsupportedFiles: 3,
          dominantUnsupported: null,
          languages: { TypeScript: { supported: 1, unsupported: 0 }, Kotlin: { supported: 0, unsupported: 3 } },
        },
      });
      const breakdownProblem = checkCoverage(kotlinBreakdownFail, { requiredLanguages: [" Kotlin "] });
      assert.ok(breakdownProblem !== null);
      assert.match(breakdownProblem, /要求言語 Kotlin の解析が不足しています/);

      const kotlinBreakdownOk = okReportBase({
        coverage: {
          supportedFiles: 2,
          unsupportedFiles: 0,
          dominantUnsupported: null,
          languages: { Kotlin: { supported: 2, unsupported: 0 } },
        },
      });
      assert.equal(checkCoverage(kotlinBreakdownOk, { requiredLanguages: [" Kotlin "] }), null);

      assert.equal(checkCoverage(kotlinDominant, { allowedDominantUnsupported: [" Kotlin "] }), null);
      const rustDominant = okReportBase({
        coverage: { supportedFiles: 2, unsupportedFiles: 10, dominantUnsupported: "Rust", scoreable: false },
      });
      assert.ok(checkCoverage(rustDominant, { allowedDominantUnsupported: [" Kotlin "] }) !== null);

      const failures = [];
      const code = await runChecks({
        readList: () => baseList({ coverage: { requiredLanguages: [" Kotlin "] } }),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(kotlinDominant), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: () => {},
        logFailure: (m) => failures.push(m),
      });
      assert.equal(code, 1);
      assert.match(failures.join("\n"), /要求言語 Kotlin が未解析です/);
    });

    it("4. maxUnsupportedRatio: 0.1 で比率 0.2 は失敗し、比率 0.05 は通る", () => {
      const failReport = okReportBase({
        coverage: { supportedFiles: 80, unsupportedFiles: 20, dominantUnsupported: null },
      });
      const passReport = okReportBase({
        coverage: { supportedFiles: 95, unsupportedFiles: 5, dominantUnsupported: null },
      });
      assert.ok(checkCoverage(failReport, { maxUnsupportedRatio: 0.1 }) !== null);
      assert.equal(checkCoverage(passReport, { maxUnsupportedRatio: 0.1 }), null);
    });

    it("5. allowedDominantUnsupported: ['Kotlin'] で Scala は失敗し、Kotlin は通る", () => {
      const scalaReport = okReportBase({
        coverage: { supportedFiles: 10, unsupportedFiles: 50, dominantUnsupported: "Scala" },
      });
      const kotlinReport = okReportBase({
        coverage: { supportedFiles: 10, unsupportedFiles: 50, dominantUnsupported: "Kotlin" },
      });
      assert.ok(checkCoverage(scalaReport, { allowedDominantUnsupported: ["Kotlin"] }) !== null);
      assert.equal(checkCoverage(kotlinReport, { allowedDominantUnsupported: ["Kotlin"] }), null);
    });

    it("言語別内訳があっても明示した全体の未解析比率上限を検査する", () => {
      const report = okReportBase({
        coverage: {
          supportedFiles: 60,
          unsupportedFiles: 40,
          languages: {
            TypeScript: { supported: 60, unsupported: 0 },
            Kotlin: { supported: 0, unsupported: 40 },
          },
        },
      });
      const required = { requiredLanguages: ["TypeScript"] };
      assert.match(checkCoverage(report, { ...required, maxUnsupportedRatio: 0.25 }) ?? "", /ratio=0\.4000/);
      assert.equal(checkCoverage(report, { ...required, maxUnsupportedRatio: 0.4 }), null);
      assert.equal(checkCoverage(report, required), null);
    });

    it("6. requiredLanguages 宣言時に coverage.unsupportedFiles が欠落・非数値なら fail-closed で失敗する", () => {
      const missing = okReportBase({ coverage: { supportedFiles: 10 } });
      const nonNum = okReportBase({ coverage: { supportedFiles: 10, unsupportedFiles: "0" } });
      assert.ok(checkCoverage(missing, { requiredLanguages: ["Scala"] }) !== null);
      assert.ok(checkCoverage(nonNum, { requiredLanguages: ["Scala"] }) !== null);
    });

    it("7. カバレッジサマリーが正常終了時もログ出力される", async () => {
      assert.equal(typeof checker.formatCoverageSummary, "function");
      const successes = [];
      const report = okReportBase({
        coverage: { supportedFiles: 12, unsupportedFiles: 3, dominantUnsupported: "Kotlin", scoreable: true },
      });
      const code = await runChecks({
        readList: () => baseList(),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(report), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: (m) => successes.push(m),
        logFailure: () => {},
      });
      assert.equal(code, 0);
      const joined = successes.join("\n");
      assert.match(joined, /supportedFiles=12/);
      assert.match(joined, /unsupportedFiles=3/);
      assert.match(joined, /dominantUnsupported=Kotlin/);
    });

    it("8. #49 非退行: coverage 未宣言の kotlin-unsupported は引き続き exit 0 で通る", async () => {
      const report = {
        schemaVersion: "1",
        cliVersion: "0.22.2",
        score: null,
        label: "not scored",
        scoreable: false,
        coverage: { supportedFiles: 2, unsupportedFiles: 88, dominantUnsupported: "Kotlin", scoreable: false },
        engines: {
          format: { issues: 0, skipped: false },
          lint: { issues: 0, skipped: false },
          "code-quality": { issues: 0, skipped: false },
          "ai-slop": { issues: 0, skipped: false },
          security: { issues: 0, skipped: false },
        },
        diagnostics: [],
      };
      const code = await runChecks({
        readList: () => baseList(),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(report), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: () => {},
        logFailure: () => {},
      });
      assert.equal(code, 0);
    });
  });

  describe("B. #54 黙って外されるファイル・抑止設定（H1・H2・M2・M3・M5）", () => {
    it("テスト名に一致したファイルだけテスト用の組み込み除外を使う", () => {
      const e2e = "e2e/smoke/prod-smoke.spec.ts";
      const rust = "backend/tests/activity_authority_red_test.rs";
      const fixture = "scripts/fixtures/value.mjs";
      const fixtureTest = "scripts/fixtures/value.spec.ts";
      const failures = checker.checkScopeIntegrity(
        "/repo",
        { allowedTestPatterns: ["\\.spec\\.ts$"] },
        okReportBase(),
        mockScopeDeps([e2e, rust, fixture, fixtureTest]),
      );
      assert.deepEqual(failures.map((failure) => failure.split("（")[0]), [
        `excludedDirectory: ${rust}`,
        `excludedDirectory: ${fixture}`,
        `excludedDirectory: ${fixtureTest}`,
      ]);
    });

    it("src/test/java の test セグメントは Java のテスト名規則に従う", () => {
      const files = ["Foo_test.java", "Foo.test.java", "FooTest.java"].map(
        (name) => `module/src/test/java/com/example/${name}`,
      );
      const failures = checker.checkScopeIntegrity(
        "/repo", {}, okReportBase(), mockScopeDeps(files),
      );
      assert.deepEqual(failures.map((failure) => failure.split("（")[0]), [
        `otherTestName: ${files[0]}`,
        `otherTestName: ${files[1]}`,
        `excludedDirectory: ${files[2]}`,
      ]);
    });

    it("許可リストに含まれても組み込み除外ディレクトリと対象外拡張子を検出する", () => {
      const files = ["scripts/fixtures/value.mjs", "scripts/value.mts"];
      const scope = {
        allowedDirs: ["scripts", "scripts/fixtures"],
        allowedExtensions: [".mjs", ".mts"],
      };
      const check = (config) =>
        checker.checkScopeIntegrity("/repo", config, okReportBase(), mockScopeDeps(files));
      const failures = check(scope).join("\n");
      assert.match(failures, /excludedDirectory: scripts\/fixtures\/value\.mjs/);
      assert.match(failures, /disallowedExtension: scripts\/value\.mts/);
      assert.deepEqual(check({
        ...scope,
        allowExcludedFiles: files.map((path) => ({ path, reason: "fixed fixture exception" })),
      }), []);
    });

    it("JVM ソースルートの組み込み除外はルートまでを検査する", () => {
      const inside = "module/src/main/java/com/example/Value.java";
      const outside = "module/example/Value.java";
      const beforeRoot = "fixtures/src/main/java/com/example/Value.java";
      const failures = checker.checkScopeIntegrity(
        "/repo",
        {},
        okReportBase(),
        mockScopeDeps([inside, outside, beforeRoot]),
      );
      assert.deepEqual(
        failures.map((failure) => failure.split("（")[0]),
        [`excludedDirectory: ${outside}`, `excludedDirectory: ${beforeRoot}`],
      );
    });

    it("Git一覧にないルート .aislopignore も理由付き例外がなければ検出する", () => {
      const rootIgnore = ".aislopignore";
      const scope = { paths: ["scripts"] };
      const report = okReportBase();
      const files = ["scripts/ok.mjs"];
      const unlisted = mockScopeDeps(files, {
        lstatMap: { [rootIgnore]: { isSymbolicLink: () => true, isFile: () => false } },
      });
      const check = (config, deps) => checker.checkScopeIntegrity("/repo", config, report, deps);

      assert.deepEqual(check(undefined, unlisted), []);
      assert.match(check(scope, unlisted).join("\n"), /^aislopignore: \.aislopignore/);
      assert.deepEqual(check({
        ...scope,
        allowExcludedFiles: [{ path: rootIgnore, reason: "fixed fixture exception" }],
      }, unlisted), []);
      assert.deepEqual(check(scope, mockScopeDeps(files)), []);
      assert.match(check(scope, mockScopeDeps(files, {
        lstatMap: {
          [rootIgnore]: Object.assign(new Error("unreadable fixture"), { code: "EACCES" }),
        },
      })).join("\n"), /^lstatFailed: \.aislopignore/);
      assert.equal(check(scope, mockScopeDeps([...files, rootIgnore])).length, 1);
    });

    it("scope.paths は連続する区切りがあっても同じ相対ディレクトリを検査する", () => {
      const failures = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts//lib"] },
        okReportBase(),
        mockScopeDeps(["scripts/lib/a.min.mjs", "scripts/lib-other/b.min.mjs"]),
      );
      assert.match(failures.join("\n"), /generatedArtifactName: scripts\/lib\/a\.min\.mjs/);
      assert.doesNotMatch(failures.join("\n"), /lib-other/);
    });

    it("Gitで削除を確認できた設定だけを抑止設定の検査から外す", () => {
      const missing = Object.assign(new Error("missing fixture"), { code: "ENOENT" });
      const unreadable = Object.assign(new Error("unreadable fixture"), { code: "EACCES" });
      const failures = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], forbidSuppressingConfigs: true },
        okReportBase(),
        mockScopeDeps(
          [".aislopignore", "eslint.config.mjs", "deno.json", "sub/.aislopignore", "astro.config.mjs"],
          {
            deleted: [".aislopignore", "eslint.config.mjs", "deno.json"],
            lstatMap: {
              ".aislopignore": missing,
              "eslint.config.mjs": missing,
              "deno.json": unreadable,
              "sub/.aislopignore": missing,
            },
          },
        ),
      );
      assert.doesNotMatch(failures.join("\n"), /aislopignore: \.aislopignore|suppressingConfig: eslint\.config\.mjs/);
      assert.match(failures.join("\n"), /aislopignore: sub\/\.aislopignore/);
      assert.match(failures.join("\n"), /suppressingConfig: deno\.json/);
      assert.match(failures.join("\n"), /suppressingConfig: astro\.config\.mjs/);
    });

    it("9. 先頭 512 バイト以内の生成物印 7 パターンと M2 ディレクトリ経路 3 パターンを generatedMarker で検出する", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const headerSamples = [
        "// generated by hand\nexport const a = 1;\n",
        "/* @generated */\nexport const a = 1;\n",
        "// 注意: DO NOT EDIT\nexport const a = 1;\n",
        "// do not modify\nexport const a = 1;\n",
        "// This file was auto-generated\nexport const a = 1;\n",
        "// autogenerated\nexport const a = 1;\n",
        "// automatically generated\nexport const a = 1;\n",
      ];
      for (const [idx, header] of headerSamples.entries()) {
        const rel = `scripts/h${idx}.mjs`;
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([rel], { headers: { [rel]: header } }),
        );
        assert.ok(failures.length > 0, `header pattern ${idx} が通過した`);
        assert.match(failures.join("\n"), /generatedMarker/);
      }
      for (const dirPath of [
        "metadata/generated/a.mjs",
        "client-sdk/ts/generated/a.mjs",
        "src-tauri/gen/a.mjs",
      ]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["metadata", "client-sdk", "src-tauri"] },
          okReportBase(),
          mockScopeDeps([dirPath]),
        );
        assert.ok(failures.length > 0, `${dirPath} が通過した`);
        assert.match(failures.join("\n"), /generatedMarker/);
      }
    });

    it("10. 600 バイトのコメント後の印（512 バイト境界外）と通常語は通る", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const base = mkdtempSync(path.join(tmpdir(), "aislop-scope-hdr-"));
      try {
        mkdirSync(path.join(base, "scripts"), { recursive: true });
        writeFileSync(
          path.join(base, "scripts", "late.mjs"),
          `// ${"x".repeat(600)}\n// @generated\nexport const ok = 1;\n`,
        );
        writeFileSync(
          path.join(base, "scripts", "normal.mjs"),
          "export const generatedAt = 1;\n",
        );
        const failures = checker.checkScopeIntegrity(
          base,
          { paths: ["scripts"] },
          okReportBase(),
          {
            runGit: () => ({
              status: 0,
              stdout: "scripts/late.mjs\0scripts/normal.mjs\0",
              stderr: "",
            }),
          },
        );
        assert.deepEqual(failures, []);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });

    it("11. H1: EXCLUDED_SOURCE_DIRECTORIES 全 57 項目を厳密一致で検出し、誤記 __fixtures__ を含めない", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      assert.deepEqual(checker.EXCLUDED_SOURCE_DIRECTORIES, EXPECTED_EXCLUDED_SOURCE_DIRECTORIES);
      assert.equal(checker.EXCLUDED_SOURCE_DIRECTORIES.length, 57);
      assert.equal(checker.EXCLUDED_SOURCE_DIRECTORIES.includes("__fixtures__"), false);

      for (const dir of EXPECTED_EXCLUDED_SOURCE_DIRECTORIES) {
        const rel = `scripts/${dir}/a.mjs`;
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([rel]),
        );
        assert.ok(failures.length > 0, `excludedDirectory ${dir} が通過した`);
        assert.match(failures.join("\n"), /excludedDirectory/);
      }

      const fixturesPass = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"] },
        okReportBase(),
        mockScopeDeps(["scripts/__fixtures__/a.mjs"]),
      );
      assert.deepEqual(fixturesPass, []);

      const disallowedDir = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], allowedDirs: ["scripts"] },
        okReportBase(),
        mockScopeDeps(["scripts/lib/a.mjs"]),
      );
      assert.match(disallowedDir.join("\n"), /excludedDirectory/);
    });

    it("12. M2: generatedArtifactName（.min.*・.bundle.*・.pnp.js・.pnp.cjs・.pnp.loader.cjs）を検出する", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      for (const rel of [
        "scripts/a.min.mjs",
        "scripts/a.min.js",
        "scripts/a.bundle.js",
        "scripts/.pnp.cjs",
        "scripts/.pnp.js",
        "scripts/.pnp.loader.cjs",
        "scripts/.pnp.loader.mjs",
      ]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([rel]),
        );
        assert.ok(failures.length > 0, `${rel} が通過した`);
        assert.match(failures.join("\n"), /generatedArtifactName/);
      }
    });

    it("13. 許可外拡張子（allowedExtensions 指定時および未指定時の .mts・.cts・拡張子なし）を検出する", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      for (const rel of ["scripts/a.mts", "scripts/a.cts", "scripts/a"]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([rel]),
        );
        assert.match(failures.join("\n"), /disallowedExtension/);
      }
      const explicitFail = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], allowedExtensions: [".mjs", ".json"] },
        okReportBase(),
        mockScopeDeps(["scripts/a.py"]),
      );
      assert.match(explicitFail.join("\n"), /disallowedExtension/);
    });

    it("14. symlink（リポジトリ内参照・外参照）を実 I/O で symlink として検出する", (t) => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const base = mkdtempSync(path.join(tmpdir(), "aislop-scope-sym-"));
      const outside = mkdtempSync(path.join(tmpdir(), "aislop-scope-out-"));
      try {
        mkdirSync(path.join(base, "scripts"), { recursive: true });
        writeFileSync(path.join(base, "scripts", "real.mjs"), "export const a = 1;\n");
        writeFileSync(path.join(outside, "ext.mjs"), "export const b = 2;\n");
        try {
          symlinkSync(path.join(base, "scripts", "real.mjs"), path.join(base, "scripts", "in-link.mjs"));
          symlinkSync(path.join(outside, "ext.mjs"), path.join(base, "scripts", "out-link.mjs"));
        } catch {
          t.skip("シンボリックリンクを作れない環境のため");
          return;
        }
        const failures = checker.checkScopeIntegrity(
          base,
          { paths: ["scripts"] },
          okReportBase(),
          {
            runGit: () => ({
              status: 0,
              stdout: "scripts/in-link.mjs\0scripts/out-link.mjs\0",
              stderr: "",
            }),
          },
        );
        assert.match(failures.join("\n"), /symlink/);
        assert.match(failures.join("\n"), /scripts\/in-link\.mjs/);
        assert.match(failures.join("\n"), /scripts\/out-link\.mjs/);
      } finally {
        rmSync(base, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("15. lstat 失敗は --deleted に無ければ lstatFailed、--deleted にあれば通る", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const enoent = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const failRes = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"] },
        okReportBase(),
        mockScopeDeps(["scripts/missing.mjs"], { lstatMap: { "scripts/missing.mjs": enoent } }),
      );
      assert.match(failRes.join("\n"), /lstatFailed/);

      const passRes = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"] },
        okReportBase(),
        mockScopeDeps(["scripts/missing.mjs"], {
          lstatMap: { "scripts/missing.mjs": enoent },
          deleted: ["scripts/missing.mjs"],
        }),
      );
      assert.deepEqual(passRes, []);
    });

    it("16. M3: unsafeName は git quotepath 対象文字のみ検出し、空白・通常 ASCII 記号は誤検知しない", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      for (const bad of [
        "scripts/日本.mjs",
        'scripts/a"b.mjs',
        "scripts/a\\b.mjs",
        "scripts/a\tb.mjs",
        "scripts/a\x7fb.mjs",
        "scripts/a\uFFFDb.mjs",
      ]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([bad]),
        );
        assert.ok(failures.length > 0, `${JSON.stringify(bad)} が通過した`);
        assert.match(failures.join("\n"), /unsafeName/);
      }
      for (const safe of [
        "scripts/a b.mjs",
        "scripts/+page.ts",
        "scripts/foo@bar.ts",
        "scripts/a=b#c~d.mjs",
        "scripts/(group)/[id].ts",
      ]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps([safe]),
        );
        assert.deepEqual(failures, [], `通常名 ${safe} が誤検知された`);
      }
    });

    it("17. M2: otherTestName（.spec.・.Test.・.stories.・*_test.・C#・C/C++）を検出し、allowedTestPatterns 一致は通す", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      for (const rel of [
        "scripts/a.spec.mjs",
        "scripts/a.Test.mjs",
        "scripts/a.stories.mjs",
        "scripts/foo_test.rb",
        "scripts/test_foo.py",
        "scripts/FooTest.cs",
        "scripts/FooTests.cs",
        "scripts/Foo.Tests.cs",
        "scripts/FooTests/Bar.cs",
        "scripts/foo_test.cpp",
        "scripts/foo_tests.cc",
        "scripts/test_foo.c",
      ]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"], allowedTestPatterns: ["\\.test\\.mjs$"] },
          okReportBase(),
          mockScopeDeps([rel]),
        );
        assert.ok(failures.length > 0, `${rel} が通過した`);
        assert.match(failures.join("\n"), /otherTestName/);
      }
      const allowedPass = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], allowedTestPatterns: ["\\.test\\.mjs$"] },
        okReportBase(),
        mockScopeDeps(["scripts/a.test.mjs"]),
      );
      assert.deepEqual(allowedPass, []);
    });

    it("18. H2・M5: .aislopignore は scope 宣言時に常時検出し、forbidSuppressingConfigs は既定 false（明示 opt-in）", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      // H2: .aislopignore は forbidSuppressingConfigs 未指定（既定 false）でも必ず失敗する
      for (const ignoreFile of [".aislopignore", "sub/.aislopignore"]) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"] },
          okReportBase(),
          mockScopeDeps(["scripts/a.mjs", ignoreFile]),
        );
        assert.ok(failures.length > 0, `${ignoreFile} が通過した`);
        assert.match(failures.join("\n"), /aislopignore/);
      }
      // H2: 明示理由付き allowExcludedFiles 登録なら許可
      const allowedIgnore = checker.checkScopeIntegrity(
        "/repo",
        {
          paths: ["scripts"],
          allowExcludedFiles: [{ path: ".aislopignore", reason: "移行期間中の暫定許可" }],
        },
        okReportBase(),
        mockScopeDeps(["scripts/a.mjs", ".aislopignore"]),
      );
      assert.deepEqual(allowedIgnore, []);

      // M5: 既定（forbidSuppressingConfigs 未指定 / false）では抑止設定ファイルを過検出しない
      const suppressingFiles = [
        "docs/eslint.config.mjs",
        ".eslintrc.json",
        "types/x.d.ts",
        "deno.json",
        "bunfig.toml",
        "bun.lock",
        "sst.config.ts",
        "astro.config.mjs",
      ];
      const defaultPass = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"] },
        okReportBase(),
        mockScopeDeps(["scripts/a.mjs", ...suppressingFiles]),
      );
      assert.deepEqual(defaultPass, []);

      // M5: forbidSuppressingConfigs: true で全 8 種検出し、allowSuppressingConfigs 指定は除外
      for (const cfg of suppressingFiles) {
        const failures = checker.checkScopeIntegrity(
          "/repo",
          { paths: ["scripts"], forbidSuppressingConfigs: true },
          okReportBase(),
          mockScopeDeps(["scripts/a.mjs", cfg]),
        );
        assert.ok(failures.length > 0, `${cfg} が通過した`);
        assert.match(failures.join("\n"), /suppressingConfig/);
      }
      const allowedCfg = checker.checkScopeIntegrity(
        "/repo",
        {
          paths: ["scripts"],
          forbidSuppressingConfigs: true,
          allowSuppressingConfigs: ["types/x.d.ts"],
        },
        okReportBase(),
        mockScopeDeps(["scripts/a.mjs", "types/x.d.ts"]),
      );
      assert.deepEqual(allowedCfg, []);
    });

    it("19. scope.aislopVersion と report.cliVersion が不一致なら aislopVersionMismatch で失敗する", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const mismatch = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], aislopVersion: "0.22.2" },
        okReportBase({ cliVersion: "0.23.0" }),
        mockScopeDeps(["scripts/a.mjs"]),
      );
      assert.match(mismatch.join("\n"), /aislopVersionMismatch/);

      const matched = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"], aislopVersion: "0.22.2" },
        okReportBase({ cliVersion: "0.22.2" }),
        mockScopeDeps(["scripts/a.mjs"]),
      );
      assert.deepEqual(matched, []);
    });

    it("20. allowExcludedFiles は理由付きなら通り、理由空文字はスキーマ検証で失敗する", () => {
      assert.equal(typeof checker.checkScopeIntegrity, "function");
      const pass = checker.checkScopeIntegrity(
        "/repo",
        {
          paths: ["scripts"],
          allowExcludedFiles: [{ path: "scripts/legacy.min.mjs", reason: "第三者配布物のため" }],
        },
        okReportBase(),
        mockScopeDeps(["scripts/legacy.min.mjs"]),
      );
      assert.deepEqual(pass, []);

      const bad = checker.checkScopeIntegrity(
        "/repo",
        {
          paths: ["scripts"],
          allowExcludedFiles: [{ path: "scripts/legacy.min.mjs", reason: "   " }],
        },
        okReportBase(),
        mockScopeDeps(["scripts/legacy.min.mjs"]),
      );
      assert.ok(bad.length > 0);
    });
  });

  describe("C. #59 結合・後方互換・設定バリデーション", () => {
    it("21. scan が supportedFiles: 10・diagnostics: []（status 0）でも coverage または scope 違反があれば exit 1 で一致と言わない", async () => {
      const covFail = [];
      const covCode = await runChecks({
        readList: () => baseList({ coverage: { requiredLanguages: ["Scala"] } }),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({
          stdout: JSON.stringify(
            okReportBase({
              coverage: { supportedFiles: 10, unsupportedFiles: 2, dominantUnsupported: null, scoreable: true },
            }),
          ),
          stderr: "",
          status: 0,
        }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: assert.fail,
        logFailure: (m) => covFail.push(m),
      });
      assert.equal(covCode, 1);
      assert.doesNotMatch(covFail.join("\n"), /一致します/);

      const scopeFail = [];
      const scopeCode = await runChecks({
        readList: () => baseList({ scope: { paths: ["scripts"] } }),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(okReportBase()), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: assert.fail,
        logFailure: (m) => scopeFail.push(m),
        root: "/repo",
        scopeDeps: mockScopeDeps(["scripts/a.min.mjs"]),
      });
      assert.equal(scopeCode, 1);
      assert.match(scopeFail.join("\n"), /generatedArtifactName/);
      assert.doesNotMatch(scopeFail.join("\n"), /一致します/);
    });

    it("22. 後方互換: coverage・scope 未宣言なら既存どおり exit 0 で通る", async () => {
      const successes = [];
      const code = await runChecks({
        readList: () => baseList(),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(okReportBase()), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: (m) => successes.push(m),
        logFailure: () => {},
      });
      assert.equal(code, 0);
      assert.match(successes.join("\n"), /一致します/);
    });

    it("23. 不正設定（maxUnsupportedRatio 範囲外・空配列・git ls-files 非 0 終了）は fail-closed で exit 1", async () => {
      for (const badCoverage of [
        { maxUnsupportedRatio: 1.5 },
        { maxUnsupportedRatio: -0.1 },
        { requiredLanguages: [] },
      ]) {
        const failures = [];
        const code = await runChecks({
          readList: () => baseList({ coverage: badCoverage }),
          resolve: () => "/resolved",
          runBiome: () => ({ status: 0 }),
          runScan: () => ({ stdout: JSON.stringify(okReportBase()), stderr: "", status: 0 }),
          probeTool: () => true,
          acceptedLabel: "scripts/aislop-accepted.json",
          logSuccess: () => {},
          logFailure: (m) => failures.push(m),
        });
        assert.equal(code, 1, JSON.stringify(badCoverage));
        assert.ok(failures.length > 0);
      }

      const emptyPathsFail = [];
      const emptyPathsCode = await runChecks({
        readList: () => baseList({ scope: { paths: [] } }),
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => ({ stdout: JSON.stringify(okReportBase()), stderr: "", status: 0 }),
        probeTool: () => true,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: () => {},
        logFailure: (m) => emptyPathsFail.push(m),
        root: "/repo",
        scopeDeps: mockScopeDeps([]),
      });
      assert.equal(emptyPathsCode, 1);
      assert.ok(emptyPathsFail.length > 0);

      const gitFail = checker.checkScopeIntegrity(
        "/repo",
        { paths: ["scripts"] },
        okReportBase(),
        mockScopeDeps([], { gitStatus: 128 }),
      );
      assert.ok(gitFail.length > 0);
      assert.match(gitFail.join("\n"), /git ls-files/);
    });
  });
});

describe("aislop 0.24.0 互換・負の対照（issue #72）", () => {
  const report0240Base = (overrides = {}) => ({
    schemaVersion: "1",
    cliVersion: "0.24.0",
    version: "0.24.0",
    score: 92,
    label: "Healthy",
    scoreable: true,
    coverage: {
      supportedFiles: 2,
      unsupportedFiles: 0,
      dominantUnsupported: null,
      scoreable: true,
    },
    engines: {
      format: { issues: 0, skipped: false },
      lint: { issues: 0, skipped: false },
      "code-quality": { issues: 0, skipped: false },
      "ai-slop": { issues: 0, skipped: false },
      security: { issues: 0, skipped: false },
    },
    engineDefinitions: {
      format: { label: "Formatting", description: "Formatting" },
      lint: { label: "Linting", description: "Linting" },
    },
    diagnostics: [],
    findingAssessment: {
      rows: [],
      byKind: {
        "confirmed-defect": 0,
        "conservative-security": 0,
        "style-policy": 0,
        "ai-slop-indicator": 0,
      },
      byConfidence: { high: 0, medium: 0, low: 0 },
    },
    summary: { errors: 0, warnings: 0, fixable: 0, files: 2, elapsed: "120ms" },
    ...overrides,
  });

  const list0240Base = (overrides = {}) => ({
    engines: ["format", "lint", "code-quality", "ai-slop", "security"],
    missingToolsAllowed: {},
    accepted: [],
    ...overrides,
  });

  it(".pb.go は先頭 4096 バイトまでの生成マーカーを検出し、通常の .go は 512 バイト超を誤検出しない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-pbgo-"));
    try {
      mkdirSync(path.join(dir, "gen"), { recursive: true });
      const padding = `// ${"a".repeat(600)}\n`;
      const marker = "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage gen\n";
      writeFileSync(path.join(dir, "gen", "event.pb.go"), padding + marker, "utf8");
      writeFileSync(path.join(dir, "gen", "normal.go"), padding + marker, "utf8");
      const gitInit = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
      assert.equal(gitInit.status, 0);

      const failures = checker.checkScopeIntegrity(
        dir,
        { paths: ["gen"] },
        report0240Base(),
      );
      assert.ok(
        failures.some((line) => line.includes("generatedMarker: gen/event.pb.go")),
        `expected generatedMarker for gen/event.pb.go, got: ${failures.join("\n")}`,
      );
      assert.ok(
        !failures.some((line) => line.includes("generatedMarker: gen/normal.go")),
        `unexpected generatedMarker for gen/normal.go, got: ${failures.join("\n")}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("同梱 aislop-python がある環境では PATH に ruff が無くても skipped(missingTools: [ruff]) を Fail Closed で落とす", async () => {
    const enoent = Object.assign(new Error("spawn ruff ENOENT"), { code: "ENOENT" });
    const probeTool = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ error: enoent, status: null }),
      hasBundledTool: (tool) => tool === "ruff",
    });
    assert.equal(probeTool("ruff"), false);

    const failures = [];
    const code = await runChecks({
      readList: () =>
        list0240Base({
          missingToolsAllowed: { ruff: "Python ツール未導入時のみ許可" },
        }),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(
          report0240Base({
            engines: {
              ...report0240Base().engines,
              lint: {
                issues: 0,
                skipped: true,
                skipReason: "missing tools: ruff",
                missingTools: ["ruff"],
              },
            },
          }),
        ),
        stderr: "",
        status: 0,
      }),
      probeTool,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: () => {},
      logFailure: (m) => failures.push(m),
    });
    assert.equal(code, 1);
    assert.match(failures.join("\n"), /未導入を、検査側で確かめられませんでした/);
  });

  it("hasBundledToolForCli は tools/python/<platform>-<arch>/aislop-python の実行可否を判定する", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-bundled-"));
    try {
      const cliPath = path.join(dir, "dist", "cli.js");
      mkdirSync(path.dirname(cliPath), { recursive: true });
      writeFileSync(cliPath, "", "utf8");
      const hasBundled = checker.createBundledToolChecker(cliPath);
      assert.equal(hasBundled("ruff"), false);

      const exeName =
        process.platform === "win32" ? "aislop-python.exe" : "aislop-python";
      const pythonBin = path.join(
        dir,
        "tools",
        "python",
        `${process.platform}-${process.arch}`,
        exeName,
      );
      mkdirSync(path.dirname(pythonBin), { recursive: true });
      writeFileSync(pythonBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      assert.equal(hasBundled("ruff"), true);
      assert.equal(hasBundled("oxlint"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("負の対照: 0.24.0 の failed 非空・ruff/engine-error・--ruff project 失敗・想定外終了コードはすべて Fail Closed で非 0", async () => {
    // 1. linter 失敗（failed: true + coverage.failedEngines 非空）
    const failedLogs = [];
    const failedCode = await runChecks({
      readList: () => list0240Base(),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(
          report0240Base({
            score: null,
            label: "not scored",
            scoreable: false,
            coverage: {
              supportedFiles: 2,
              unsupportedFiles: 0,
              dominantUnsupported: null,
              scoreable: false,
              failedEngines: ["lint"],
            },
            engines: {
              ...report0240Base().engines,
              lint: {
                issues: 0,
                skipped: true,
                failed: true,
                skipReason: "golangci-lint failed (exit 3)",
              },
            },
          }),
        ),
        stderr: "",
        status: 0,
      }),
      probeTool: () => false,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: () => {},
      logFailure: (m) => failedLogs.push(m),
    });
    assert.equal(failedCode, 1);
    assert.match(failedLogs.join("\n"), /failed になりました/);

    // 2. ruff/engine-error（0.24.0 の Python lint 異常終了エラー診断）
    const ruffErrLogs = [];
    const ruffErrCode = await runChecks({
      readList: () => list0240Base(),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(
          report0240Base({
            engines: {
              ...report0240Base().engines,
              lint: { issues: 1, skipped: false },
            },
            diagnostics: [
              {
                filePath: ".",
                engine: "lint",
                rule: "ruff/engine-error",
                severity: "error",
                message: "Python lint did not complete.",
                line: 0,
              },
            ],
          }),
        ),
        stderr: "",
        status: 1,
      }),
      probeTool: () => false,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: () => {},
      logFailure: (m) => ruffErrLogs.push(m),
    });
    assert.equal(ruffErrCode, 1);
    assert.match(ruffErrLogs.join("\n"), /ruff\/engine-error/);

    // 3. --ruff project / lint.ruff: "project" で ruff 不在時の非 JSON エラー終了
    await assert.rejects(
      () =>
        runChecks({
          readList: () => list0240Base(),
          resolve: () => "/resolved",
          runBiome: () => ({ status: 0 }),
          runScan: () => ({
            stdout: "",
            stderr:
              "Error: Project mode requires Ruff in a trusted project virtual environment or on PATH.\n",
            status: 1,
          }),
          probeTool: () => false,
          acceptedLabel: "scripts/aislop-accepted.json",
          logSuccess: () => {},
          logFailure: () => {},
        }),
      /出力を読めませんでした/,
    );

    // 4. 想定外終了コード（2）は JSON が正常でも Fail Closed で非 0
    const exit2Logs = [];
    const exit2Code = await runChecks({
      readList: () => list0240Base(),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(report0240Base()),
        stderr: "",
        status: 2,
      }),
      probeTool: () => false,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: () => {},
      logFailure: (m) => exit2Logs.push(m),
    });
    assert.equal(exit2Code, 1);
    assert.match(exit2Logs.join("\n"), /終了コードが 2 です/);
  });

  it("0.24.0 の ruff/unsupported-rules（info）はゲート対象外として通す", async () => {
    const successes = [];
    const code = await runChecks({
      readList: () => list0240Base(),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(
          report0240Base({
            engines: {
              ...report0240Base().engines,
              lint: { issues: 1, skipped: false },
            },
            diagnostics: [
              {
                filePath: ".",
                engine: "lint",
                rule: "ruff/unsupported-rules",
                severity: "info",
                message: "Unsupported by the aislop Python engine: PLR0913",
                line: 0,
              },
            ],
          }),
        ),
        stderr: "",
        status: 0,
      }),
      probeTool: () => false,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: (m) => successes.push(m),
      logFailure: () => {},
    });
    assert.equal(code, 0);
    assert.match(successes.join("\n"), /aislop@0\.24\.0/);
  });
});

describe("受け入れ一覧の contextHash 位置アンカー（issue #53）", () => {
  const mkReport = (diagnostics) => ({
    schemaVersion: "1",
    cliVersion: "0.24.0",
    score: 95,
    scoreable: true,
    coverage: { supportedFiles: 3, unsupportedFiles: 0, dominantUnsupported: null },
    engines: {
      "ai-slop": { issues: diagnostics.length, skipped: false },
    },
    diagnostics,
  });

  const runWithRoot = async ({ root, list, diagnostics }) => {
    const successes = [];
    const failures = [];
    const code = await runChecks({
      root,
      readList: () => list,
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(mkReport(diagnostics)),
        stderr: "",
        status: 0,
      }),
      probeTool: () => false,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: (m) => successes.push(m),
      logFailure: (m) => failures.push(m),
    });
    return { code, successes: successes.join("\n"), failures: failures.join("\n") };
  };

  it("同一ファイル・同種指摘の差し替え: 旧形式（contextHash なし）は後方互換で通り、contextHash 付きは fail-closed で落ちる", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-ctx-swap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "src"), { recursive: true });

    const originalSource = [
      "export function originalSite(x) {",
      '  console.log("original", x);',
      "  return x + 1;",
      "}",
      "",
      "export function otherSite(y) {",
      "  return y * 2;",
      "}",
    ].join("\n");
    writeFileSync(path.join(dir, "src", "app.js"), originalSource, "utf8");

    const originalHash = checker.computeContextHash(originalSource, 2);
    assert.match(originalHash, /^[0-9a-f]{16}$/);

    // 元の指摘を直し、同じファイル内の別箇所へ同種の指摘を新規導入する
    const swappedSource = [
      "export function originalSite(x) {",
      "  return x + 1;",
      "}",
      "",
      "export function otherSite(y) {",
      '  console.log("new-site", y);',
      "  return y * 2;",
      "}",
    ].join("\n");
    writeFileSync(path.join(dir, "src", "app.js"), swappedSource, "utf8");

    const swappedHash = checker.computeContextHash(swappedSource, 6);
    assert.notEqual(swappedHash, originalHash);

    const baseFinding = {
      engine: "ai-slop",
      rule: "ai-slop/console-leftover",
      file: "src/app.js",
      message: "console.log/debug/info statement left in production code",
    };
    const swappedDiagnostic = createDiagnostic({
      engine: baseFinding.engine,
      rule: baseFinding.rule,
      filePath: baseFinding.file,
      message: baseFinding.message,
      line: 6,
    });

    // 負の対照: contextHash なしの旧形式は後方互換で通る
    const legacyResult = await runWithRoot({
      root: dir,
      list: {
        engines: ["ai-slop"],
        missingToolsAllowed: {},
        accepted: [{ reason: "旧形式の後方互換", findings: [baseFinding] }],
      },
      diagnostics: [swappedDiagnostic],
    });
    assert.equal(legacyResult.code, 0);

    // contextHash 付きは差し替えを検知して exit 1 で落ちる
    const anchoredResult = await runWithRoot({
      root: dir,
      list: {
        engines: ["ai-slop"],
        missingToolsAllowed: {},
        accepted: [
          {
            reason: "アンカー付き受け入れ",
            findings: [{ ...baseFinding, contextHash: originalHash }],
          },
        ],
      },
      diagnostics: [swappedDiagnostic],
    });
    assert.equal(anchoredResult.code, 1);
    assert.match(anchoredResult.failures, /受け入れ一覧に無い warn 以上の指摘が 1 件あります/);
    assert.match(anchoredResult.failures, new RegExp(swappedHash));
  });

  it("行番号シフト耐性: 上部に 20 行以上のコメント・関数を挿入して行番号がずれても contextHash 付きは通る", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-ctx-shift-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "src"), { recursive: true });

    const originalSource = [
      "export function targetFn(value) {",
      '  console.log("keep", value);',
      "  return value;",
      "}",
    ].join("\n");
    const hash = checker.computeContextHash(originalSource, 2);

    const insertedHeader = Array.from(
      { length: 22 },
      (_, i) => `// added header comment line ${i + 1}`,
    );
    const shiftedSource = [
      ...insertedHeader,
      "export function helper() { return 42; }",
      "",
      "export function targetFn(value) {",
      "",
      '    console.log("keep", value);',
      "",
      "  return value;",
      "}",
    ].join("\n");
    writeFileSync(path.join(dir, "src", "shifted.js"), shiftedSource, "utf8");

    const shiftedLine = shiftedSource.split("\n").indexOf('    console.log("keep", value);') + 1;
    assert.ok(shiftedLine >= 25);

    const finding = {
      engine: "ai-slop",
      rule: "ai-slop/console-leftover",
      file: "src/shifted.js",
      message: "console.log/debug/info statement left in production code",
      contextHash: hash,
    };
    const result = await runWithRoot({
      root: dir,
      list: {
        engines: ["ai-slop"],
        missingToolsAllowed: {},
        accepted: [{ reason: "行シフト耐性確認", findings: [finding] }],
      },
      diagnostics: [
        createDiagnostic({
          engine: finding.engine,
          rule: finding.rule,
          filePath: finding.file,
          message: finding.message,
          line: shiftedLine,
        }),
      ],
    });
    assert.equal(result.code, 0, result.failures);
  });

  it("同一スニペット重複とアンカー付き・旧形式混在の多重集合照合が順序非依存で正確である", () => {
    const identicalSource = [
      "if (a) {",
      '  console.log("same");',
      "}",
      "if (a) {",
      '  console.log("same");',
      "}",
    ].join("\n");
    const identicalHash = checker.computeContextHash(identicalSource, 2);
    assert.equal(checker.computeContextHash(identicalSource, 5), identicalHash);

    const base = createFinding({
      engine: "ai-slop",
      rule: "ai-slop/console-leftover",
      file: "src/dup.js",
      message: "console.log/debug/info statement left in production code",
    });
    const diagAt = (line) =>
      createDiagnostic({
        engine: base.engine,
        rule: base.rule,
        filePath: base.file,
        message: base.message,
        line,
      });

    // 同一ハッシュの指摘が 2 件あるとき、受け入れ 1 件なら 1 件 unlisted、2 件なら一致
    const oneAccepted = compareFindings(
      createAccepted([{ ...base, contextHash: identicalHash }]),
      [diagAt(2), diagAt(5)],
      { readFile: () => identicalSource },
    );
    assert.equal(oneAccepted.unlisted.length, 1);
    assert.equal(oneAccepted.resolved.length, 0);

    const twoAccepted = compareFindings(
      createAccepted([
        { ...base, contextHash: identicalHash },
        { ...base, contextHash: identicalHash },
      ]),
      [diagAt(2), diagAt(5)],
      { readFile: () => identicalSource },
    );
    assert.deepEqual(twoAccepted, { unlisted: [], resolved: [] });

    // アンカー付き 1 件 + 旧形式 1 件の混在: diagnostics の並び順に関わらず一致
    const mixedSource = [
      "function siteA() {",
      '  console.log("A");',
      "  return 1;",
      "}",
      "function siteB() {",
      '  console.log("B");',
      "  return 2;",
      "}",
      "function siteC() {",
      '  console.log("C");',
      "  return 3;",
      "}",
    ].join("\n");
    const hashA = checker.computeContextHash(mixedSource, 2);
    const hashB = checker.computeContextHash(mixedSource, 6);
    const hashC = checker.computeContextHash(mixedSource, 10);
    assert.notEqual(hashA, hashB);
    assert.notEqual(hashA, hashC);

    const mixedAccepted = createAccepted([
      { ...base, contextHash: hashA },
      { ...base },
    ]);
    const forward = compareFindings(
      mixedAccepted,
      [diagAt(2), diagAt(6)],
      { readFile: () => mixedSource },
    );
    assert.deepEqual(forward, { unlisted: [], resolved: [] });

    const reversed = compareFindings(
      mixedAccepted,
      [diagAt(6), diagAt(2)],
      { readFile: () => mixedSource },
    );
    assert.deepEqual(reversed, { unlisted: [], resolved: [] });

    // アンカー対象 (siteA) が消えて無関係な 2 箇所 (siteB, siteC) になってもアンカーは満たされない
    const unrelatedPair = compareFindings(
      mixedAccepted,
      [diagAt(6), diagAt(10)],
      { readFile: () => mixedSource },
    );
    assert.equal(unrelatedPair.unlisted.length, 1);
    assert.equal(unrelatedPair.resolved.length, 1);
    assert.equal(unrelatedPair.resolved[0].contextHash, hashA);

    // アンカー付き指摘に対して line: 0 やファイル読取不能では一致しない（fail-closed）
    const noLine = compareFindings(
      createAccepted([{ ...base, contextHash: hashA }]),
      [diagAt(0)],
      { readFile: () => mixedSource },
    );
    assert.equal(noLine.unlisted.length, 1);
    assert.equal(noLine.resolved.length, 1);
  });

  it("不正な contextHash（非文字列・空・空白混入・大文字・桁不足/超過・非16進）は fail-closed で拒否する", async () => {
    const invalidValues = [
      null,
      1234567890123456,
      true,
      {},
      [],
      "",
      "   ",
      " 0123456789abcdef ",
      "0123456789ABCDEF",
      "0123456789abcde",
      "0123456789abcdef0",
      "0123456789abcdeg",
    ];
    for (const badHash of invalidValues) {
      const list = {
        engines: ["ai-slop"],
        missingToolsAllowed: {},
        accepted: [
          {
            reason: "不正値テスト",
            findings: [
              {
                engine: "ai-slop",
                rule: "ai-slop/console-leftover",
                file: "src/app.js",
                message: "msg",
                contextHash: badHash,
              },
            ],
          },
        ],
      };
      const schemaErrors = checker.validateAcceptedFindings(list.accepted);
      assert.ok(schemaErrors.length > 0, `expected schema error for ${JSON.stringify(badHash)}`);

      let scanCalled = false;
      const failures = [];
      const code = await runChecks({
        readList: () => list,
        resolve: () => "/resolved",
        runBiome: () => ({ status: 0 }),
        runScan: () => {
          scanCalled = true;
          return { stdout: JSON.stringify(mkReport([])), stderr: "", status: 0 };
        },
        probeTool: () => false,
        acceptedLabel: "scripts/aislop-accepted.json",
        logSuccess: assert.fail,
        logFailure: (m) => failures.push(m),
      });
      assert.equal(code, 1, `expected exit 1 for ${JSON.stringify(badHash)}`);
      assert.equal(scanCalled, false, "不正な contextHash は scan 前に失敗する");
      assert.match(failures.join("\n"), /contextHash/);

      const reportFailures = checkReport(list, mkReport([]), () => false);
      assert.ok(reportFailures.some((f) => /contextHash/.test(f)));
    }
  });

  it("computeContextHash は CRLF/LF・前後空白の差異を吸収し、範囲外や 0 行目では null を返す", () => {
    const lf = "const a = 1;\n  const b =   2;\nconst c = 3;\n";
    const crlf = "const a = 1;\r\n\tconst   b = 2;  \r\nconst c = 3;\r\n";
    assert.equal(
      checker.computeContextHash(lf, 2),
      checker.computeContextHash(crlf, 2),
    );
    assert.equal(checker.computeContextHash(lf, 0), null);
    assert.equal(checker.computeContextHash(lf, -1), null);
    assert.equal(checker.computeContextHash(lf, 1.5), null);
    assert.equal(checker.computeContextHash(lf, 99), null);
    assert.notEqual(
      checker.computeContextHash("same();\nother();\n", 1),
      checker.computeContextHash("other();\nsame();\n", 2),
    );
  });
});

describe("lint エンジンの外部道具 pmd の未導入確認（issue #27）", () => {
  const mkPmdReport = () => ({
    schemaVersion: "1",
    cliVersion: "0.20.1",
    score: 100,
    scoreable: true,
    coverage: { supportedFiles: 20, unsupportedFiles: 228 },
    engines: {
      lint: {
        issues: 0,
        skipped: true,
        skipReason: "missing tools: pmd",
        missingTools: ["pmd"],
      },
    },
    diagnostics: [],
  });

  const runPmdCheck = async ({ missingToolsAllowed, runVersion }) => {
    const failures = [];
    const successes = [];
    const seenCommands = [];
    const probeTool = createProbeTool({
      resolve: () => "/resolved",
      runVersion: (command) => {
        seenCommands.push(command);
        return runVersion(command);
      },
    });
    const code = await runChecks({
      readList: () => ({
        engines: ["lint"],
        missingToolsAllowed,
        accepted: [],
      }),
      resolve: () => "/resolved",
      runBiome: () => ({ status: 0 }),
      runScan: () => ({
        stdout: JSON.stringify(mkPmdReport()),
        stderr: "",
        status: 0,
      }),
      probeTool,
      acceptedLabel: "scripts/aislop-accepted.json",
      logSuccess: (m) => successes.push(m),
      logFailure: (m) => failures.push(m),
    });
    return { code, failures, successes, seenCommands };
  };

  it("createProbeTool は pmd について ENOENT のときだけ未導入を確認し、導入済み・権限不足・異常終了は未導入と見なさない", () => {
    const enoent = Object.assign(new Error("spawn pmd ENOENT"), { code: "ENOENT" });
    const seen = [];
    const absent = createProbeTool({
      resolve: () => "/resolved",
      runVersion: (command) => {
        seen.push(command);
        return { error: enoent, status: null };
      },
    });
    assert.equal(absent("pmd"), true);
    assert.deepEqual(seen, ["pmd"]);

    const present = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(present("pmd"), false);

    const eacces = Object.assign(new Error("spawn pmd EACCES"), { code: "EACCES" });
    const denied = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ error: eacces, status: null }),
    });
    assert.equal(denied("pmd"), false);

    const failing = createProbeTool({
      resolve: () => "/resolved",
      runVersion: () => ({ status: 1 }),
    });
    assert.equal(failing("pmd"), false);
  });

  it("missingToolsAllowed に pmd があり未導入（ENOENT）を確認できれば exit 0 で通る", async () => {
    const enoent = Object.assign(new Error("spawn pmd ENOENT"), { code: "ENOENT" });
    const { code, failures, successes, seenCommands } = await runPmdCheck({
      missingToolsAllowed: { pmd: "PMD は未導入" },
      runVersion: () => ({ error: enoent, status: null }),
    });
    assert.equal(code, 0);
    assert.deepEqual(seenCommands, ["pmd"]);
    assert.deepEqual(failures, []);
    assert.equal(successes.length, 1);
  });

  it("負の対照: missingToolsAllowed に pmd があっても導入済み（status 0）なら fail-closed で exit 1 になる", async () => {
    const { code, failures, seenCommands } = await runPmdCheck({
      missingToolsAllowed: { pmd: "PMD は未導入" },
      runVersion: () => ({ status: 0 }),
    });
    assert.equal(code, 1);
    assert.deepEqual(seenCommands, ["pmd"]);
    assert.match(failures.join("\n"), /未導入を、検査側で確かめられませんでした/);
  });

  it("負の対照: pmd が非 0 終了または missingToolsAllowed 外なら fail-closed で exit 1 になる", async () => {
    const nonZero = await runPmdCheck({
      missingToolsAllowed: { pmd: "PMD は未導入" },
      runVersion: () => ({ status: 1 }),
    });
    assert.equal(nonZero.code, 1);
    assert.match(nonZero.failures.join("\n"), /未導入を、検査側で確かめられませんでした/);

    const enoent = Object.assign(new Error("spawn pmd ENOENT"), { code: "ENOENT" });
    const disallowed = await runPmdCheck({
      missingToolsAllowed: {},
      runVersion: () => ({ error: enoent, status: null }),
    });
    assert.equal(disallowed.code, 1);
    assert.match(disallowed.failures.join("\n"), /欠落が許可されていません/);
  });
});
