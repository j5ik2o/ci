/**
 * 起動役（aislop/bootstrap.mjs）のテスト。正本のテスト（check-aislop.test.mjs）
 * と違い、こちらは j5ik2o/ci の中だけで回す。呼び出し側へは配らない
 * （pin の対象は check-aislop.mjs と check-aislop.test.mjs の2つだけ）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FETCH_TIMEOUT_MS,
  RUN_TIMEOUT_MS,
  TREE_KILL_GRACE_MS,
  assertCacheDirOutsideRoot,
  cacheRootDir,
  childTimeoutMs,
  fetchCanonicalFile,
  fetchTimeoutMs,
  remainingBudgetMs,
  runPinnedCommand,
  writeVerifiedCache,
} from "./bootstrap.mjs";
import { TREE_KILL_GRACE_MS as CHECKER_TREE_KILL_GRACE_MS } from "./check-aislop.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const bootstrapUrl = pathToFileURL(path.join(here, "bootstrap.mjs")).href;

describe("writeVerifiedCache（issue #21）", () => {
  it("照合済みの内容をキャッシュへ置き、一時ファイルを残さない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-cache-"));
    try {
      const buffer = Buffer.from("正本の内容\n".repeat(1000));
      const cachePath = writeVerifiedCache(dir, "check-aislop.mjs", buffer);
      assert.equal(cachePath, path.join(dir, "check-aislop.mjs"));
      assert.deepEqual(readFileSync(cachePath), buffer);
      assert.deepEqual(readdirSync(dir), ["check-aislop.mjs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("並行する書き込みでもキャッシュは壊れず、一時ファイルが残らない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-cache-race-"));
    try {
      const buffer = Buffer.alloc(1024 * 1024, "x");
      const bufferPath = path.join(dir, "buffer.bin");
      writeFileSync(bufferPath, buffer);
      const driverPath = path.join(dir, "driver.mjs");
      writeFileSync(
        driverPath,
        [
          `const m = await import(${JSON.stringify(bootstrapUrl)});`,
          `import { readFileSync } from "node:fs";`,
          `const buffer = readFileSync(process.argv[2]);`,
          `for (let i = 0; i < 5; i += 1) {`,
          `  m.writeVerifiedCache(process.argv[3], "check-aislop.mjs", buffer);`,
          `}`,
        ].join("\n"),
      );
      const cacheDir = path.join(dir, "cache");
      // spawnSync では1つずつ終わるのを待ってしまい同時書き込みにならない。
      // 全プロセスを先に起動し、終了をまとめて待つ。
      const runDriver = () =>
        new Promise((resolvePromise, reject) => {
          const child = spawn(
            process.execPath,
            [driverPath, bufferPath, cacheDir],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("error", reject);
          child.on("close", (code) => resolvePromise({ code, stderr }));
        });
      const children = await Promise.all(
        Array.from({ length: 4 }, () => runDriver()),
      );
      for (const child of children) {
        assert.equal(child.code, 0, child.stderr);
      }
      assert.deepEqual(
        readFileSync(path.join(cacheDir, "check-aislop.mjs")),
        buffer,
      );
      assert.deepEqual(readdirSync(cacheDir), ["check-aislop.mjs"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("キャッシュの置き場所", () => {
  it("AISLOP_CHECK_CACHE_DIR の指定が最優先で、XDG_CACHE_HOME より先に効く", () => {
    assert.equal(
      cacheRootDir({
        AISLOP_CHECK_CACHE_DIR: "/somewhere/cache",
        XDG_CACHE_HOME: "/xdg",
      }),
      "/somewhere/cache",
    );
  });

  it("XDG_CACHE_HOME があれば、その配下の aislop-check になる", () => {
    assert.equal(
      cacheRootDir({ XDG_CACHE_HOME: "/xdg" }),
      path.join("/xdg", "aislop-check"),
    );
  });

  it("指定が無ければ、ホーム配下の .cache の中の aislop-check になる", () => {
    assert.equal(
      cacheRootDir({}),
      path.join(homedir(), ".cache", "aislop-check"),
    );
  });

  it("ホームを引けず homedir() が例外を投げても落ちず、一時フォルダの下の aislop-check になる（issue #51）", () => {
    // Node の os.homedir() は、HOME が無く実行 UID のユーザー情報も引けないと、空文字ではなく
    // SystemError（uv_os_homedir）を投げる。bootstrap.mjs は node:os の名前付きの homedir を
    // 読むので、os.homedir を差し替えて syncBuiltinESMExports() で名前付きの束縛へ写す。
    const original = os.homedir;
    os.homedir = () => {
      const error = new Error(
        "A system error occurred: uv_os_homedir returned ENOENT (no such file or directory)",
      );
      error.code = "ERR_SYSTEM_ERROR";
      throw error;
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => homedir(), { code: "ERR_SYSTEM_ERROR" });
      let root;
      assert.doesNotThrow(() => {
        root = cacheRootDir({});
      });
      assert.equal(root, path.join(tmpdir(), "aislop-check"));
    } finally {
      os.homedir = original;
      syncBuiltinESMExports();
    }
    assert.doesNotThrow(() => homedir());
  });

  it("ホームが空文字なら、一時フォルダの下の aislop-check になる", () => {
    const original = os.homedir;
    os.homedir = () => "";
    syncBuiltinESMExports();
    try {
      assert.equal(cacheRootDir({}), path.join(tmpdir(), "aislop-check"));
    } finally {
      os.homedir = original;
      syncBuiltinESMExports();
    }
  });

  it("リポジトリの中（node_modules や直下）には置かない", () => {
    for (const env of [
      {},
      { XDG_CACHE_HOME: "/xdg" },
      { AISLOP_CHECK_CACHE_DIR: "/somewhere/cache" },
    ]) {
      const root = cacheRootDir(env);
      assert.ok(path.isAbsolute(root));
      assert.ok(!root.split(path.sep).includes("node_modules"));
    }
  });

  it("相対パスの指定は、絶対パスへ解決してから返す（issue #31）", () => {
    const fromEnv = cacheRootDir({ AISLOP_CHECK_CACHE_DIR: "relative-cache" });
    assert.ok(path.isAbsolute(fromEnv));
    assert.equal(fromEnv, path.resolve("relative-cache"));
    const fromXdg = cacheRootDir({ XDG_CACHE_HOME: "relative-xdg" });
    assert.ok(path.isAbsolute(fromXdg));
    assert.equal(fromXdg, path.resolve("relative-xdg", "aislop-check"));
  });

  it("置き場所がリポジトリの中なら失敗し、外なら通る（issue #31）", () => {
    const root = path.join(path.sep, "work", "repo");
    for (const inside of [
      root,
      path.join(root, ".aislop-check"),
      path.join(root, "sub", "cache"),
    ]) {
      assert.throws(
        () => assertCacheDirOutsideRoot(inside, root),
        /リポジトリの中になっています/,
        `${inside} はリポジトリの中`,
      );
    }
    for (const outside of [
      path.join(path.sep, "work", "cache"),
      path.join(path.sep, "work", "repo2", "cache"),
      path.join(path.sep, "cache"),
    ]) {
      assertCacheDirOutsideRoot(outside, root);
    }
  });

  it("パスの途中のシンボリックリンクを解決してから判定する（issue #31）", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aislop-link-"));
    try {
      const realRoot = mkdtempSync(path.join(base, "repo-"));
      const linkRoot = path.join(base, "link-repo");
      symlinkSync(realRoot, linkRoot, "dir");
      assert.throws(
        () => assertCacheDirOutsideRoot(path.join(linkRoot, "inner"), realRoot),
        /リポジトリの中になっています/,
      );
      assert.throws(
        () => assertCacheDirOutsideRoot(path.join(realRoot, "inner"), linkRoot),
        /リポジトリの中になっています/,
      );
      const realOutside = mkdtempSync(path.join(base, "outside-"));
      const linkOutside = path.join(base, "link-outside");
      symlinkSync(realOutside, linkOutside, "dir");
      assertCacheDirOutsideRoot(linkOutside, realRoot);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("リポジトリ内の判定は、相対パスで与えても解決してから行う（issue #31）", () => {
    const root = process.cwd();
    assert.throws(
      () => assertCacheDirOutsideRoot(".", root),
      /リポジトリの中になっています/,
    );
    assert.throws(
      () => assertCacheDirOutsideRoot(path.join("sub", "cache"), root),
      /リポジトリの中になっています/,
    );
    assertCacheDirOutsideRoot(path.join("..", "outside-cache"), root);
  });
});

describe("制限時間（issue #20）", () => {
  it("全体予算から経過を引いた残り時間を子へ渡す", () => {
    assert.equal(remainingBudgetMs(660_000, 1_000, 46_000), 615_000);
    assert.equal(remainingBudgetMs(660_000, 1_000, 661_000), 0);
    assert.ok(remainingBudgetMs(660_000, 1_000, 700_000) < 0);
  });

  it("取得の制限時間は、固定の60秒と全体予算の残り時間の小さい方にする（issue #25）", () => {
    assert.equal(fetchTimeoutMs(120_000), FETCH_TIMEOUT_MS);
    assert.equal(fetchTimeoutMs(30_000), 30_000);
    assert.equal(fetchTimeoutMs(0), 0);
    assert.equal(fetchTimeoutMs(-1), 0);
  });

  it("子プロセスの制限時間は既定660秒で、正の整数だけで上書きできる", () => {
    assert.equal(RUN_TIMEOUT_MS, 660_000);
    assert.equal(FETCH_TIMEOUT_MS, 60_000);
    assert.equal(childTimeoutMs({}), 660_000);
    assert.equal(
      childTimeoutMs({ AISLOP_CHECK_RUN_TIMEOUT_MS: "1234" }),
      1234,
    );
    for (const bad of ["abc", "0", "-5", "1.5", ""]) {
      assert.equal(
        childTimeoutMs({ AISLOP_CHECK_RUN_TIMEOUT_MS: bad }),
        660_000,
        `AISLOP_CHECK_RUN_TIMEOUT_MS=${bad} は既定に戻る`,
      );
    }
  });

  it("runPinnedCommand は終了コードをそのまま返し、止まった子は制限時間で落とす", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-run-"));
    try {
      const exit3 = path.join(dir, "exit3.mjs");
      writeFileSync(exit3, "process.exit(3);\n");
      assert.equal(
        await runPinnedCommand([exit3], {
          cwd: dir,
          env: process.env,
          timeoutMs: 10_000,
        }),
        3,
      );
      const sleeper = path.join(dir, "sleeper.mjs");
      writeFileSync(sleeper, "setTimeout(() => {}, 30_000);\n");
      const started = Date.now();
      const code = await runPinnedCommand([sleeper], {
        cwd: dir,
        env: process.env,
        timeoutMs: 200,
      });
      const elapsed = Date.now() - started;
      assert.equal(code, 1);
      assert.ok(elapsed < 10_000, `制限時間200ミリ秒に対し ${elapsed} ミリ秒かかった`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 寝続ける孫プロセスを起動し、その pid をファイルへ書く子スクリプト。
  const writeGrandchildDriver = (dir) => {
    const driver = path.join(dir, "driver.mjs");
    writeFileSync(
      driver,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
        'writeFileSync(path.join(process.cwd(), "grandchild.pid"), String(gc.pid));',
        "setTimeout(() => {}, 30_000);",
        "",
      ].join("\n"),
    );
    return driver;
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

  it("制限時間の超過で、子の孫プロセスも残らない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-"));
    try {
      const driver = writeGrandchildDriver(dir);
      const code = await runPinnedCommand([driver], {
        cwd: dir,
        env: process.env,
        timeoutMs: 500,
      });
      assert.equal(code, 1);
      const grandchildPid = Number(
        readFileSync(path.join(dir, "grandchild.pid"), "utf8"),
      );
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が制限時間の後も残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("起動役が SIGTERM を受けたら、子の孫プロセスも残らない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-sig-"));
    try {
      const childDriver = writeGrandchildDriver(dir);
      // runPinnedCommand を回すだけの起動役役のプロセス。
      const runner = path.join(dir, "runner.mjs");
      writeFileSync(
        runner,
        [
          `const m = await import(${JSON.stringify(bootstrapUrl)});`,
          `await m.runPinnedCommand([process.argv[2]], {`,
          `  cwd: process.cwd(),`,
          `  env: process.env,`,
          `  timeoutMs: 30_000,`,
          `});`,
        ].join("\n"),
      );
      const proc = spawn(process.execPath, [runner, childDriver], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = new Promise((r) => proc.on("close", r));
      const pidFile = path.join(dir, "grandchild.pid");
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(pidFile), "子が孫プロセスを起動しなかった");
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      proc.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が SIGTERM の後も残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("import しても main は走らない（entry guard）", () => {
    assert.ok(existsSync(path.join(here, "bootstrap.mjs")));
    // このテストファイル自体が bootstrap.mjs を import して import できている
    // ことが、entry guard の証拠になる（main が走れば process.exit する）。
  });

  it("直接の子が先に終わっても、SIGTERM を無視する孫は強制終了で残らない（issue #24）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-stubborn-"));
    try {
      // 子は、SIGTERM を無視する孫を同じグループに起動してから寝続ける。
      // 制限時間で子へ SIGTERM が届くと子は死ぬが、孫は残ろうとする。
      const child = path.join(dir, "child.mjs");
      writeFileSync(
        child,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'import path from "node:path";',
          'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setTimeout(() => {}, 30000)"], { stdio: "ignore" });',
          'writeFileSync(path.join(process.cwd(), "grandchild.pid"), String(gc.pid));',
          "setTimeout(() => {}, 30_000);",
          "",
        ].join("\n"),
      );
      const code = await runPinnedCommand([child], {
        cwd: dir,
        env: process.env,
        timeoutMs: 300,
        graceMs: 500,
      });
      assert.equal(code, 1);
      const grandchildPid = Number(
        readFileSync(path.join(dir, "grandchild.pid"), "utf8"),
      );
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が強制終了の予約の解除で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("シグナル転送では子の後始末が済むため、別グループの孫も残らない（issue #23）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-forward-"));
    try {
      // 検査を模した子: 別グループで孫を起動し、SIGTERM を受けたら
      // 孫のグループを終了してから終わる。起動役が即 SIGKILL すると、
      // この後始末が走らず孫が残る。
      const child = path.join(dir, "checker-like.mjs");
      writeFileSync(
        child,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'import path from "node:path";',
          'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });',
          'writeFileSync(path.join(process.cwd(), "grandchild.pid"), String(gc.pid));',
          'process.on("SIGTERM", () => {',
          '  try { process.kill(-gc.pid, "SIGKILL"); } catch {}',
          "  process.exit(0);",
          "});",
          "setTimeout(() => {}, 30_000);",
          "",
        ].join("\n"),
      );
      const runner = path.join(dir, "runner.mjs");
      writeFileSync(
        runner,
        [
          `const m = await import(${JSON.stringify(bootstrapUrl)});`,
          `await m.runPinnedCommand([process.argv[2]], {`,
          `  cwd: process.cwd(),`,
          `  env: process.env,`,
          `  timeoutMs: 30_000,`,
          `});`,
        ].join("\n"),
      );
      const proc = spawn(process.execPath, [runner, child], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = new Promise((r) => proc.on("close", r));
      const pidFile = path.join(dir, "grandchild.pid");
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(pidFile), "子が孫プロセスを起動しなかった");
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      proc.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} がシグナル転送の即 SIGKILL で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("終了の層の順序と全体タイマー（プルリクエスト #26 のレビュー指摘）", () => {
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

  // 検査を模した子: 別グループで SIGTERM を無視する孫を起動し、SIGTERM を
  // 受けたら孫のグループへ信号を転送し、検査自身の猶予を模した1.5秒の
  // 遅れの後に孫のグループを強制終了してから終わる。起動役の猶予が
  // この遅れ以下だと、起動役が先に子を強制終了し、孫が残る。
  const writeDelayedChecker = (dir) => {
    const child = path.join(dir, "delayed-checker.mjs");
    writeFileSync(
      child,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const gc = spawn(process.execPath, ["-e", "process.on(\'SIGTERM\', () => {}); setTimeout(() => {}, 30000)"], { stdio: "ignore", detached: true });',
        'writeFileSync(path.join(process.cwd(), "grandchild.pid"), String(gc.pid));',
        'process.on("SIGTERM", () => {',
        '  try { process.kill(-gc.pid, "SIGTERM"); } catch {}',
        "  setTimeout(() => {",
        '    try { process.kill(-gc.pid, "SIGKILL"); } catch {}',
        "    process.exit(0);",
        "  }, 1_500);",
        "});",
        "setTimeout(() => {}, 30_000);",
        "",
      ].join("\n"),
    );
    return child;
  };

  it("起動役の猶予は、検査の猶予より十分長い", () => {
    assert.ok(
      TREE_KILL_GRACE_MS > CHECKER_TREE_KILL_GRACE_MS + 2_000,
      `起動役の猶予 ${TREE_KILL_GRACE_MS} ミリ秒は、検査の猶予 ${CHECKER_TREE_KILL_GRACE_MS} ミリ秒より十分長くなければならない`,
    );
  });

  it("制限時間の超過でも、後始末に時間のかかる検査の下の孫は残らない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-layered-"));
    try {
      const child = writeDelayedChecker(dir);
      const code = await runPinnedCommand([child], {
        cwd: dir,
        env: process.env,
        timeoutMs: 300,
        graceMs: 3_000,
      });
      assert.equal(code, 1);
      const grandchildPid = Number(
        readFileSync(path.join(dir, "grandchild.pid"), "utf8"),
      );
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が、起動役の先行した強制終了で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("起動役が SIGTERM を受けても、後始末に時間のかかる検査の下の孫は残らない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-layered-sig-"));
    try {
      const child = writeDelayedChecker(dir);
      const runner = path.join(dir, "runner.mjs");
      writeFileSync(
        runner,
        [
          `const m = await import(${JSON.stringify(bootstrapUrl)});`,
          `await m.runPinnedCommand([process.argv[2]], {`,
          `  cwd: process.cwd(),`,
          `  env: process.env,`,
          `  timeoutMs: 30_000,`,
          `  graceMs: 3_000,`,
          `});`,
        ].join("\n"),
      );
      const proc = spawn(process.execPath, [runner, child], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = new Promise((r) => proc.on("close", r));
      const pidFile = path.join(dir, "grandchild.pid");
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(pidFile), "子が孫プロセスを起動しなかった");
      const grandchildPid = Number(readFileSync(pidFile, "utf8"));
      proc.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が、起動役の先行した強制終了で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 全体タイマーが残る起動役役のプロセスを作る。制限時間と猶予は、
  // テストごとに変えられるよう引数で受ける。
  const writeRunner = (dir, timeoutMs) => {
    const runner = path.join(dir, "runner.mjs");
    writeFileSync(
      runner,
      [
        `const m = await import(${JSON.stringify(bootstrapUrl)});`,
        `await m.runPinnedCommand([process.argv[2]], {`,
        `  cwd: process.cwd(),`,
        `  env: process.env,`,
        `  timeoutMs: ${timeoutMs},`,
        `  graceMs: 3_000,`,
        `});`,
      ].join("\n"),
    );
    return runner;
  };
  const runUntilGrandchild = async (dir, runner, child) => {
    const proc = spawn(process.execPath, [runner, child], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = new Promise((r) => proc.on("close", r));
    const pidFile = path.join(dir, "grandchild.pid");
    const deadline = Date.now() + 5_000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(existsSync(pidFile), "子が孫プロセスを起動しなかった");
    return { proc, closed, grandchildPid: Number(readFileSync(pidFile, "utf8")) };
  };

  it("信号を転送したら全体タイマーは解除され、子の後始末は中断しない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-timer-"));
    try {
      const child = writeDelayedChecker(dir);
      const runner = writeRunner(dir, 800);
      const { proc, closed, grandchildPid } = await runUntilGrandchild(
        dir,
        runner,
        child,
      );
      // 全体タイマー（800ミリ秒）が切れる前に信号を送る。タイマーが
      // 残っていると、切れ目に SIGTERM が再送され、受け手を外した子が
      // 既定動作で死んで、1.5秒かかる後始末が中断する。
      proc.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が、全体タイマーの再送した信号で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("制限時間の超過の後に信号を受けても、子の後始末は中断しない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-tree-timer2-"));
    try {
      const child = writeDelayedChecker(dir);
      const runner = writeRunner(dir, 300);
      const { proc, closed, grandchildPid } = await runUntilGrandchild(
        dir,
        runner,
        child,
      );
      // 制限時間（300ミリ秒）が切れて、子が後始末（1.5秒）を始めた後に
      // 信号を送る。既に送った SIGTERM を再送すると、受け手を外した子が
      // 既定動作で死んで後始末が中断する。
      await new Promise((r) => setTimeout(r, 600));
      proc.kill("SIGTERM");
      await closed;
      assert.ok(
        await waitUntilDead(grandchildPid),
        `孫プロセス ${grandchildPid} が、転送の再送した信号で残っている`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("起動役の自己 SHA-256 照合（issue #52）", () => {
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const loadVerifySelfHash = async () => {
    const mod = await import("./bootstrap.mjs");
    assert.equal(
      typeof mod.verifySelfHash,
      "function",
      "bootstrap.mjs が verifySelfHash を export していない",
    );
    return mod.verifySelfHash;
  };
  const sampleCopy = Buffer.from("// bootstrap copy\nconsole.log('ok');\n");
  const samplePin = (bootstrapHash, ref = "aislop-check-v9") => ({
    ref,
    files: {
      "bootstrap.mjs": bootstrapHash,
      "check-aislop.mjs": sha256("check-aislop.mjs"),
      "check-aislop.test.mjs": sha256("check-aislop.test.mjs"),
    },
  });

  it("B1: 写しと pin.files['bootstrap.mjs'] が完全一致すれば 64 桁小文字 SHA-256 を返す", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b1-"));
    try {
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, sampleCopy);
      const expected = sha256(sampleCopy);
      const actual = verifySelfHash(copyPath, samplePin(expected));
      assert.equal(actual, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B2: 写し末尾に 1 行追加すると両ハッシュを含む例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b2-"));
    try {
      const tampered = Buffer.concat([sampleCopy, Buffer.from("// tampered\n")]);
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, tampered);
      const expected = sha256(sampleCopy);
      const actual = sha256(tampered);
      assert.throws(
        () => verifySelfHash(copyPath, samplePin(expected)),
        (error) => {
          assert.match(error.message, /SHA-256 が.*合いません/);
          assert.ok(error.message.includes(expected));
          assert.ok(error.message.includes(actual));
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B3: 写し内部の 1 バイトを改変すると不一致の例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b3-"));
    try {
      const modified = Buffer.from(
        sampleCopy.toString("utf8").replace("ok", "ng"),
      );
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, modified);
      const expected = sha256(sampleCopy);
      const actual = sha256(modified);
      assert.throws(
        () => verifySelfHash(copyPath, samplePin(expected)),
        (error) => {
          assert.match(error.message, /SHA-256 が.*合いません/);
          assert.ok(error.message.includes(expected));
          assert.ok(error.message.includes(actual));
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B4: pin が新版で写しが旧版（v8 相当）のままなら pin.ref と両ハッシュを含む例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b4-"));
    try {
      const oldCopy = Buffer.from("// aislop-check-v8 bootstrap\n");
      const newCopy = Buffer.from("// aislop-check-v9 bootstrap\n");
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, oldCopy);
      const expected = sha256(newCopy);
      const actual = sha256(oldCopy);
      assert.throws(
        () => verifySelfHash(copyPath, samplePin(expected, "aislop-check-v9")),
        (error) => {
          assert.ok(error.message.includes("aislop-check-v9"));
          assert.ok(error.message.includes(expected));
          assert.ok(error.message.includes(actual));
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B5: pin.files['bootstrap.mjs'] が欠落（未定義・null・空文字）なら fail-closed で例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b5-"));
    try {
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, sampleCopy);
      for (const value of [undefined, null, ""]) {
        const pin = samplePin(value);
        if (value === undefined) delete pin.files["bootstrap.mjs"];
        assert.throws(
          () => verifySelfHash(copyPath, pin),
          /files\["bootstrap\.mjs"\] がありません/,
          `value=${JSON.stringify(value)}`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B6: pin.files['bootstrap.mjs'] が形式不正（桁数違い・非 hex・接頭辞・末尾改行・数値）なら例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b6-"));
    try {
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, sampleCopy);
      const good = sha256(sampleCopy);
      for (const [label, bad] of [
        ["63桁", good.slice(1)],
        ["65桁", `${good}0`],
        ["非hex文字", `g${good.slice(1)}`],
        ["sha256:接頭辞", `sha256:${good}`],
        ["末尾改行", `${good}\n`],
        ["数値", 12345],
      ]) {
        assert.throws(
          () => verifySelfHash(copyPath, samplePin(bad)),
          /64 桁小文字の SHA-256 ではありません/,
          label,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B7: pin.files['bootstrap.mjs'] が 64 桁大文字 hex なら小文字を促す例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b7-"));
    try {
      const copyPath = path.join(dir, "aislop-check-bootstrap.mjs");
      writeFileSync(copyPath, sampleCopy);
      const upper = sha256(sampleCopy).toUpperCase();
      assert.throws(
        () => verifySelfHash(copyPath, samplePin(upper)),
        /小文字の 16 進数 64 桁で書いてください/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B8: 生バイト比較で LF 一致は通り、CRLF 化した写しは不一致で例外を投げる", async () => {
    const verifySelfHash = await loadVerifySelfHash();
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b8-"));
    try {
      const lf = Buffer.from("line1\nline2\n");
      const crlf = Buffer.from("line1\r\nline2\r\n");
      const lfHash = sha256(lf);
      const lfPath = path.join(dir, "lf.mjs");
      const crlfPath = path.join(dir, "crlf.mjs");
      writeFileSync(lfPath, lf);
      writeFileSync(crlfPath, crlf);
      assert.equal(verifySelfHash(lfPath, samplePin(lfHash)), lfHash);
      assert.throws(
        () => verifySelfHash(crlfPath, samplePin(lfHash)),
        /SHA-256 が.*合いません/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const runBootstrapCli = (dir, { copyBytes, pin }) => {
    const scriptsDir = path.join(dir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const copyPath = path.join(scriptsDir, "aislop-check-bootstrap.mjs");
    const pinPath = path.join(scriptsDir, "aislop-check-pin.json");
    writeFileSync(copyPath, copyBytes);
    writeFileSync(pinPath, JSON.stringify(pin, null, 2));
    const cacheDir = path.join(dir, "cache-unused");
    const fetchLog = path.join(dir, "fetch-called.log");
    const preloadPath = path.join(dir, "no-network.mjs");
    writeFileSync(
      preloadPath,
      [
        'import { appendFileSync } from "node:fs";',
        `const logPath = ${JSON.stringify(fetchLog)};`,
        "globalThis.fetch = async (url) => {",
        '  appendFileSync(logPath, `${String(url)}\\n`);',
        '  throw new Error("network blocked in test");',
        "};",
      ].join("\n"),
    );
    const child = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, copyPath, "check"],
      {
        cwd: dir,
        env: { ...process.env, AISLOP_CHECK_CACHE_DIR: cacheDir },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    return {
      status: child.status,
      stderr: child.stderr,
      cacheExists: existsSync(cacheDir),
      fetchCalled: existsSync(fetchLog),
    };
  };

  it("B9: CLI 起動時に改ざん写しを検出したら終了コード 1 で即終了し、キャッシュ未生成・ネットワーク未アクセス", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b9-"));
    try {
      const original = readFileSync(path.join(here, "bootstrap.mjs"));
      const tampered = Buffer.concat([original, Buffer.from("// tampered\n")]);
      const expected = sha256(original);
      const actual = sha256(tampered);
      const result = runBootstrapCli(dir, {
        copyBytes: tampered,
        pin: samplePin(expected),
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /SHA-256 が.*合いません/);
      assert.ok(result.stderr.includes(expected), result.stderr);
      assert.ok(result.stderr.includes(actual), result.stderr);
      assert.equal(result.cacheExists, false, "キャッシュが生成されてはならない");
      assert.equal(result.fetchCalled, false, "ネットワークアクセスが発生してはならない");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B10: CLI 起動時に bootstrap.mjs キー欠落なら終了コード 1 で即終了し、欠落メッセージを出力する", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-self-b10-"));
    try {
      const original = readFileSync(path.join(here, "bootstrap.mjs"));
      const pin = samplePin(sha256(original));
      delete pin.files["bootstrap.mjs"];
      const result = runBootstrapCli(dir, {
        copyBytes: original,
        pin,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /files\["bootstrap\.mjs"\] がありません/);
      assert.equal(result.cacheExists, false, "キャッシュが生成されてはならない");
      assert.equal(result.fetchCalled, false, "ネットワークアクセスが発生してはならない");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("正本取得の一時障害リトライ", () => {
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const ref = "aislop-check-v12";
  const fileName = "check-aislop.mjs";
  const bodyBytes = Buffer.from("// canonical checker\nexport const ok = true;\n");
  const expectedHash = sha256(bodyBytes);
  const makeTempCache = (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "aislop-retry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const okResponse = (bytes = bodyBytes) => new Response(bytes, { status: 200 });

  it("HTTP 503 → 200 で回復し、キャッシュ保存・ハッシュ照合・body.cancel() 呼び出しを確認する", async (t) => {
    const cacheDir = makeTempCache(t);
    const sleeps = [];
    let attempts = 0;
    let cancelled = 0;
    const fetchImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 503,
          body: {
            cancel: async () => {
              cancelled += 1;
            },
          },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return okResponse();
    };
    const cachePath = await fetchCanonicalFile(
      ref,
      fileName,
      expectedHash,
      cacheDir,
      60_000,
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    assert.equal(attempts, 2);
    assert.equal(cancelled, 1);
    assert.deepEqual(sleeps, [2_000]);
    assert.equal(cachePath, path.join(cacheDir, fileName));
    assert.deepEqual(readFileSync(cachePath), bodyBytes);
  });

  it("HTTP 429 → 500 → 502 → 503 → 599 → 200 で 6 試行目に回復する（合計待機 60 秒）", async (t) => {
    const cacheDir = makeTempCache(t);
    const sleeps = [];
    const statuses = [429, 500, 502, 503, 599, 200];
    let attempts = 0;
    const fetchImpl = async () => {
      const status = statuses[attempts];
      attempts += 1;
      return status === 200 ? okResponse() : new Response("retry", { status });
    };
    const cachePath = await fetchCanonicalFile(
      ref,
      fileName,
      expectedHash,
      cacheDir,
      60_000,
      {
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    assert.equal(attempts, 6);
    assert.deepEqual(sleeps, [2_000, 4_000, 8_000, 16_000, 30_000]);
    assert.deepEqual(readFileSync(cachePath), bodyBytes);
  });

  it("許可リストの一時的ネットワーク例外（ECONNRESET / UND_ERR_SOCKET / 本文切断）→ 200 で回復する", async (t) => {
    for (const [label, makeFetch] of [
      [
        "ECONNRESET",
        (counter) => async () => {
          counter.n += 1;
          if (counter.n === 1) {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("read ECONNRESET"), {
                code: "ECONNRESET",
              }),
            });
          }
          return okResponse();
        },
      ],
      [
        "UND_ERR_SOCKET",
        (counter) => async () => {
          counter.n += 1;
          if (counter.n === 1) {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("other side closed"), {
                code: "UND_ERR_SOCKET",
              }),
            });
          }
          return okResponse();
        },
      ],
      [
        "本文読み取り中の UND_ERR_BODY_TIMEOUT",
        (counter) => async () => {
          counter.n += 1;
          if (counter.n === 1) {
            return {
              status: 200,
              arrayBuffer: async () => {
                throw Object.assign(new Error("body timeout"), {
                  code: "UND_ERR_BODY_TIMEOUT",
                });
              },
            };
          }
          return okResponse();
        },
      ],
    ]) {
      const cacheDir = makeTempCache(t);
      const sleeps = [];
      const counter = { n: 0 };
      const cachePath = await fetchCanonicalFile(
        ref,
        fileName,
        expectedHash,
        cacheDir,
        60_000,
        {
          fetchImpl: makeFetch(counter),
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(counter.n, 2, label);
      assert.deepEqual(sleeps, [2_000], label);
      assert.deepEqual(readFileSync(cachePath), bodyBytes, label);
    }
  });

  it("503 連続でリトライ上限を超過すると 6 試行でエラーになる", async (t) => {
    const cacheDir = makeTempCache(t);
    const sleeps = [];
    let attempts = 0;
    const fetchImpl = async () => {
      attempts += 1;
      return new Response("unavailable", { status: 503 });
    };
    await assert.rejects(
      () =>
        fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
          fetchImpl,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      /HTTP 503/,
    );
    assert.equal(attempts, 6);
    assert.deepEqual(sleeps, [2_000, 4_000, 8_000, 16_000, 30_000]);
    assert.equal(existsSync(path.join(cacheDir, fileName)), false);
  });

  it("タイムアウト系例外は最大 1 回リトライ（計 2 試行）で打ち切り、毎回新しい AbortSignal を渡す", async (t) => {
    for (const [label, makeError] of [
      ["TimeoutError", () => new DOMException("timed out", "TimeoutError")],
      ["AbortError", () => new DOMException("aborted", "AbortError")],
      [
        "UND_ERR_CONNECT_TIMEOUT",
        () =>
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect timeout"), {
              code: "UND_ERR_CONNECT_TIMEOUT",
            }),
          }),
      ],
      [
        "ETIMEDOUT",
        () =>
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
          }),
      ],
    ]) {
      const cacheDir = makeTempCache(t);
      const sleeps = [];
      const signals = [];
      const fetchImpl = async (_url, init) => {
        signals.push(init?.signal);
        throw makeError();
      };
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }),
        /取得できませんでした/,
        label,
      );
      assert.equal(signals.length, 2, `${label}: 計 2 試行で打ち切り`);
      assert.ok(signals[0] instanceof AbortSignal, label);
      assert.ok(signals[1] instanceof AbortSignal, label);
      assert.notEqual(signals[0], signals[1], `${label}: 毎回新しい AbortSignal`);
      assert.deepEqual(sleeps, [2_000], label);
    }
  });

  it("残り予算（remainingBudgetMs）が不足すると待機せずリトライを打ち切る", async (t) => {
    for (const [label, remainingAfterFirst] of [
      ["delayMs > remaining (500ms 残り)", 500],
      ["delayMs === remaining (2000ms 残り)", 2_000],
      ["remaining <= 0 (0ms 残り)", 0],
    ]) {
      const cacheDir = makeTempCache(t);
      const sleeps = [];
      let attempts = 0;
      let currentTime = 10_000;
      const budgetMs = 5_000;
      const startedAt = 10_000;
      const fetchImpl = async () => {
        attempts += 1;
        currentTime = startedAt + (budgetMs - remainingAfterFirst);
        return new Response("unavailable", { status: 503 });
      };
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, budgetMs, {
            fetchImpl,
            budgetMs,
            startedAt,
            now: () => currentTime,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }),
        /HTTP 503/,
        label,
      );
      assert.equal(attempts, 1, label);
      assert.deepEqual(sleeps, [], label);
    }
  });

  it("非一時的エラー（非リトライ HTTP ステータス・空本文・不正応答・非許可例外・ハッシュ不一致）は試行 1 回で即失敗する", async (t) => {
    const cases = [
      ["HTTP 404", () => new Response("not found", { status: 404 }), /HTTP 404/],
      ["HTTP 400", () => new Response("bad", { status: 400 }), /HTTP 400/],
      ["HTTP 403", () => new Response("forbidden", { status: 403 }), /HTTP 403/],
      ["HTTP 600", () => ({ status: 600 }), /HTTP 600/],
      ["HTTP 204", () => new Response(null, { status: 204 }), /HTTP 204/],
      ["空本文", () => new Response(Buffer.alloc(0), { status: 200 }), /応答の本文が空/],
      ["不正応答 null", () => null, /応答が不正/],
      ["不正応答 status 欠如", () => ({}), /応答が不正/],
      ["不正応答 arrayBuffer 欠如", () => ({ status: 200 }), /応答が不正/],
      [
        "自己署名証明書",
        () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("self signed certificate"), {
              code: "DEPTH_ZERO_SELF_SIGNED_CERT",
            }),
          });
        },
        /fetch failed/,
      ],
      [
        "HTTP 解析エラー",
        () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("Parse Error"), {
              code: "HPE_INVALID_CONSTANT",
            }),
          });
        },
        /fetch failed/,
      ],
      [
        "壊れた gzip",
        () => ({
          status: 200,
          arrayBuffer: async () => {
            throw Object.assign(new Error("incorrect header check"), {
              code: "Z_DATA_ERROR",
            });
          },
        }),
        /incorrect header check/,
      ],
      [
        "cause 無し TypeError('fetch failed')",
        () => {
          throw new TypeError("fetch failed");
        },
        /fetch failed/,
      ],
      [
        "ERR_INVALID_URL",
        () => {
          throw Object.assign(new TypeError("Invalid URL"), {
            code: "ERR_INVALID_URL",
          });
        },
        /Invalid URL/,
      ],
      [
        "redirect メッセージ例外",
        () => {
          throw new TypeError("fetch failed", {
            cause: new Error("unexpected redirect"),
          });
        },
        /fetch failed/,
      ],
      [
        "SHA-256 ハッシュ不一致",
        () => okResponse(Buffer.from("different content")),
        /ハッシュが pin と合いません/,
      ],
    ];
    for (const [label, handler, pattern] of cases) {
      const cacheDir = makeTempCache(t);
      const sleeps = [];
      let attempts = 0;
      const fetchImpl = async () => {
        attempts += 1;
        return handler();
      };
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }),
        pattern,
        label,
      );
      assert.equal(attempts, 1, `${label}: 1 回のみ`);
      assert.deepEqual(sleeps, [], `${label}: 待機なし`);
      assert.equal(existsSync(path.join(cacheDir, fileName)), false, label);
    }
  });

  it("実 http.createServer の 302 リダイレクト応答に対し、実 fetch は追従もリトライもせず 1 回で即失敗する", async (t) => {
    const cacheDir = makeTempCache(t);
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
    let attempts = 0;
    const sleeps = [];
    await assert.rejects(
      () =>
        fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
          fetchImpl: (_url, init) => {
            attempts += 1;
            return realFetch(`http://127.0.0.1:${port}/redirect`, init);
          },
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      /取得できませんでした/,
    );
    assert.equal(attempts, 1);
    assert.equal(serverHits, 1);
    assert.deepEqual(sleeps, []);
  });

  it("注入オプション不正値（maxRetries / retryDelaysMs / sleep / now）を入口で検証する", async (t) => {
    const cacheDir = makeTempCache(t);
    const dummyFetch = async () => okResponse();
    for (const badMax of [-1, 1.5, 6, Number.NaN, "2"]) {
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: dummyFetch,
            maxRetries: badMax,
          }),
        RangeError,
      );
    }
    for (const badDelays of ["1000", [-1], [Number.POSITIVE_INFINITY], [null]]) {
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: dummyFetch,
            retryDelaysMs: badDelays,
          }),
        RangeError,
      );
    }
    for (const badSleep of [null, 123, "noop"]) {
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: dummyFetch,
            sleep: badSleep,
          }),
        TypeError,
      );
    }
    await assert.rejects(
      () =>
        fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
          fetchImpl: dummyFetch,
          now: "not-a-fn",
        }),
      TypeError,
    );
    for (const badBudget of [-1, Number.NaN, Number.POSITIVE_INFINITY, "1000"]) {
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: dummyFetch,
            budgetMs: badBudget,
          }),
        RangeError,
      );
    }
    for (const badStartedAt of [Number.NaN, Number.POSITIVE_INFINITY, "0"]) {
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: dummyFetch,
            startedAt: badStartedAt,
          }),
        RangeError,
      );
    }
  });

  it("budgetMs と timeoutMs が異なるとき、startedAt と now() からの残り予算で試行タイムアウトを配線する", async (t) => {
    const cacheDir = makeTempCache(t);
    const observedTimeouts = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms) => {
      observedTimeouts.push(ms);
      return realTimeout(ms);
    });
    const sleeps = [];
    let currentTime = 12_000; // startedAt(10_000) より 2_000ms 経過済み
    let attempts = 0;
    const fetchImpl = async () => {
      attempts += 1;
      if (attempts === 1) {
        currentTime += 500; // 試行 1 に 500ms 消費 -> 残り 2_500ms
        return new Response("unavailable", { status: 503 });
      }
      return okResponse();
    };
    const cachePath = await fetchCanonicalFile(
      ref,
      fileName,
      expectedHash,
      cacheDir,
      60_000, // timeoutMs は 60_000 だが、budgetMs=5_000 と startedAt=10_000 が優先される
      {
        fetchImpl,
        budgetMs: 5_000,
        startedAt: 10_000,
        now: () => currentTime,
        sleep: async (ms) => {
          sleeps.push(ms);
          currentTime += ms; // 2_000ms 待機 -> 残り 500ms
        },
      },
    );
    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [2_000]);
    assert.deepEqual(observedTimeouts, [3_000, 500]);
    assert.deepEqual(readFileSync(cachePath), bodyBytes);
  });

  it("残り予算 0（timeoutMs=0 または remaining<=0）のときは fetchImpl を 1 回も呼ばずに失敗する", async (t) => {
    for (const [label, timeoutMs, options] of [
      ["timeoutMs = 0", 0, {}],
      [
        "remaining <= 0 (startedAt + budgetMs <= now)",
        60_000,
        { budgetMs: 5_000, startedAt: 10_000, now: () => 15_000 },
      ],
      [
        "remaining < 0",
        60_000,
        { budgetMs: 5_000, startedAt: 10_000, now: () => 16_000 },
      ],
    ]) {
      const cacheDir = makeTempCache(t);
      let attempts = 0;
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, timeoutMs, {
            fetchImpl: async () => {
              attempts += 1;
              return okResponse();
            },
            ...options,
          }),
        /制限時間を超過/,
        label,
      );
      assert.equal(attempts, 0, `${label}: fetchImpl を呼ばない`);
    }
  });

  it("許可リストのエラーコードおよびエラー名全件がリトライ対象として回復する", async (t) => {
    const retryableCodes = [
      "ECONNRESET",
      "ECONNREFUSED",
      "ECONNABORTED",
      "EPIPE",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "UND_ERR_SOCKET",
      "UND_ERR_CLOSED",
      "UND_ERR_DESTROYED",
      "UND_ERR_ABORTED",
      "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ];
    for (const code of retryableCodes) {
      const cacheDir = makeTempCache(t);
      let attempts = 0;
      const cachePath = await fetchCanonicalFile(
        ref,
        fileName,
        expectedHash,
        cacheDir,
        60_000,
        {
          fetchImpl: async () => {
            attempts += 1;
            if (attempts === 1) {
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error(`err ${code}`), { code }),
              });
            }
            return okResponse();
          },
          sleep: async () => {},
        },
      );
      assert.equal(attempts, 2, `code=${code}`);
      assert.deepEqual(readFileSync(cachePath), bodyBytes, `code=${code}`);
    }
    const retryableNames = [
      "SocketError",
      "TimeoutError",
      "AbortError",
      "ConnectTimeoutError",
      "HeadersTimeoutError",
      "BodyTimeoutError",
    ];
    for (const name of retryableNames) {
      const cacheDir = makeTempCache(t);
      let attempts = 0;
      const cachePath = await fetchCanonicalFile(
        ref,
        fileName,
        expectedHash,
        cacheDir,
        60_000,
        {
          fetchImpl: async () => {
            attempts += 1;
            if (attempts === 1) {
              const err = new Error(`err ${name}`);
              err.name = name;
              throw err;
            }
            return okResponse();
          },
          sleep: async () => {},
        },
      );
      assert.equal(attempts, 2, `name=${name}`);
      assert.deepEqual(readFileSync(cachePath), bodyBytes, `name=${name}`);
    }
  });

  it("redirect 文言と許可リスト code を併せ持つ例外や NON_RETRYABLE_CODES は 1 回で即失敗する", async (t) => {
    const cases = [
      [
        "redirect 文言 + ECONNRESET",
        () =>
          new TypeError("unexpected redirect", {
            cause: Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET",
            }),
          }),
      ],
      [
        "cause に redirect 文言 + 親に UND_ERR_SOCKET",
        () =>
          Object.assign(
            new Error("socket error", { cause: new Error("redirect blocked") }),
            { code: "UND_ERR_SOCKET" },
          ),
      ],
      [
        "ERR_INVALID_URL",
        () => Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" }),
      ],
      [
        "ERR_INVALID_ARG_TYPE + ECONNRESET cause",
        () =>
          Object.assign(
            new TypeError("Invalid arg type", {
              cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
            }),
            { code: "ERR_INVALID_ARG_TYPE" },
          ),
      ],
      [
        "ERR_INVALID_ARG_VALUE",
        () =>
          Object.assign(new TypeError("Invalid arg value"), {
            code: "ERR_INVALID_ARG_VALUE",
          }),
      ],
    ];
    for (const [label, makeError] of cases) {
      const cacheDir = makeTempCache(t);
      let attempts = 0;
      const sleeps = [];
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: async () => {
              attempts += 1;
              throw makeError();
            },
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          }),
        /取得できませんでした/,
        label,
      );
      assert.equal(attempts, 1, `${label}: 1 回のみ`);
      assert.deepEqual(sleeps, [], `${label}: 待機なし`);
    }
  });

  it("response.body.cancel() が reject しても元の HTTP エラーが隠されない", async (t) => {
    for (const [status, expectedAttempts] of [
      [404, 1],
      [503, 6],
    ]) {
      const cacheDir = makeTempCache(t);
      let attempts = 0;
      let cancelCalls = 0;
      await assert.rejects(
        () =>
          fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
            fetchImpl: async () => {
              attempts += 1;
              return {
                status,
                body: {
                  cancel: async () => {
                    cancelCalls += 1;
                    throw new Error("cancel failed");
                  },
                },
              };
            },
            sleep: async () => {},
          }),
        new RegExp(`HTTP ${status}`),
        `status=${status}`,
      );
      assert.equal(attempts, expectedAttempts, `status=${status}`);
      assert.equal(cancelCalls, expectedAttempts, `status=${status}`);
    }
  });

  it("maxRetries が retryDelaysMs.length より大きいときは末尾遅延を再利用する", async (t) => {
    const cacheDir = makeTempCache(t);
    const sleeps = [];
    let attempts = 0;
    await assert.rejects(
      () =>
        fetchCanonicalFile(ref, fileName, expectedHash, cacheDir, 60_000, {
          fetchImpl: async () => {
            attempts += 1;
            return new Response("unavailable", { status: 503 });
          },
          retryDelaysMs: [100, 200],
          maxRetries: 4,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
      /HTTP 503/,
    );
    assert.equal(attempts, 5);
    assert.deepEqual(sleeps, [100, 200, 200, 200]);
  });

  it("bootstrap.mjs は 400 行以下であり、空の catch ブロックを含まない", () => {
    const source = readFileSync(path.join(here, "bootstrap.mjs"), "utf8");
    const lineCount = source.trimEnd().split("\n").length;
    assert.ok(
      lineCount <= 400,
      `aislop/bootstrap.mjs が 400 行を超えている（現在 ${lineCount} 行）`,
    );
    assert.doesNotMatch(
      source,
      /catch(?:\s*\([^)]*\))?\s*\{\s*\}/,
      "aislop/bootstrap.mjs に空の catch ブロックが残っている（eslint/no-empty 違反）",
    );
  });

  it("リトライ時に console.error へ 1 行ログを出し、console.error が例外を投げても続行する", async (t) => {
    const cacheDir = makeTempCache(t);
    const logs = [];
    const originalError = console.error;
    let attempts = 0;
    console.error = (...args) => {
      logs.push(args.join(" "));
      if (logs.length === 2) throw new Error("stderr broken");
    };
    t.after(() => {
      console.error = originalError;
    });
    const fetchImpl = async () => {
      attempts += 1;
      if (attempts <= 2) return new Response("unavailable", { status: 503 });
      return okResponse();
    };
    const cachePath = await fetchCanonicalFile(
      ref,
      fileName,
      expectedHash,
      cacheDir,
      60_000,
      {
        fetchImpl,
        sleep: async () => {},
      },
    );
    assert.equal(attempts, 3);
    assert.equal(logs.length, 2);
    assert.match(logs[0], /再試行 \(1\/5, 2000ms 後\): HTTP 503/);
    assert.match(logs[1], /再試行 \(2\/5, 4000ms 後\): HTTP 503/);
    assert.deepEqual(readFileSync(cachePath), bodyBytes);
  });
});
