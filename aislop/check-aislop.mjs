/**
 * aislop の scan が、呼び出し側リポジトリの受け入れ一覧（aislop-accepted.json）と
 * 食い違えば落ちる検査の正本。j5ik2o/ci の aislop/ に1つだけ置き、各リポジトリは
 * 版を固定して参照する（参照の仕組みは aislop/README.md）。
 *
 * 使い方:
 *   node check-aislop.mjs --root <リポジトリのルート> --accepted <受け入れ一覧のパス>
 *   --root を省略すると環境変数 AISLOP_CHECK_ROOT、無ければカレントディレクトリ。
 *   --accepted を省略すると <root>/scripts/aislop-accepted.json。
 *   aislop 本体は <root>/node_modules/aislop/dist/cli.js を使う（版は呼び出し側が
 *   devDependencies で固定する。この正本が相手にするのは aislop 0.20.1）。
 *
 * 落ちるのは次のとき。
 * - 一覧に無い warn 以上の指摘がある。一覧にある指摘が出なくなった。
 * - 空振りを防ぐ3つの確認のどれかに触れた（全プロジェクト共通の必須仕様、
 *   2026-11-14 に横断で決定）。
 *   1. スキャンの対象ファイルが 0件、または対象ファイル数を確認できない。
 *      何も見ていない scan を、一覧と一致したとは見なさない。
 *   2. エンジンが止まった（skipped）ときは、検査側が道具の未導入を自分で確かめ、
 *      欠けた道具がすべて「未導入を確認でき、かつ欠落が許可された道具」の場合だけ
 *      通す。それ以外は落ちる。aislop 0.20.1 はエンジンの故障を専用の記録で出さず
 *      skipped で表すため、道具の欠落による停止と故障による停止は、scan の結果
 *      だけでは区別できない。だから検査側の実地の確認が要る。
 *   3. 一覧の engines に挙げたエンジンの記録が、scan の結果に無い。
 * - 許可していない道具が欠けている。一覧にある、あるエンジンの指摘がすべて
 *   出なくなった（道具が動いていない疑いとして扱う。指摘を消してよいのは、
 *   そのエンジンが別の指摘を出せることを確かめてから）。
 *
 * 指摘がエンジン 1 つ分すべて出なくなったときの判定は指摘の数によるので、
 * 受け入れた指摘が 0 件の道具（format の biome、code-quality の knip）が止まっても
 * 分からない。そこで scan の前に、aislop の場所から oxlint・biome・knip を解決
 * できるかを見て、できなければ道具の名前を挙げて落ちる。oxlint が解決できない
 * とき、aislop は lint を skipped にも missingTools にもせず、指摘 0 件で返すため
 * である。biome は package.json を解決できても、プラットフォームごとの本体
 * （@biomejs/cli-<platform>、optional dependencies）が無いと動かないので、
 * `biome --version` も走らせる。解決でき、起動もできるのに道具が黙って止まる
 * 場合は塞げない。
 * TOOL_SPECIFIERS は aislop の dist が resolve に渡す指定子の写しで、テストが
 * 実際の dist と照らす。
 *
 * aislop 自身の baseline（`aislop baseline write`）は `.aislop/` に置く決まりで、
 * 項目ごとに理由も書けないので、一覧はリポジトリごとに自前で持つ。
 * 指摘はエンジン・規則・ファイル・文言で照合し、行番号は直接見ない（前後の行を
 * 足しても一覧を直さずに済むように）。さらに、各項目へ任意の `contextHash`
 * （指摘行と前後非空 1 行ずつを正規化した SHA-256 先頭 16 文字）を付けると、
 * 行番号シフトに耐えつつ同一ファイル内での同種指摘の差し替えを防げる（issue #53）。
 * 同じ条件の指摘が複数あるときは、一覧にも同じ数だけ並べる。
 *
 * aislop は既定で利用統計を外（eu.i.posthog.com）へ送り、設定の telemetry.enabled
 * が既定の true のままだと CI=true でも止まらない。外への送信は承認が要るので、
 * aislop を起動するときは AISLOP_ENV で止める。
 *
 * scan には内側の制限時間（既定600秒、AISLOP_CHECK_SCAN_TIMEOUT_MS で変更可）を
 * 設ける。呼び出し側の外側の期限（CI のステップや検証スクリプトのタイムアウト）
 * より先に内側が終わる形にし、外側が起動役ごと終了しても scan のプロセスが
 * 残り続けないようにするためである（issue #20）。起動役（bootstrap）側の
 * 子プロセスにも制限時間（既定660秒）があり、内側から順に 600秒・660秒・
 * 呼び出し側の期限、の順で発火する。
 * 制限時間の超過時は、直接の子だけでなくプロセスツリーごと終了する。scan は
 * 専用プロセスグループで起動し、超過時はグループ全体へ終了信号を送る
 * （猶予の後に強制終了）。強制終了の予約は、直接の子が先に終わっても解除
 * しない（issue #24）。この検査自身が SIGTERM や SIGINT を受けたときは、
 * 受けた信号をそのまま scan のグループへ転送し、scan の始末が済んでから
 * 同じ信号で死ぬ。SIGKILL は受け取れないため、検査自身が SIGKILL で死んだ
 * 場合は scan が残る余地がある（起動役側も同じ構造である）。
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const GATED_SEVERITIES = new Set(["error", "warning"]);
const SCHEMA_VERSION = "1";
/** aislop が自分の場所から解決する道具と、aislop 自身が resolve に渡す指定子。 */
export const TOOL_SPECIFIERS = {
  oxlint: "oxlint",
  "@biomejs/biome": "@biomejs/biome/package.json",
  knip: "knip",
};
/** Node の道具ではなく、実行ファイルの有無で未導入を確かめる道具。 */
export const EXTERNAL_TOOL_COMMANDS = {
  ruff: "ruff",
};

/** aislop の利用統計と更新の確認（npm registry への問い合わせ）を止める。 */
export const AISLOP_ENV = {
  AISLOP_NO_TELEMETRY: "1",
  AISLOP_NO_UPDATE_NOTIFIER: "1",
};

/**
 * scan の制限時間の既定（ミリ秒）。呼び出し側の外側の期限より先に内側が
 * 終わるように置く内側の期限で、起動役の子プロセスの制限時間（660秒）と
 * 呼び出し側の期限（例：690秒）の内側に収まる順序にする。
 */
export const SCAN_TIMEOUT_MS = 600_000;
/** 道具の版確認（biome --version、ruff --version）の制限時間（ミリ秒）。 */
const PROBE_TIMEOUT_MS = 30_000;
/**
 * プロセスツリーへ終了信号を送ってから、強制終了まで待つ猶予（ミリ秒）。
 * 起動役（bootstrap.mjs）の猶予は、この猶予より十分長く取る。起動役が
 * 先に検査を強制終了すると、scan のグループへの強制終了が発火する前に
 * 検査が死に、SIGTERM を無視する scan が残るためである。
 */
export const TREE_KILL_GRACE_MS = 3_000;
/** 終了信号を送ったプロセスグループが消えたかを確かめる間隔（ミリ秒）。 */
const GROUP_POLL_MS = 100;
const SCALA_RECEIPT_FD = 3;
const SCALA_RECEIPT_LIMIT = 4 * 1024 * 1024;
const SCALA_RECEIPT_VERSION = 1;
const SCALA_CLI_VERSION = "0.24.0";
const SCALA_CLI_SHA256 =
  "2f8a8128b5fcbcac3ef36036a2d65fc062a43e52134779ff901f92a9bf7bf240";

/** ミリ秒指定の環境変数を読む。正の整数でなければ既定を返す。 */
function timeoutFromEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 起動引数と環境変数から、ルートと受け入れ一覧と aislop 本体の場所を決める。
 * 既定: ルートは AISLOP_CHECK_ROOT、無ければカレントディレクトリ。
 * 受け入れ一覧は AISLOP_CHECK_ACCEPTED、無ければ <root>/scripts/aislop-accepted.json。
 * aislop 本体は AISLOP_CHECK_CLI、無ければ <root>/node_modules/aislop/dist/cli.js。
 */
export function resolveConfig(argv = [], env = {}, cwd = process.cwd()) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      args.set(argv[i], argv[i + 1]);
      i += 1;
    }
  }
  const root = path.resolve(
    args.get("--root") ?? env.AISLOP_CHECK_ROOT ?? cwd,
  );
  const acceptedPath = path.resolve(
    root,
    args.get("--accepted") ??
      env.AISLOP_CHECK_ACCEPTED ??
      path.join("scripts", "aislop-accepted.json"),
  );
  const aislopCli = path.resolve(
    root,
    args.get("--aislop-cli") ??
      env.AISLOP_CHECK_CLI ??
      path.join("node_modules", "aislop", "dist", "cli.js"),
  );
  const scanTimeoutMs = timeoutFromEnv(
    env.AISLOP_CHECK_SCAN_TIMEOUT_MS,
    SCAN_TIMEOUT_MS,
  );
  return { root, acceptedPath, aislopCli, scanTimeoutMs };
}

const keyOf = ({ engine, rule, file, message }) =>
  `${engine}\0${rule}\0${file}\0${message}`;

/** 受け入れ項目の `contextHash` の形式（SHA-256 先頭 16 文字の小文字 16 進文字列）。 */
export const CONTEXT_HASH_PATTERN = /^[0-9a-f]{16}$/;

function normalizeSourceLines(content) {
  return content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim().replace(/\s+/g, " "));
}

function computeContextHashFromLines(lines, line) {
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return null;
  const idx = line - 1;
  const target = lines[idx];
  let prev = "";
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (lines[i].length > 0) {
      prev = lines[i];
      break;
    }
  }
  let next = "";
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (lines[i].length > 0) {
      next = lines[i];
      break;
    }
  }
  return createHash("sha256")
    .update(`${prev}\n${target}\n${next}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * ソース本文と 1 始まりの行番号から、行シフト耐性のある位置アンカー（SHA-256 先頭 16 文字）を計算する。
 * 指摘行と前後の最も近い非空行（前後空白除去・連続空白圧縮）を連結してハッシュ化する。
 * 行番号が 1 以上の整数でない、またはファイル行数の範囲外なら null を返す。
 */
export function computeContextHash(content, line) {
  if (typeof content !== "string") return null;
  return computeContextHashFromLines(normalizeSourceLines(content), line);
}

function createFileLinesLoader({ root, readFile } = {}) {
  const cache = new Map();
  const resolvedRoot =
    typeof root === "string" && root.length > 0 ? path.resolve(root) : null;
  return (filePath) => {
    if (typeof filePath !== "string" || filePath.length === 0) return null;
    if (cache.has(filePath)) return cache.get(filePath);
    let lines = null;
    if (typeof readFile === "function") {
      try {
        const content = readFile(filePath);
        lines = typeof content === "string" ? normalizeSourceLines(content) : null;
      } catch {
        lines = null;
      }
    } else if (resolvedRoot !== null) {
      const targetPath = path.resolve(resolvedRoot, filePath);
      const rel = path.relative(resolvedRoot, targetPath);
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        try {
          lines = normalizeSourceLines(readFileSync(targetPath, "utf8"));
        } catch {
          lines = null;
        }
      }
    }
    cache.set(filePath, lines);
    return lines;
  };
}

/**
 * 受け入れ一覧 `accepted` の各項目（特に任意の `contextHash`）を検証し、不備の配列を返す（空なら妥当）。
 */
export function validateAcceptedFindings(accepted) {
  if (!Array.isArray(accepted)) {
    return ["accepted は配列で指定してください。"];
  }
  const errors = [];
  for (const [groupIndex, group] of accepted.entries()) {
    if (!isPlainObject(group) || !Array.isArray(group.findings)) {
      errors.push(
        `accepted[${groupIndex}] は findings 配列を持つオブジェクトで指定してください。`,
      );
      continue;
    }
    for (const [findingIndex, finding] of group.findings.entries()) {
      if (!isPlainObject(finding)) {
        errors.push(
          `accepted[${groupIndex}].findings[${findingIndex}] はオブジェクトで指定してください。`,
        );
        continue;
      }
      if (
        finding.contextHash !== undefined &&
        (typeof finding.contextHash !== "string" ||
          !CONTEXT_HASH_PATTERN.test(finding.contextHash))
      ) {
        errors.push(
          `accepted[${groupIndex}].findings[${findingIndex}].contextHash は 16 桁の小文字 16 進文字列（SHA-256 先頭 16 文字）で指定してください。`,
        );
      }
    }
  }
  return errors;
}

/**
 * 一覧（accepted の findings）と scan の diagnostics を突き合わせる。
 * unlisted は一覧に無い warn 以上の指摘、resolved は一覧にあるのに出なくなった指摘。
 * contextHash 付き項目を先に完全一致で消費し、残りを contextHash なしの旧形式項目へフォールバックする
 * 2 段階照合にすることで、diagnostics の並び順に依存しない多重集合照合を保つ。
 */
export function compareFindings(accepted, diagnostics, options = {}) {
  const anchoredRemaining = new Map();
  const legacyRemaining = new Map();
  for (const finding of accepted.flatMap((group) => group.findings)) {
    const baseKey = keyOf(finding);
    if (finding.contextHash !== undefined) {
      const anchoredKey = `${baseKey}\0${finding.contextHash}`;
      anchoredRemaining.set(anchoredKey, [
        ...(anchoredRemaining.get(anchoredKey) ?? []),
        finding,
      ]);
    } else {
      legacyRemaining.set(baseKey, [
        ...(legacyRemaining.get(baseKey) ?? []),
        finding,
      ]);
    }
  }
  const getLines = createFileLinesLoader(options);
  const pending = [];
  for (const diagnostic of diagnostics) {
    if (!GATED_SEVERITIES.has(diagnostic.severity)) continue;
    const finding = {
      engine: diagnostic.engine,
      rule: diagnostic.rule,
      file: diagnostic.filePath,
      message: diagnostic.message,
    };
    const lines = getLines(diagnostic.filePath);
    const contextHash =
      lines === null ? null : computeContextHashFromLines(lines, diagnostic.line);
    const baseKey = keyOf(finding);
    if (contextHash !== null) {
      const listed = anchoredRemaining.get(`${baseKey}\0${contextHash}`);
      if (listed?.length) {
        listed.pop();
        continue;
      }
    }
    pending.push({ finding, baseKey, line: diagnostic.line, contextHash });
  }
  const unlisted = [];
  for (const item of pending) {
    const listed = legacyRemaining.get(item.baseKey);
    if (listed?.length) {
      listed.pop();
    } else {
      unlisted.push({
        ...item.finding,
        line: item.line,
        ...(item.contextHash !== null ? { contextHash: item.contextHash } : {}),
      });
    }
  }
  const resolved = [
    ...anchoredRemaining.values(),
    ...legacyRemaining.values(),
  ].flat();
  return { unlisted, resolved };
}

/** resolve で解決できない道具の名前を返す。 */
export function findUnresolvableTools(resolve) {
  return Object.entries(TOOL_SPECIFIERS)
    .filter(([, specifier]) => {
      try {
        resolve(specifier);
        return false;
      } catch {
        return true;
      }
    })
    .map(([name]) => name);
}

/**
 * scan の結果から対象ファイル数を返す。coverage.supportedFiles を優先し、
 * 無ければ summary.files を使う。どちらも数で無ければ null（確認できない）。
 */
export function scanFileCount(report) {
  const fromCoverage = report?.coverage?.supportedFiles;
  if (typeof fromCoverage === "number" && Number.isFinite(fromCoverage)) {
    return fromCoverage;
  }
  const fromSummary = report?.summary?.files;
  if (typeof fromSummary === "number" && Number.isFinite(fromSummary)) {
    return fromSummary;
  }
  return null;
}

/**
 * aislop 0.22.2 の `EXCLUDED_SOURCE_DIRECTORIES`（dist/cli.js:7006-7064）全 57 項目の厳密な写し。
 * 明示の許可リストに関係なく、黙って除外されるディレクトリを検出する。
 */
export const EXCLUDED_SOURCE_DIRECTORIES = [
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
const EXCLUDED_SOURCE_DIRECTORY_SET = new Set(
  EXCLUDED_SOURCE_DIRECTORIES.map((dir) => dir.toLowerCase()),
);
// aislop 0.22.2 の NON_PRUNED_TEST_DIRECTORIES（src/utils/source-file-policy.ts）。
const NON_PRUNED_TEST_DIRECTORIES = new Set([
  "tests", "test", "__tests__", "__test__", "spec", "__mocks__", "test_data", "e2e",
]);
const TEST_EXCLUDED_DIRECTORY_SET = new Set(
  EXCLUDED_SOURCE_DIRECTORIES.filter((dir) => !NON_PRUNED_TEST_DIRECTORIES.has(dir)),
);
const JVM_SOURCE_ROOT_PATTERN = /(?:^|\/)src\/[^/]+\/(?:java|kotlin|scala)\//;

/** aislop 0.22.2 の `GENERATED_ARTIFACT_FILE_PATTERNS`（dist/cli.js:6785-6789）の写し。 */
export const GENERATED_ARTIFACT_FILE_PATTERNS = [
  /\.min\.(?:js|css|mjs|cjs)$/i,
  /\.bundle\.(?:js|css|mjs|cjs)$/i,
  /(?:^|\/)\.pnp(?:\.loader)?\.[mc]?js$/i,
];

/** aislop 0.22.2 の `isAutoGenerated` ディレクトリ経路判定（dist/cli.js:6793）の写し。 */
export const AUTO_GENERATED_DIR_PATTERN =
  /(?:^|\/)(?:generated|__generated__|auto-generated|metadata\/generated|client-sdk\/.*\/generated|src-tauri\/gen)\//i;

/** aislop 0.24.0 の `isAutoGenerated` 先頭ヘッダ判定（通常 512 バイト・.pb.go は 4096 バイト）の上位集合。 */
export const AUTO_GENERATED_HEADER_PATTERN =
  /auto-?generated|@generated|do not (?:edit|modify)|this file (?:is|was) (?:auto-?)?generated|automatically generated|generated by/i;

/** aislop 0.22.2 の `TEST_FILE_PATTERNS`（dist/cli.js:7091-7102）の写し。 */
export const TEST_FILE_PATTERNS = [
  /(?:^|\/).*\.test\.[^/]+$/i,
  /(?:^|\/).*\.spec\.[^/]+$/i,
  /(?:^|\/).*\.stor(?:y|ies)\.[^/]+$/i,
  /(?:^|\/)test_[^/]+\.(?:py|rb|php|js|jsx|d\.ts|ts|tsx|java)$/i,
  /(?:^|\/)[^/]+_test\.(?:py|go|rb|php|js|jsx|d\.ts|ts|tsx|java)$/i,
  /(?:^|\/)[^/]+Tests?\.cs$/i,
  /(?:^|\/)[^/]+\.Tests?\.cs$/i,
  /(?:^|\/)[^/]*Tests?\/.*\.cs$/i,
  /(?:^|\/)[^/]+_tests?\.(?:c|cc|cpp|cxx)$/i,
  /(?:^|\/)test_[^/]+\.(?:c|cc|cpp|cxx)$/i,
];

function classifyScopePath(relPath, parentDir) {
  const isTest = TEST_FILE_PATTERNS.some((pattern) => pattern.test(relPath));
  const excludedDirs = isTest ? TEST_EXCLUDED_DIRECTORY_SET : EXCLUDED_SOURCE_DIRECTORY_SET;
  const normalizedPath = relPath.toLowerCase();
  const jvmRoot = JVM_SOURCE_ROOT_PATTERN.exec(normalizedPath);
  const directoryPath = jvmRoot
    ? normalizedPath.slice(0, jvmRoot.index + jvmRoot[0].length)
    : parentDir.toLowerCase();
  const excludedDirectory = directoryPath.split("/").find((segment) => excludedDirs.has(segment));
  return { isTest, excludedDirectory };
}

/**
 * git の `core.quotepath=true` が実際に引用する文字（非 ASCII >= U+0080・`"`・`\`・制御文字）。
 * 空白や通常の ASCII 記号（`+`・`@`・`=` 等）は引用されないため対象外とする。
 */
export const UNSAFE_NAME_PATTERN = /[\x00-\x1f\x7f"\\]|[^\x00-\x7f]/;

/** `.aislopignore`（scope 宣言時は forbidSuppressingConfigs と独立して常時禁止）。 */
export const AISLOPIGNORE_PATTERN = /(?:^|\/)\.aislopignore$/i;

/**
 * リポジトリ全体の抑止設定ファイル（`forbidSuppressingConfigs: true` 指定時のみ検出）。
 * 既定は false（過検出を防ぐため明示 opt-in）。
 */
export const SUPPRESSING_CONFIG_PATTERNS = [
  /(?:^|\/)eslint\.config\.[cm]?[jt]s$/i,
  /(?:^|\/)\.eslintrc(?:\.json|\.[cm]?[jt]s)?$/i,
  /\.d\.ts$/i,
  /(?:^|\/)deno\.jsonc?$/i,
  /(?:^|\/)bunfig\.toml$/i,
  /(?:^|\/)bun\.lockb?$/i,
  /(?:^|\/)sst\.config\.ts$/i,
  /(?:^|\/)astro\.config\.[^/]+$/i,
];

const DISALLOWED_DEFAULT_EXTENSIONS = new Set(["", ".mts", ".cts"]);
const GENERATED_HEADER_BYTES = 512;
const PB_GO_GENERATED_HEADER_BYTES = 4096;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeRelPath(filePath) {
  return filePath
    .split(path.sep)
    .join("/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

/**
 * 受け入れ一覧の任意欄 `coverage` のスキーマを検証し、不備の配列を返す（空なら妥当）。
 */
export function validateCoverageConfig(coverageConfig) {
  if (coverageConfig === undefined) return [];
  if (!isPlainObject(coverageConfig)) {
    return ["coverage はオブジェクトで指定してください。"];
  }
  const errors = [];
  if (coverageConfig.requiredLanguages !== undefined) {
    if (
      !Array.isArray(coverageConfig.requiredLanguages) ||
      coverageConfig.requiredLanguages.length === 0 ||
      !coverageConfig.requiredLanguages.every(isNonEmptyString)
    ) {
      errors.push(
        "coverage.requiredLanguages は 1 件以上の非空文字列配列で指定してください。",
      );
    }
  }
  if (coverageConfig.maxUnsupportedRatio !== undefined) {
    const ratio = coverageConfig.maxUnsupportedRatio;
    if (
      typeof ratio !== "number" ||
      !Number.isFinite(ratio) ||
      ratio < 0 ||
      ratio > 1
    ) {
      errors.push(
        "coverage.maxUnsupportedRatio は 0 以上 1 以下の有限数で指定してください。",
      );
    }
  }
  if (coverageConfig.allowedDominantUnsupported !== undefined) {
    if (
      !Array.isArray(coverageConfig.allowedDominantUnsupported) ||
      !coverageConfig.allowedDominantUnsupported.every(isNonEmptyString)
    ) {
      errors.push(
        "coverage.allowedDominantUnsupported は非空文字列の配列で指定してください。",
      );
    }
  }
  return errors;
}

function normalizeRequiredLanguages(coverageConfig) {
  return new Map(
    (coverageConfig?.requiredLanguages ?? []).map((language) => {
      const lower = language.toLowerCase();
      return [lower.trim() === "scala" ? "scala" : lower, language];
    }),
  );
}

/**
 * 受け入れ一覧の任意欄 `scope` のスキーマを検証し、不備の配列を返す（空なら妥当）。
 */
export function validateScopeConfig(scopeConfig) {
  if (scopeConfig === undefined) return [];
  if (!isPlainObject(scopeConfig)) {
    return ["scope はオブジェクトで指定してください。"];
  }
  const errors = [];
  if (scopeConfig.paths !== undefined) {
    if (
      !Array.isArray(scopeConfig.paths) ||
      scopeConfig.paths.length === 0 ||
      !scopeConfig.paths.every(isNonEmptyString)
    ) {
      errors.push(
        "scope.paths は 1 件以上の非空文字列配列で指定してください。",
      );
    }
  }
  if (
    scopeConfig.aislopVersion !== undefined &&
    !isNonEmptyString(scopeConfig.aislopVersion)
  ) {
    errors.push("scope.aislopVersion は非空文字列で指定してください。");
  }
  if (scopeConfig.allowedDirs !== undefined) {
    if (
      !Array.isArray(scopeConfig.allowedDirs) ||
      !scopeConfig.allowedDirs.every((d) => typeof d === "string")
    ) {
      errors.push("scope.allowedDirs は文字列配列で指定してください。");
    }
  }
  if (scopeConfig.allowedExtensions !== undefined) {
    if (
      !Array.isArray(scopeConfig.allowedExtensions) ||
      scopeConfig.allowedExtensions.length === 0 ||
      !scopeConfig.allowedExtensions.every((e) => typeof e === "string")
    ) {
      errors.push(
        "scope.allowedExtensions は 1 件以上の文字列配列で指定してください。",
      );
    }
  }
  if (scopeConfig.allowedTestPatterns !== undefined) {
    if (
      !Array.isArray(scopeConfig.allowedTestPatterns) ||
      !scopeConfig.allowedTestPatterns.every(isNonEmptyString)
    ) {
      errors.push(
        "scope.allowedTestPatterns は非空文字列（正規表現）の配列で指定してください。",
      );
    } else {
      for (const pattern of scopeConfig.allowedTestPatterns) {
        try {
          new RegExp(pattern);
        } catch (error) {
          errors.push(
            `scope.allowedTestPatterns の正規表現が不正です (${pattern}): ${error.message}`,
          );
        }
      }
    }
  }
  if (
    scopeConfig.forbidSuppressingConfigs !== undefined &&
    typeof scopeConfig.forbidSuppressingConfigs !== "boolean"
  ) {
    errors.push("scope.forbidSuppressingConfigs は真偽値で指定してください。");
  }
  if (scopeConfig.allowSuppressingConfigs !== undefined) {
    if (
      !Array.isArray(scopeConfig.allowSuppressingConfigs) ||
      !scopeConfig.allowSuppressingConfigs.every(isNonEmptyString)
    ) {
      errors.push(
        "scope.allowSuppressingConfigs は非空文字列の配列で指定してください。",
      );
    }
  }
  if (scopeConfig.allowExcludedFiles !== undefined) {
    if (!Array.isArray(scopeConfig.allowExcludedFiles)) {
      errors.push("scope.allowExcludedFiles は配列で指定してください。");
    } else {
      for (const [index, entry] of scopeConfig.allowExcludedFiles.entries()) {
        if (
          !isPlainObject(entry) ||
          !isNonEmptyString(entry.path) ||
          !isNonEmptyString(entry.reason)
        ) {
          errors.push(
            `scope.allowExcludedFiles[${index}] は非空の path と reason を持つオブジェクトで指定してください。`,
          );
        }
      }
    }
  }
  return errors;
}

/**
 * scan 結果のカバレッジ概要を 1 行のログ文字列に整形する（宣言有無を問わず常時出力）。
 */
export function formatCoverageSummary(report) {
  const supported = scanFileCount(report);
  const rawUnsupported = report?.coverage?.unsupportedFiles;
  const unsupported =
    typeof rawUnsupported === "number" && Number.isFinite(rawUnsupported)
      ? rawUnsupported
      : null;
  const dominant = report?.coverage?.dominantUnsupported ?? null;
  const parts = [
    `supportedFiles=${supported ?? "unknown"}`,
    `unsupportedFiles=${unsupported ?? "unknown"}`,
    `dominantUnsupported=${dominant ?? "none"}`,
  ];
  if (isPlainObject(report?.coverage?.languages)) {
    const langParts = Object.entries(report.coverage.languages).map(
      ([lang, counts]) =>
        `${lang}(supported=${counts?.supported ?? "?"},unsupported=${counts?.unsupported ?? "?"})`,
    );
    if (langParts.length > 0) {
      parts.push(`languages=[${langParts.join(", ")}]`);
    }
  }
  return `coverage: ${parts.join(" ")}`;
}

/**
 * 空振りを防ぐ確認1: 対象ファイルが 0件、または確認できないなら、その文を返す。
 * `coverageConfig` が宣言されていれば、言語別カバレッジ・未解析比率・主未解析言語も
 * fail-closed で検証する。問題が無ければ null。
 */
export function checkCoverage(report, coverageConfig, requiredLanguages) {
  const count = scanFileCount(report);
  if (count === null) {
    return "スキャンの対象ファイル数を確認できません（coverage.supportedFiles も summary.files もありません）。何も見ていない scan を通さないため、aislop の出力の形が変わっていないか確かめてください";
  }
  if (count === 0) {
    return "スキャンの対象ファイルが 0 件です。何も見ていない scan を、一覧と一致したとは見なしません。aislop の設定と対象の指定を確かめてください";
  }
  if (coverageConfig === undefined) {
    return null;
  }
  if (requiredLanguages === undefined) {
    const schemaErrors = validateCoverageConfig(coverageConfig);
    if (schemaErrors.length > 0) {
      return `coverage 設定が不正です: ${schemaErrors.join(" ")}`;
    }
    requiredLanguages = normalizeRequiredLanguages(coverageConfig);
  }

  const rawUnsupported = report?.coverage?.unsupportedFiles;
  const hasValidUnsupported =
    typeof rawUnsupported === "number" &&
    Number.isFinite(rawUnsupported) &&
    rawUnsupported >= 0;
  const dominant =
    typeof report?.coverage?.dominantUnsupported === "string" &&
    report.coverage.dominantUnsupported.length > 0
      ? report.coverage.dominantUnsupported
      : null;

  const languages = report?.coverage?.languages;
  const hasLanguageBreakdown = isPlainObject(languages);
  if (coverageConfig.requiredLanguages !== undefined) {
    if (!hasValidUnsupported) {
      return `requiredLanguages (${coverageConfig.requiredLanguages.join(", ")}) が宣言されていますが、coverage.unsupportedFiles を確認できません（確認不能のため失敗にします）`;
    }
    if (dominant !== null && requiredLanguages.has(dominant.toLowerCase())) {
      return `要求言語 ${requiredLanguages.get(dominant.toLowerCase())} が未解析です（supportedFiles=${count}、unsupportedFiles=${rawUnsupported}、dominantUnsupported=${dominant}）`;
    }
    if (hasLanguageBreakdown) {
      const langEntries = new Map(
        Object.entries(languages).map(([k, v]) => [
          k.toLowerCase(),
          { name: k, counts: v },
        ]),
      );
      for (const [lower, original] of requiredLanguages) {
        const entry = langEntries.get(lower);
        const langSupported = entry?.counts?.supported;
        const langUnsupported = entry?.counts?.unsupported;
        if (
          !entry ||
          typeof langSupported !== "number" ||
          typeof langUnsupported !== "number" ||
          langSupported === 0 ||
          langUnsupported > 0
        ) {
          return `要求言語 ${original} の解析が不足しています（supported=${langSupported ?? "不明"}、unsupported=${langUnsupported ?? "不明"}）`;
        }
      }
    }
  }

  const ratioLimit =
    coverageConfig.maxUnsupportedRatio ??
    (coverageConfig.requiredLanguages !== undefined && !hasLanguageBreakdown ? 0 : undefined);
  if (ratioLimit !== undefined) {
    if (!hasValidUnsupported) {
      return "maxUnsupportedRatio が宣言されていますが、coverage.unsupportedFiles を確認できません（確認不能のため失敗にします）";
    }
    const total = count + rawUnsupported;
    const ratio = total > 0 ? rawUnsupported / total : 0;
    if (ratio > ratioLimit) {
      const requiredContext =
        coverageConfig.requiredLanguages !== undefined && !hasLanguageBreakdown
          ? `要求言語 (${coverageConfig.requiredLanguages.join(", ")}) 宣言下で`
          : "";
      return `${requiredContext}未解析ファイル比率が上限を超えています（supportedFiles=${count}、unsupportedFiles=${rawUnsupported}、ratio=${ratio.toFixed(4)} > maxUnsupportedRatio=${ratioLimit}）`;
    }
  }

  if (coverageConfig.allowedDominantUnsupported !== undefined && dominant !== null) {
    const allowedLower = new Set(
      coverageConfig.allowedDominantUnsupported.map((lang) => lang.toLowerCase()),
    );
    if (!allowedLower.has(dominant.toLowerCase())) {
      return `dominantUnsupported (${dominant}) は allowedDominantUnsupported (${coverageConfig.allowedDominantUnsupported.join(", ")}) で許可されていません（supportedFiles=${count}、unsupportedFiles=${hasValidUnsupported ? rawUnsupported : "unknown"}）`;
    }
  }

  return null;
}

function readHeaderUtf8(filePath) {
  const byteLimit = filePath.toLowerCase().endsWith(".pb.go")
    ? PB_GO_GENERATED_HEADER_BYTES
    : GENERATED_HEADER_BYTES;
  let fd;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(byteLimit);
    const bytesRead = readSync(fd, buffer, 0, byteLimit, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function matchesScopePaths(relPath, normalizedScopePaths) {
  if (normalizedScopePaths === null) return true;
  return normalizedScopePaths.some(
    (prefix) =>
      prefix === "" ||
      prefix === "." ||
      relPath === prefix ||
      relPath.startsWith(`${prefix}/`),
  );
}

/**
 * `scope` が宣言されたとき、aislop が黙って除外するファイル・設定を全件検査する（issue #54）。
 * 違反があれば理由文字列の配列を返し、問題が無ければ空配列を返す。
 */
export function checkScopeIntegrity(root, scopeConfig, report, deps = {}) {
  if (scopeConfig === undefined) return [];
  const schemaErrors = validateScopeConfig(scopeConfig);
  if (schemaErrors.length > 0) {
    return [`scope 設定が不正です: ${schemaErrors.join(" ")}`];
  }

  const failures = [];
  if (
    scopeConfig.aislopVersion !== undefined &&
    report?.cliVersion !== scopeConfig.aislopVersion
  ) {
    failures.push(
      `aislopVersionMismatch: report.cliVersion (${report?.cliVersion ?? "不明"}) が scope.aislopVersion (${scopeConfig.aislopVersion}) と一致しません。`,
    );
  }

  const runGit =
    deps.runGit ??
    ((args) =>
      spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }));
  const lstat = deps.lstat ?? lstatSync;
  const readHeader = deps.readHeader ?? readHeaderUtf8;

  const listResult = runGit([
    "-c",
    "core.quotepath=false",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  if (listResult.error || listResult.status !== 0) {
    const detail = listResult.error
      ? listResult.error.message
      : `終了コード ${listResult.status}: ${(listResult.stderr ?? "").trim()}`;
    failures.push(
      `scope 検査のファイル列挙（git ls-files）に失敗しました（確認不能のため失敗にします）: ${detail}`,
    );
    return failures;
  }

  const allFiles = (listResult.stdout ?? "")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(normalizeRelPath);

  const allowExcludedMap = new Map(
    (scopeConfig.allowExcludedFiles ?? []).map((entry) => [
      normalizeRelPath(entry.path),
      entry.reason,
    ]),
  );
  const flagAislopIgnore = (relPath) => {
    failures.push(
      `aislopignore: ${relPath}（.aislopignore による除外は scope 宣言時は既定禁止です。理由付きで allowExcludedFiles に登録しない限り通しません）`,
    );
  };
  const rootIgnore = ".aislopignore";
  if (!allFiles.includes(rootIgnore) && !allowExcludedMap.has(rootIgnore)) {
    try {
      lstat(path.join(root, rootIgnore));
      flagAislopIgnore(rootIgnore);
    } catch (error) {
      if (error.code !== "ENOENT") {
        failures.push(
          `lstatFailed: ${rootIgnore}（ファイル情報を取得できません: ${error.message}）`,
        );
      }
    }
  }
  const allowSuppressingSet = new Set(
    (scopeConfig.allowSuppressingConfigs ?? []).map(normalizeRelPath),
  );
  const normalizedScopePaths =
    scopeConfig.paths !== undefined
      ? scopeConfig.paths.map((prefix) =>
          normalizeRelPath(prefix.replace(/\/{2,}/g, "/")),
        )
      : null;
  const allowedDirsSet =
    scopeConfig.allowedDirs !== undefined
      ? new Set(
          scopeConfig.allowedDirs.map((dir) => {
            const normalized = normalizeRelPath(dir);
            return normalized === "." ? "" : normalized;
          }),
        )
      : null;
  const allowedExtensionsSet =
    scopeConfig.allowedExtensions !== undefined
      ? new Set(scopeConfig.allowedExtensions.map((ext) => ext.toLowerCase()))
      : null;
  const allowedTestRegexes = (scopeConfig.allowedTestPatterns ?? []).map(
    (pattern) => new RegExp(pattern),
  );
  const forbidSuppressingConfigs =
    scopeConfig.forbidSuppressingConfigs === true;

  let deletedSet = null;
  const loadDeletedSet = () => {
    if (deletedSet !== null) return deletedSet;
    const delResult = runGit([
      "-c",
      "core.quotepath=false",
      "ls-files",
      "-z",
      "--deleted",
    ]);
    if (delResult.error || delResult.status !== 0) {
      deletedSet = new Set();
      return deletedSet;
    }
    deletedSet = new Set(
      (delResult.stdout ?? "")
        .split("\0")
        .filter((entry) => entry.length > 0)
        .map(normalizeRelPath),
    );
    return deletedSet;
  };

  for (const relPath of allFiles) {
    // H2: .aislopignore は forbidSuppressingConfigs から独立し、scope 宣言時は常時検出
    const isAislopIgnore =
      AISLOPIGNORE_PATTERN.test(relPath) && !allowExcludedMap.has(relPath);
    // M5: その他の抑止設定ファイルは forbidSuppressingConfigs: true 時のみ検出
    const isSuppressingConfig =
      forbidSuppressingConfigs &&
      SUPPRESSING_CONFIG_PATTERNS.some((re) => re.test(relPath)) &&
      !allowSuppressingSet.has(relPath) &&
      !allowExcludedMap.has(relPath);
    if (isAislopIgnore || isSuppressingConfig) {
      try {
        lstat(path.join(root, relPath));
      } catch (error) {
        if (error.code === "ENOENT" && loadDeletedSet().has(relPath)) continue;
      }
    }
    if (isAislopIgnore) {
      flagAislopIgnore(relPath);
    }
    if (isSuppressingConfig) {
      failures.push(
        `suppressingConfig: ${relPath}（リポジトリ全体の抑止設定ファイルが検出されました）`,
      );
    }

    if (!matchesScopePaths(relPath, normalizedScopePaths)) continue;
    if (allowExcludedMap.has(relPath)) continue;

    // M3: git core.quotepath が引用する文字のみ不安全名として検出
    if (UNSAFE_NAME_PATTERN.test(relPath)) {
      failures.push(
        `unsafeName: ${relPath}（git core.quotepath により引用され aislop が取りこぼす文字を含みます）`,
      );
    }

    const absPath = path.join(root, relPath);
    let stats;
    try {
      stats = lstat(absPath);
    } catch (error) {
      if (loadDeletedSet().has(relPath)) {
        continue;
      }
      failures.push(
        `lstatFailed: ${relPath}（ファイル情報を取得できません: ${error.message}）`,
      );
      continue;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      failures.push(
        `symlink: ${relPath}（シンボリックリンクまたは通常ファイル以外のため aislop に除外されます）`,
      );
      continue;
    }

    const rawDir = path.posix.dirname(relPath);
    const dir = rawDir === "." ? "" : rawDir;
    if (allowedDirsSet !== null && !allowedDirsSet.has(dir)) {
      failures.push(
        `excludedDirectory: ${relPath}（親ディレクトリ "${dir || "."}" は allowedDirs に含まれません）`,
      );
    }
    const { isTest, excludedDirectory } = classifyScopePath(relPath, dir);
    if (excludedDirectory !== undefined) {
      failures.push(
        `excludedDirectory: ${relPath}（aislop の組込み除外ディレクトリ "${excludedDirectory}" を含みます）`,
      );
    }

    // M2: generatedArtifactName（.min.* / .bundle.* / .pnp(.loader).[mc]?js）
    if (GENERATED_ARTIFACT_FILE_PATTERNS.some((re) => re.test(relPath))) {
      failures.push(
        `generatedArtifactName: ${relPath}（aislop が生成物とみなして除外するファイル名です）`,
      );
    }

    // disallowedExtension
    const ext = path.posix.extname(relPath).toLowerCase();
    if (allowedExtensionsSet !== null && !allowedExtensionsSet.has(ext)) {
      failures.push(
        `disallowedExtension: ${relPath}（拡張子 "${ext}" は allowedExtensions に含まれません）`,
      );
    }
    if (DISALLOWED_DEFAULT_EXTENSIONS.has(ext)) {
      failures.push(
        `disallowedExtension: ${relPath}（拡張子 "${ext || "(なし)"}" は aislop の対象外トラップです）`,
      );
    }

    // M2: otherTestName（C#/C/C++ 含む TEST_FILE_PATTERNS）
    if (
      isTest &&
      !allowedTestRegexes.some((re) => re.test(relPath))
    ) {
      failures.push(
        `otherTestName: ${relPath}（aislop のテストファイル規則に一致し allowedTestPatterns 外です）`,
      );
    }

    // M2: generatedMarker（ディレクトリ経路判定 + 先頭 512 バイト判定）
    let isGenerated = AUTO_GENERATED_DIR_PATTERN.test(relPath);
    if (!isGenerated) {
      try {
        const header = readHeader(absPath);
        isGenerated = AUTO_GENERATED_HEADER_PATTERN.test(header);
      } catch (error) {
        failures.push(
          `generatedMarker: ${relPath}（先頭 512 バイトを読み取れません: ${error.message}）`,
        );
        continue;
      }
    }
    if (isGenerated) {
      failures.push(
        `generatedMarker: ${relPath}（aislop の isAutoGenerated に一致し解析から除外されます）`,
      );
    }
  }

  return failures;
}

/**
 * 一覧の engines ごとに、動いていない疑いを調べる。問題ごとに { engine, reason } を返す。
 * probeTool は、道具の名前を受け取り、その道具が未導入であることを検査側が
 * 自分で確かめられた場合にだけ true を返す（空振りを防ぐ確認2の実地の確認）。
 * - エンジンの記録が結果に無い（確認3）。
 * - エンジンが skipped のときは、欠けた道具がすべて「未導入を確認でき、かつ
 *   欠落が許可された道具」であれば通し、それ以外は問題にする（確認2）。
 *   欠けた道具の記録が無い skipped は、未導入による停止か確かめられないので問題にする。
 * - 止まっていないエンジンでも、許可していない道具が欠けていれば問題にする。
 * - 一覧にあるそのエンジンの指摘がすべて resolved に入ったら、道具停止の疑いにする。
 */
export function checkEngines(list, reportEngines, resolved, probeTool) {
  const count = (findings, name) =>
    findings.filter((f) => f.engine === name).length;
  const acceptedFindings = list.accepted.flatMap((group) => group.findings);
  const problems = [];
  for (const name of list.engines) {
    const engine = reportEngines[name];
    const listed = count(acceptedFindings, name);
    if (!engine) {
      problems.push({
        engine: name,
        reason:
          "動いていません（.aislop/config.yml などで外されていないか確かめてください）",
      });
    } else if (engine.failed) {
      problems.push({
        engine: name,
        reason: engine.skipReason
          ? `failed になりました。${engine.skipReason}`
          : "failed になりました",
      });
    } else if (engine.skipped) {
      const missing = engine.missingTools ?? [];
      if (missing.length === 0) {
        problems.push({
          engine: name,
          reason:
            "skipped になりました。欠けた道具の記録が無いため、道具の未導入による停止かどうかを確かめられません",
        });
      } else {
        for (const tool of missing) {
          if (!Object.hasOwn(list.missingToolsAllowed, tool)) {
            problems.push({
              engine: name,
              reason: `skipped になりました。欠けた道具 ${tool} は、欠落が許可されていません`,
            });
          } else if (!probeTool(tool)) {
            problems.push({
              engine: name,
              reason: `skipped になりました。欠けた道具 ${tool} の未導入を、検査側で確かめられませんでした（実際には導入されているか、確かめる方法が無い道具です）`,
            });
          }
        }
      }
    } else {
      for (const tool of engine.missingTools ?? []) {
        if (!Object.hasOwn(list.missingToolsAllowed, tool)) {
          problems.push({
            engine: name,
            reason: `道具 ${tool} が見つかりません（npm ci をやり直してください）`,
          });
        }
      }
    }
    if (listed > 0 && count(resolved, name) === listed) {
      problems.push({
        engine: name,
        reason: `一覧にある指摘 ${listed} 件がすべて出なくなりました。道具が動いていない疑いがあります（npm ci をやり直してください。やり直しても同じなら、本当に直ったのかもしれません。そのエンジンが別の指摘を出せることを確かめてから、一覧から消してください）`,
      });
    }
  }
  return problems;
}

/** scan の JSON が、このスクリプトの読める形かを見る。読めなければ理由を投げる。 */
export function assertReportShape(report) {
  const problems = [];
  if (report?.schemaVersion !== SCHEMA_VERSION) {
    problems.push(
      `schemaVersion が ${JSON.stringify(report?.schemaVersion)} です（このスクリプトが読めるのは ${SCHEMA_VERSION}）`,
    );
  }
  if (typeof report?.engines !== "object" || report.engines === null) {
    problems.push("engines がありません");
  }
  if (!Array.isArray(report?.diagnostics)) {
    problems.push("diagnostics が配列ではありません");
  }
  if (problems.length > 0) {
    throw new Error(
      [
        `aislop scan --json の形が、このスクリプトの想定と違います（aislop@${report?.cliVersion}）。aislop の版を上げたなら、正本（j5ik2o/ci の aislop/check-aislop.mjs）を新しい形に合わせてください。`,
        ...problems.map((line) => `  ${line}`),
      ].join("\n"),
    );
  }
}

/** 一覧と scan の JSON から、落ちる理由を文の配列で返す。空なら通る。 */
export function checkReport(
  list,
  report,
  probeTool,
  requiredLanguages,
  options = {},
) {
  const acceptedErrors = validateAcceptedFindings(list.accepted);
  if (acceptedErrors.length > 0) {
    return [`accepted 設定が不正です: ${acceptedErrors.join(" ")}`];
  }
  const { unlisted, resolved } = compareFindings(
    list.accepted,
    report.diagnostics,
    options,
  );
  const failures = [];
  const coverageProblem = checkCoverage(report, list.coverage, requiredLanguages);
  if (coverageProblem !== null) {
    failures.push(
      `aislop のスキャンが対象を見ていない疑いがあります。${coverageProblem}。`,
    );
  }
  if (report.score === null || report.scoreable === false) {
    const failedEngines = report.coverage?.failedEngines;
    const coverageFailed = Array.isArray(failedEngines) ? failedEngines : [];
    const engineFailed = report.engines
      ? Object.entries(report.engines)
          .filter(([, engine]) => engine && engine.failed === true)
          .map(([name]) => name)
      : [];
    const hasEngineFailure = coverageFailed.length > 0 || engineFailed.length > 0;
    const isUnscoredAllowed =
      report.score === null && report.scoreable === false && !hasEngineFailure;
    if (!isUnscoredAllowed) {
      const failedNames = [...new Set([...coverageFailed, ...engineFailed])];
      const names = failedNames.length > 0 ? `失敗したエンジン（coverage.failedEngines）: ${failedNames.join("、")}。` : "";
      failures.push(
        `aislop の結果に点が付いていません（score: ${JSON.stringify(report.score ?? null)}、scoreable: ${JSON.stringify(report.scoreable ?? null)}）。${names}点が付いていない結果は、指摘が一覧と一致しても通しません。エンジンが失敗していないか確かめてください。`,
      );
    }
  }
  const engineProblems = checkEngines(list, report.engines, resolved, probeTool);
  const suspectEngines = new Set(engineProblems.map((p) => p.engine));
  if (engineProblems.length > 0) {
    failures.push(
      [
        `aislop のエンジンが動いていない疑いがあります（${engineProblems.length} 件）。動かないエンジンの指摘は出ないので、そのエンジンの分は一覧と照らせません。一覧から指摘を消さずに、エンジンが動くようにしてから実行し直してください。`,
        ...engineProblems.map((p) => `  ${p.engine}: ${p.reason}`),
      ].join("\n"),
    );
  }
  if (unlisted.length > 0) {
    failures.push(
      [
        `受け入れ一覧に無い warn 以上の指摘が ${unlisted.length} 件あります。`,
        ...unlisted.map(
          (f) =>
            `  ${f.file}:${f.line}  ${f.engine}  ${f.rule}  ${f.message}${f.contextHash ? `  (contextHash: ${f.contextHash})` : ""}`,
        ),
        "直すか、残す理由があるなら一覧の理由が合う群（無ければ新しい群）に engine・rule・file・message（行番号がある指摘は contextHash も）を足してください。",
        "aislop は作業ツリーをそのまま読むので、追跡していない手元のファイルの指摘も出ます。",
      ].join("\n"),
    );
  }
  const fixed = resolved.filter((f) => !suspectEngines.has(f.engine));
  if (fixed.length > 0) {
    failures.push(
      [
        `一覧にあるが出なくなった指摘が ${fixed.length} 件あります。直したのなら受け入れ一覧から消してください（群が空になったら群ごと消す）。`,
        ...fixed.map(
          (f) =>
            `  ${f.file}  ${f.engine}  ${f.rule}  ${f.message}${f.contextHash ? `  (contextHash: ${f.contextHash})` : ""}`,
        ),
      ].join("\n"),
    );
  }
  return failures;
}

/**
 * 子プロセスを専用プロセスグループで起動し、結果を spawnSync の結果と
 * 同じ形（error / stdout / stderr / status）で返す。制限時間を超えたら、
 * 直接の子だけでなくグループ全体へ終了信号を送り、猶予の後に強制終了
 * する（scan が起動した道具も同じグループにいる）。強制終了の予約は、
 * 直接の子が先に終わっても解除しない。SIGTERM を無視する子孫がグループ
 * に残るためである（issue #24）。この検査自身が SIGTERM や SIGINT を
 * 受けたときは、受けた信号をそのままグループへ転送し、scan 側の後始末
 * が済んでから同じ信号で死ぬ。Windows ではプロセスグループが無いため、
 * 直接の子だけを終了する。
 */
export function spawnScan(command, args, { cwd, env, timeoutMs, maxBuffer, observeScala = false }) {
  return new Promise((resolvePromise) => {
    const useGroup = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      env,
      detached: useGroup,
      stdio: observeScala ? ["pipe", "pipe", "pipe", "pipe"] : "pipe",
    });
    const receiptPipe = child.stdio[SCALA_RECEIPT_FD];
    const receiptChunks = [];
    let receiptBytes = 0;
    let receiptEnded = false;
    let stdout = "";
    let stderr = "";
    let failure = null;
    let settled = false;
    let closed = false;
    let closeStatus = null;
    let closeError = null;
    let receivedSignal = null;
    const escalation = createGroupEscalation(child, useGroup, () =>
      maybeFinish(),
    );
    const cleanup = () => {
      clearTimeout(timer);
      escalation.stopWatch();
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
    };
    const maybeFinish = () => {
      if (settled || !closed) return;
      if (escalation.pending()) return;
      settled = true;
      cleanup();
      if (receivedSignal !== null) {
        // scan の始末が済んだので、自分も受けた信号で死ぬ。
        process.kill(process.pid, receivedSignal);
        return;
      }
      if (closeError) {
        resolvePromise({
          error: failure ?? closeError,
          stdout,
          stderr,
          status: null,
        });
      } else if (failure) {
        resolvePromise({ error: failure, stdout, stderr, status: null });
      } else {
        resolvePromise({
          stdout,
          stderr,
          status: closeStatus,
          ...(observeScala && {
            scalaReceipt: receiptEnded ? Buffer.concat(receiptChunks, receiptBytes) : undefined,
          }),
        });
      }
    };
    const onSigterm = () => forward("SIGTERM");
    const onSigint = () => forward("SIGINT");
    const forward = (signal) => {
      if (receivedSignal !== null) return;
      receivedSignal = signal;
      // 2回目の信号は既定の動作で死ねるよう、受け手を外してから転送する。
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      escalation.signalGroup(signal);
      escalation.schedule();
      maybeFinish();
    };
    const timer = setTimeout(() => {
      failure = Object.assign(new Error(`spawn ${command} ETIMEDOUT`), {
        code: "ETIMEDOUT",
      });
      escalation.signalGroup("SIGTERM");
      escalation.schedule();
    }, timeoutMs);
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!failure && stdout.length + stderr.length > maxBuffer) {
        failure = Object.assign(new Error("spawn output exceeded maxBuffer"), {
          code: "ENOBUFS",
        });
        escalation.signalGroup("SIGKILL");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    if (receiptPipe) {
      const abortReceipt = (message) => {
        if (failure) return;
        failure = Object.assign(new Error(message), { code: "SCALA_RECEIPT" });
        escalation.signalGroup("SIGKILL");
      };
      receiptPipe.on("data", (chunk) => {
        if (failure) return;
        receiptBytes += chunk.length;
        if (receiptBytes > SCALA_RECEIPT_LIMIT) {
          abortReceipt("Scala 解析の証跡がサイズ上限を超えました。");
          return;
        }
        receiptChunks.push(chunk);
      });
      receiptPipe.on("end", () => {
        receiptEnded = true;
      });
      receiptPipe.on("error", () => {
        abortReceipt("Scala 解析の証跡の受信に失敗しました。");
      });
    }
    child.on("error", (error) => {
      if (closed) return;
      closed = true;
      closeError = error;
      maybeFinish();
    });
    child.on("close", (status) => {
      if (closed) return;
      closed = true;
      closeStatus = status;
      maybeFinish();
    });
  });
}

/**
 * 子のプロセスグループの始末を担う。グループへ信号を送る関数と、終了信号
 * の後に強制終了を予約する関数と、予約が残っているかの確認を返す。
 * 強制終了の予約は、直接の子が先に終わっても解除しない（issue #24）。
 * グループが先に消えたら、ポーリングで気づいて予約を取り消し、onSettled
 * を呼ぶ。Windows ではプロセスグループが無いため、直接の子だけを扱う。
 */
function createGroupEscalation(child, useGroup, onSettled) {
  let escalationTimer = null;
  let groupPoll = null;
  const signalGroup = (signal) => {
    if (useGroup && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // グループへ送れなければ、直接の子だけでも終了する。
      }
    }
    try {
      child.kill(signal);
    } catch {
      // 終了済みなら何もしない。
    }
  };
  const groupAlive = () => {
    if (!useGroup || !child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const stopWatch = () => {
    if (groupPoll) {
      clearInterval(groupPoll);
      groupPoll = null;
    }
  };
  const schedule = () => {
    if (escalationTimer !== null) return;
    escalationTimer = setTimeout(() => {
      escalationTimer = null;
      stopWatch();
      signalGroup("SIGKILL");
      onSettled();
    }, TREE_KILL_GRACE_MS);
    if (useGroup) {
      groupPoll = setInterval(() => {
        if (groupAlive()) return;
        clearTimeout(escalationTimer);
        escalationTimer = null;
        stopWatch();
        onSettled();
      }, GROUP_POLL_MS);
    }
  };
  return {
    signalGroup,
    schedule,
    stopWatch,
    pending: () => escalationTimer !== null,
  };
}

/**
 * 起動の結果を受け取り、report を返すか理由付きで投げる。
 * 起動をここで行わないのは、起動結果を差し替えて失敗の終端をテストできるようにするため。
 */
export function scan(result) {
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(
        "aislop の scan が制限時間を超えたため、失敗にします。scan が止まっている可能性があります。制限時間は AISLOP_CHECK_SCAN_TIMEOUT_MS で変更できます（既定は600秒です）。",
      );
    }
    if (result.error.code === "SCALA_RECEIPT") throw result.error;
    throw new Error(`aislop を起動できませんでした: ${result.error.message}`);
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `aislop scan --json の出力を読めませんでした（終了コード ${result.status}）。npm ci が済んでいるか確かめてください。\n${result.stderr}`,
    );
  }
  assertReportShape(report);
  return report;
}

/**
 * `spawnSync` の結果を受け取り、biome の起動が失敗していれば理由付きで投げる。
 * 起動をここで行わないのは、起動結果を差し替えて失敗の終端をテストできるようにするため。
 */
export function assertBiomeRuns(result) {
  if (result.error) {
    throw new Error(
      `biome を起動できません: ${result.error.message}。プラットフォームの本体（@biomejs/cli-${process.platform}-${process.arch} など）が入っていないかもしれません。動かない biome は指摘 0 件で返るので、scan の前に落とします。npm ci をやり直してください。`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `biome を起動できません（終了コード ${result.status}）。プラットフォームの本体（@biomejs/cli-${process.platform}-${process.arch} など）が入っていないかもしれません。動かない biome は指摘 0 件で返るので、scan の前に落とします。npm ci をやり直してください。\n${result.stderr}`,
    );
  }
}

function isExecutableFile(candidate) {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * aislop パッケージに同梱されたツール（0.24.0 の tools/python/<platform>-<arch>/aislop-python）が
 * 実行可能かを調べる関数を返す。
 */
export function createBundledToolChecker(cliPath) {
  const packageRoot = path.resolve(path.dirname(realPath(cliPath)), "..");
  const pythonExe =
    process.platform === "win32" ? "aislop-python.exe" : "aislop-python";
  const pythonEnginePath = path.join(
    packageRoot,
    "tools",
    "python",
    `${process.platform}-${process.arch}`,
    pythonExe,
  );
  return (tool) => tool === "ruff" && isExecutableFile(pythonEnginePath);
}

/**
 * 道具の未導入を、検査側が自分で確かめるための probe を作る。
 * Node の道具（TOOL_SPECIFIERS）は aislop の場所からの resolve の成否で見る。
 * 実行ファイルの道具（EXTERNAL_TOOL_COMMANDS）は、同梱ツールが実行可能なら
 * 未導入とは見なさず false を返す。そうでなければ `--version` の起動を試し、
 * ファイルが無い（ENOENT）ときだけ未導入と見なす。実行権限の不足（EACCES）
 * や、起動できたのに失敗する場合は、その道具が存在しないことの証明には
 * ならないので、未導入とは見なさない。
 * どちらの方法も無い道具は、未導入を確かめられないものとして false を返す。
 * 戻り値は「未導入を確認できた」ときだけ true。
 */
export function createProbeTool({
  resolve,
  runVersion,
  hasBundledTool = () => false,
}) {
  return (tool) => {
    if (Object.hasOwn(TOOL_SPECIFIERS, tool)) {
      try {
        resolve(TOOL_SPECIFIERS[tool]);
        return false;
      } catch {
        return true;
      }
    }
    if (Object.hasOwn(EXTERNAL_TOOL_COMMANDS, tool)) {
      if (hasBundledTool(tool)) return false;
      const result = runVersion(EXTERNAL_TOOL_COMMANDS[tool]);
      return result.error?.code === "ENOENT";
    }
    return false;
  };
}

/**
 * aislop 本体を起点にする require を作る。pnpm のように node_modules/aislop が
 * シンボリックリンクの構成では、リンクの場所を起点にすると aislop の依存先
 * （oxlint など、実体の隣に置かれる）へ届かないため、実パスへ直してから作る。
 */
export function createAislopRequire(cliPath) {
  return nodeModule.createRequire(realPath(cliPath));
}

function scalaScanArgs(cliPath) {
  if (typeof nodeModule.registerHooks !== "function") {
    throw new Error(`Scala 解析の観測に対応していない Node.js です（${process.version}）。module.registerHooks を備えた Node.js を使用してください。`);
  }
  const preload = `import { registerScalaObserver } from ${JSON.stringify(import.meta.url)}; registerScalaObserver();`;
  return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cliPath, "scan", "--json"];
}

export function registerScalaObserver() {
  const entry = pathToFileURL(realpathSync(process.argv[1])).href;
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== entry) return loaded;
      const source = Buffer.from(loaded.source ?? "");
      const sha256 = createHash("sha256").update(source).digest("hex");
      if (sha256 !== SCALA_CLI_SHA256) {
        throw new Error(`Scala 解析の観測に対応していない aislop CLI ハッシュです（対応: ${SCALA_CLI_VERSION} の固定配布物）。`);
      }
      return { ...loaded, source: instrumentScalaScan(source.toString("utf8")) };
    },
  });
}

function instrumentScalaScan(source) {
  function replaceOnce(before, after) {
    const start = source.indexOf(before);
    if (start === -1 || source.indexOf(before, start + before.length) !== -1) {
      throw new Error("固定 aislop CLI の Scala 観測点を特定できません。");
    }
    source = source.slice(0, start) + after + source.slice(start + before.length);
  }
  const start = "const detectScalaPatterns = async (context) => {";
  replaceOnce(start, [
    `import { writeScalaReceipt as __writeScalaReceipt } from ${JSON.stringify(import.meta.url)};`,
    "const __scalaReceipt = { completed: [], unreadable: [] };",
    start,
  ].join("\n"));
  const read = "continue;\n\t\t}\n\t\tconst relPath = relativePosix(context.rootDirectory, filePath);\n\t\tconst masked = maskStringsAndComments$1(raw, path.extname(filePath));";
  replaceOnce(read, "__scalaReceipt.unreadable.push(relativePosix(context.rootDirectory, filePath)); " + read);
  const nonProduction = "if (isNonProductionPath(relPath) || SCALA_TEST_PATH_RE.test(relPath)) continue;";
  replaceOnce(nonProduction, nonProduction.replace("continue;", "{ __scalaReceipt.completed.push(relPath); continue; }"));
  const last = "diagnostics.push(...detectBroadCatches(masked, relPath, catches));";
  replaceOnce(last, last + "\n\t\t__scalaReceipt.completed.push(relPath);");
  const join = "detectUnknownDirectives(context)\n\t\t]);";
  replaceOnce(join, join + '\n\t\t__writeScalaReceipt(__scalaReceipt, results.filter(result => result.status === "rejected").length);');
  return source;
}

export function writeScalaReceipt({ completed, unreadable }, rejectedTasks) {
  const record = { version: SCALA_RECEIPT_VERSION, completed, unreadable, rejectedTasks };
  const data = Buffer.from(JSON.stringify(record) + "\n");
  if (data.length > SCALA_RECEIPT_LIMIT) {
    throw new Error("Scala 解析の証跡がサイズ上限を超えました。");
  }
  let offset = 0;
  while (offset < data.length) {
    let written;
    try {
      written = writeSync(SCALA_RECEIPT_FD, data, offset, data.length - offset);
    } catch (error) {
      if (error.code === "EINTR") continue;
      throw error;
    }
    if (written <= 0) throw new Error("Scala 解析の証跡を書き込めませんでした。");
    offset += written;
  }
}

function checkScalaAnalysis(receipt, report) {
  if (!receipt?.length) return "Scala 解析の完了証跡がありません。";
  let record;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(receipt);
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) {
      return "Scala 解析の完了証跡の終端が不正です。";
    }
    const body = text.slice(0, -1);
    record = JSON.parse(body);
    if (JSON.stringify(record) !== body) return "Scala 解析の完了証跡の形式が不正です。";
  } catch {
    return "Scala 解析の完了証跡を読み取れません。";
  }
  if (!isPlainObject(record) || Object.keys(record).length !== 4 ||
      record.version !== SCALA_RECEIPT_VERSION ||
      !Array.isArray(record.completed) || !Array.isArray(record.unreadable) ||
      !Number.isSafeInteger(record.rejectedTasks) || record.rejectedTasks < 0) {
    return "Scala 解析の完了証跡の形式が不正です。";
  }
  const files = [...record.completed, ...record.unreadable];
  if (!files.every(isScalaReceiptPath) || new Set(files).size !== files.length) {
    return "Scala 解析の完了証跡に不正なパスまたは重複があります。";
  }
  const engine = report.engines?.["ai-slop"];
  const failedEngines = report.coverage?.failedEngines;
  const supported = report.coverage?.supportedFiles;
  if (report.cliVersion !== SCALA_CLI_VERSION || engine?.skipped !== false ||
      (engine.failed !== undefined && engine.failed !== false) ||
      (failedEngines !== undefined && (!Array.isArray(failedEngines) || failedEngines.includes("ai-slop"))) ||
      !Number.isSafeInteger(supported) || supported < files.length) {
    return "Scala 解析の完了証跡と aislop の通常結果が一致しません。";
  }
  if (record.unreadable.length > 0 || record.rejectedTasks > 0) {
    return `Scala 解析の完了を確認できません（Scala 読取失敗 ${record.unreadable.length} 件、ai-slop 内で拒絶された処理 ${record.rejectedTasks} 件）。`;
  }
  if (record.completed.length === 0) return "Scala の適用規則が完了したファイルは 0 件です。";
  return null;
}

function isScalaReceiptPath(file) {
  return typeof file === "string" && /\.(scala|sc)$/.test(file) &&
    !/^[a-z]:/i.test(file) && !/[\\\0]/.test(file) &&
    file.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * `main` の中身。一覧の読み込み・道具の resolve・biome と scan の起動・probe を
 * 依存として受け取り、成功なら 0、失敗理由があれば 1 を返す（投げる失敗は
 * そのまま呼び出し元へ伝える）。依存を引数にしているのは、resolve 失敗の
 * throw などの結線を実 I/O なしでテストできるようにするため。scan の起動は
 * 非同期（spawnScan）なので、この関数も非同期である。runScan が Promise で
 * ない結果を返しても、そのまま扱える。
 */
export async function runChecks({
  readList,
  resolve,
  runBiome,
  runScan,
  probeTool,
  acceptedLabel,
  logSuccess,
  logFailure,
  root,
  scopeDeps,
  readSourceFile,
}) {
  const list = readList();
  const configErrors = [
    ...validateAcceptedFindings(list.accepted),
    ...validateCoverageConfig(list.coverage),
    ...validateScopeConfig(list.scope),
  ];
  if (configErrors.length > 0) {
    logFailure(
      [
        `${acceptedLabel} の設定（accepted / coverage / scope）が不正です:`,
        ...configErrors.map((line) => `  ${line}`),
      ].join("\n"),
    );
    return 1;
  }
  const unresolvable = findUnresolvableTools(resolve);
  if (unresolvable.length > 0) {
    throw new Error(
      `aislop の場所から道具を解決できません: ${unresolvable.join("、")}。解決できない道具は指摘 0 件で返ることがあるので、scan の前に落とします。npm ci をやり直してください。`,
    );
  }
  assertBiomeRuns(runBiome(resolve(TOOL_SPECIFIERS["@biomejs/biome"])));
  const requiredLanguages = normalizeRequiredLanguages(list.coverage);
  const observeScala = requiredLanguages.has("scala");
  const scanResult = await runScan(observeScala);
  const report = scan(scanResult);
  const failures = checkReport(list, report, probeTool, requiredLanguages, {
    root,
    readFile: readSourceFile,
  });
  if (observeScala) {
    const problem = checkScalaAnalysis(scanResult.scalaReceipt, report);
    if (problem !== null) failures.push(problem);
  }
  if (list.scope !== undefined) {
    if (typeof root !== "string" || root.length === 0) {
      failures.push(
        "scope が宣言されていますが、検査対象ルート（root）を確認できないため失敗にします。",
      );
    } else {
      failures.push(
        ...checkScopeIntegrity(root, list.scope, report, scopeDeps),
      );
    }
  }
  if (scanResult.status !== 0 && scanResult.status !== 1) {
    failures.push(
      `aislop scan の終了コードが ${scanResult.status} です。0 か 1 以外の終了コードは aislop の判定の外で終わったものなので、JSON が読めて指摘が一覧と一致しても通しません。`,
    );
  }
  const coverageSummary = formatCoverageSummary(report);
  if (failures.length === 0) {
    logSuccess(
      `aislop@${report.cliVersion} の warn 以上の指摘は、${acceptedLabel} と一致します。\n${coverageSummary}`,
    );
    return 0;
  }
  logFailure(
    [
      ...failures,
      coverageSummary,
      `aislop@${report.cliVersion}（oxlint・biome・knip の版は、呼び出し側の package-lock.json で決まります）。`,
    ].join("\n\n"),
  );
  return 1;
}

async function main() {
  const config = resolveConfig(process.argv.slice(2), process.env);
  const requireFromAislop = createAislopRequire(config.aislopCli);
  const resolve = requireFromAislop.resolve;
  return runChecks({
    root: config.root,
    readList: () => JSON.parse(readFileSync(config.acceptedPath, "utf8")),
    resolve,
    runBiome: (biomePackageJson) =>
      spawnSync(
        process.execPath,
        [path.join(path.dirname(biomePackageJson), "bin", "biome"), "--version"],
        { encoding: "utf8", timeout: PROBE_TIMEOUT_MS },
      ),
    runScan: (observeScala) =>
      spawnScan(process.execPath, observeScala
        ? scalaScanArgs(config.aislopCli)
        : [config.aislopCli, "scan", "--json"], {
        cwd: config.root,
        env: { ...process.env, ...AISLOP_ENV },
        maxBuffer: 64 * 1024 * 1024,
        timeoutMs: config.scanTimeoutMs,
        observeScala,
      }),
    probeTool: createProbeTool({
      resolve,
      runVersion: (command) =>
        spawnSync(command, ["--version"], {
          encoding: "utf8",
          timeout: PROBE_TIMEOUT_MS,
        }),
      hasBundledTool: createBundledToolChecker(config.aislopCli),
    }),
    acceptedLabel: path.relative(config.root, config.acceptedPath),
    logSuccess: (message) => console.log(message),
    logFailure: (message) => console.error(message),
  });
}

if (
  process.argv[1] &&
  realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))
) {
  try {
    process.exit(await main());
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

/** 実パスで比べる。シンボリックリンク経由の実行でも entry guard を一致させる。 */
function realPath(target) {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}
