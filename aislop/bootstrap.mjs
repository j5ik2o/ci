/**
 * aislop 検査の正本を版を固定して取り寄せて実行する起動役。呼び出し側は
 * このファイルを scripts/aislop-check-bootstrap.mjs へ編集せずに写す。
 * 設計の理由は aislop/README.md の「起動役（bootstrap.mjs）の設計」を参照。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SCRIPTS_DIR);
const PIN_PATH = path.join(SCRIPTS_DIR, "aislop-check-pin.json");
const RAW_BASE = "https://raw.githubusercontent.com/j5ik2o/ci";
export const RUN_TIMEOUT_MS = 660_000;
export const FETCH_TIMEOUT_MS = 60_000;
export const TREE_KILL_GRACE_MS = 10_000;
const GROUP_POLL_MS = 100;
const FETCH_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_ALLOWED_RETRIES = 5;
const MAX_TIMEOUT_RETRIES = 1;
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_UPPER_RE = /^[0-9A-Fa-f]{64}$/;
const toSet = (words) => new Set(words.split(" "));
const TIMEOUT_CODES = toSet("ETIMEDOUT UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT");
const TIMEOUT_NAMES = toSet("TimeoutError AbortError ConnectTimeoutError HeadersTimeoutError BodyTimeoutError");
const RETRYABLE_CODES = new Set([
  ...toSet("ECONNRESET ECONNREFUSED ECONNABORTED EPIPE ENOTFOUND EAI_AGAIN EHOSTUNREACH ENETUNREACH UND_ERR_SOCKET UND_ERR_CLOSED UND_ERR_DESTROYED UND_ERR_ABORTED"),
  ...TIMEOUT_CODES,
]);
const RETRYABLE_NAMES = new Set(["SocketError", ...TIMEOUT_NAMES]);
const NON_RETRYABLE_CODES = toSet("ERR_INVALID_URL ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE");
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);
const describe = (error) => (error instanceof Error ? error.message : String(error));

function collectErrors(root) {
  const result = [];
  const queue = [root];
  const seen = new Set();
  while (queue.length > 0 && result.length < 32) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    result.push(current);
    if (current.cause) queue.push(current.cause);
    if (Array.isArray(current.errors)) queue.push(...current.errors);
  }
  return result;
}

function classifyFetchError(error) {
  const errors = collectErrors(error);
  const blocked = errors.some(
    (item) =>
      (typeof item.message === "string" && /\bredirect\b/i.test(item.message)) ||
      NON_RETRYABLE_CODES.has(item.code),
  );
  if (blocked) return { retryable: false, timeout: false };
  const retryable = errors.some(
    (item) => RETRYABLE_NAMES.has(item.name) || (typeof item.code === "string" && RETRYABLE_CODES.has(item.code)),
  );
  if (!retryable) return { retryable: false, timeout: false };
  const timeout = errors.some(
    (item) => TIMEOUT_NAMES.has(item.name) || (typeof item.code === "string" && TIMEOUT_CODES.has(item.code)),
  );
  return { retryable: true, timeout };
}

function validateRetryOptions({ retryDelaysMs, maxRetries, sleep, now, budgetMs, startedAt }) {
  if (!Array.isArray(retryDelaysMs) || !retryDelaysMs.every((ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0)) {
    throw new RangeError("retryDelaysMs は有限な非負数の配列でなければならない");
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_ALLOWED_RETRIES) {
    throw new RangeError(`maxRetries は 0 以上 ${MAX_ALLOWED_RETRIES} 以下の整数でなければならない`);
  }
  if (typeof sleep !== "function") throw new TypeError("sleep は関数でなければならない");
  if (typeof now !== "function") throw new TypeError("now は関数でなければならない");
  if (budgetMs !== undefined && (typeof budgetMs !== "number" || !Number.isFinite(budgetMs) || budgetMs < 0)) throw new RangeError("budgetMs は有限な非負数でなければならない");
  if (startedAt !== undefined && (typeof startedAt !== "number" || !Number.isFinite(startedAt))) throw new RangeError("startedAt は有限数でなければならない");
}

export function verifySelfHash(bootstrapPath, pin) {
  const expected = pin?.files?.["bootstrap.mjs"];
  if (expected === undefined || expected === null || expected === "") {
    throw new Error('scripts/aislop-check-pin.json の files["bootstrap.mjs"] がありません。正本と同じ 64 桁小文字の SHA-256 を設定してください。');
  }
  if (typeof expected !== "string" || !SHA256_HEX_RE.test(expected)) {
    if (typeof expected === "string" && SHA256_UPPER_RE.test(expected)) {
      throw new Error(`scripts/aislop-check-pin.json の files["bootstrap.mjs"] は小文字の 16 進数 64 桁で書いてください（現在: ${expected}）。`);
    }
    throw new Error(`scripts/aislop-check-pin.json の files["bootstrap.mjs"] が 64 桁小文字の SHA-256 ではありません（現在: ${JSON.stringify(expected)}）。`);
  }
  const actual = sha256(readFileSync(bootstrapPath));
  if (actual !== expected) {
    throw new Error(`scripts/aislop-check-bootstrap.mjs の SHA-256 が scripts/aislop-check-pin.json と合いません（pin: ${expected}、写し: ${actual}）。pin.ref（${pin.ref}）の正本から写し直すか、pin を更新してください。`);
  }
  return actual;
}
export function childTimeoutMs(env = process.env) {
  const parsed = Number(env.AISLOP_CHECK_RUN_TIMEOUT_MS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : RUN_TIMEOUT_MS;
}
export function remainingBudgetMs(budgetMs, startedAt, now = Date.now()) {
  return budgetMs - (now - startedAt);
}
export function fetchTimeoutMs(remainingMs) {
  return remainingMs <= 0 ? 0 : Math.min(FETCH_TIMEOUT_MS, remainingMs);
}

export function cacheRootDir(env = process.env) {
  if (env.AISLOP_CHECK_CACHE_DIR) return path.resolve(env.AISLOP_CHECK_CACHE_DIR);
  if (env.XDG_CACHE_HOME) return path.resolve(env.XDG_CACHE_HOME, "aislop-check");
  let home = "";
  try { home = homedir(); } catch { home = ""; }
  return home ? path.join(home, ".cache", "aislop-check") : path.join(tmpdir(), "aislop-check");
}
function realPathResolve(target) {
  let current = path.resolve(target);
  const rest = [];
  for (;;) {
    try { return path.join(realpathSync(current), ...rest); } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function assertCacheDirOutsideRoot(cacheDir, root) {
  const resolvedCache = realPathResolve(cacheDir);
  const rel = path.relative(realPathResolve(root), resolvedCache);
  const inside = rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
  if (inside) {
    throw new Error(`キャッシュの置き場所（${resolvedCache}）がリポジトリの中になっています。取り寄せた正本ファイルが aislop のスキャン対象に入り、検査が落ちます。AISLOP_CHECK_CACHE_DIR にはリポジトリの外を指定してください。`);
  }
}

export function writeVerifiedCache(cacheDir, name, buffer) {
  const cachePath = path.join(cacheDir, name);
  mkdirSync(cacheDir, { recursive: true });
  const tempPath = path.join(cacheDir, `.${name}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tempPath, buffer);
    renameSync(tempPath, cachePath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* 一時ファイルを消せなくても元の失敗を優先 */ }
    throw error;
  }
  return cachePath;
}

async function fetchOnce(fetchImpl, url, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  } catch (error) {
    return { detail: describe(error), ...classifyFetchError(error) };
  }
  if (!response || typeof response.status !== "number") {
    return { detail: "応答が不正", retryable: false, timeout: false };
  }
  if (response.status !== 200) {
    try { await response.body?.cancel?.(); } catch { /* 本文破棄の失敗より元の HTTP エラーを優先 */ }
    return { detail: `HTTP ${response.status}`, retryable: isRetryableStatus(response.status), timeout: false };
  }
  if (typeof response.arrayBuffer !== "function") {
    return { detail: "応答が不正", retryable: false, timeout: false };
  }
  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    return { detail: describe(error), ...classifyFetchError(error) };
  }
  if (buffer.length === 0) return { detail: "応答の本文が空", retryable: false, timeout: false };
  return { buffer };
}

export async function fetchCanonicalFile(ref, name, expectedHash, cacheDir, timeoutMs, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    retryDelaysMs = FETCH_RETRY_DELAYS_MS,
    maxRetries = Array.isArray(retryDelaysMs) ? retryDelaysMs.length : 0,
    sleep = defaultSleep,
    now = Date.now,
    budgetMs,
    startedAt,
  } = options;
  validateRetryOptions({ retryDelaysMs, maxRetries, sleep, now, budgetMs, startedAt });
  const cachePath = path.join(cacheDir, name);
  if (existsSync(cachePath) && sha256(readFileSync(cachePath)) === expectedHash) return cachePath;
  const url = `${RAW_BASE}/${ref}/aislop/${name}`;
  const wrap = (detail) =>
    new Error(`正本 ${name} を ${url} から取得できませんでした: ${detail}。キャッシュも無いか、ハッシュが合いません。ネットワークと pin の ref を確かめてください。`);
  if (typeof fetchImpl !== "function") throw wrap("fetch が無い");
  const totalBudgetMs = budgetMs ?? timeoutMs;
  const originAt = startedAt ?? now();
  const maxTimeoutRetries = Math.min(maxRetries, MAX_TIMEOUT_RETRIES);
  let timeoutRetries = 0;
  let buffer;
  let lastDetail = "制限時間を超過";
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptTimeoutMs = fetchTimeoutMs(remainingBudgetMs(totalBudgetMs, originAt, now()));
    if (attemptTimeoutMs <= 0) throw wrap(lastDetail);
    const result = await fetchOnce(fetchImpl, url, attemptTimeoutMs);
    if (result.buffer) {
      buffer = result.buffer;
      break;
    }
    lastDetail = result.detail;
    let retryable = result.retryable;
    if (retryable && result.timeout) {
      timeoutRetries += 1;
      if (timeoutRetries > maxTimeoutRetries) retryable = false;
    }
    if (!retryable || attempt === maxRetries) throw wrap(lastDetail);
    const delayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
    const left = remainingBudgetMs(totalBudgetMs, originAt, now());
    if (delayMs >= left) throw wrap(lastDetail);
    try { console.error(`正本 ${name} の取得を再試行 (${attempt + 1}/${maxRetries}, ${delayMs}ms 後): ${lastDetail}`); } catch { /* ログ出力の失敗で再試行を止めない */ }
    await sleep(delayMs);
  }
  const actualHash = sha256(buffer);
  if (actualHash !== expectedHash) {
    throw new Error(`正本 ${name} のハッシュが pin と合いません（pin: ${expectedHash}、取得: ${actualHash}）。正本が pin の ref から変わっている可能性があります。取得したファイルは使いません。`);
  }
  return writeVerifiedCache(cacheDir, name, buffer);
}

export function runPinnedCommand(argv, { cwd, env, timeoutMs, graceMs = TREE_KILL_GRACE_MS }) {
  return new Promise((resolvePromise) => {
    const useGroup = process.platform !== "win32";
    const child = spawn(process.execPath, argv, { cwd, env, stdio: "inherit", detached: useGroup });
    let timedOut = false;
    let settled = false;
    let closed = false;
    let closeStatus = null;
    let receivedSignal = null;
    const escalation = createGroupEscalation(child, useGroup, () => maybeFinish(), graceMs);
    const cleanup = () => {
      clearTimeout(timer);
      escalation.stopWatch();
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
    };
    const maybeFinish = () => {
      if (settled || !closed || escalation.pending()) return;
      settled = true;
      cleanup();
      if (receivedSignal !== null) {
        process.kill(process.pid, receivedSignal);
        return;
      }
      if (timedOut) {
        console.error(`制限時間（${Math.round(timeoutMs / 1000)}秒）を超えたため、子プロセスを終了しました。制限時間は AISLOP_CHECK_RUN_TIMEOUT_MS で変更できます。`);
        resolvePromise(1);
      } else {
        resolvePromise(closeStatus ?? 1);
      }
    };
    const onSigterm = () => forward("SIGTERM");
    const onSigint = () => forward("SIGINT");
    const forward = (signal) => {
      if (receivedSignal !== null) return;
      receivedSignal = signal;
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      clearTimeout(timer);
      if (!timedOut) escalation.signalGroup(signal);
      escalation.schedule();
      maybeFinish();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      escalation.signalGroup("SIGTERM");
      escalation.schedule();
    }, timeoutMs);
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
    child.on("error", (error) => {
      console.error(`子プロセスを起動できませんでした: ${error.message}`);
      if (closed) return;
      closed = true;
      closeStatus = 1;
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

function createGroupEscalation(child, useGroup, onSettled, graceMs) {
  let escalationTimer = null;
  let groupPoll = null;
  const signalGroup = (signal) => {
    if (useGroup && child.pid) {
      try { process.kill(-child.pid, signal); return; } catch { /* グループへ送れなければ直接の子へ送る */ }
    }
    try { child.kill(signal); } catch { /* 終了済みなら何もしない */ }
  };
  const groupAlive = () => {
    if (!useGroup || !child.pid) return false;
    try { process.kill(-child.pid, 0); return true; } catch { return false; }
  };
  const stopWatch = () => {
    if (groupPoll) { clearInterval(groupPoll); groupPoll = null; }
  };
  const schedule = () => {
    if (escalationTimer !== null) return;
    escalationTimer = setTimeout(() => {
      escalationTimer = null;
      stopWatch();
      signalGroup("SIGKILL");
      onSettled();
    }, graceMs);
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
  return { signalGroup, schedule, stopWatch, pending: () => escalationTimer !== null };
}

async function main() {
  const startedAt = Date.now();
  const mode = process.argv[2];
  if (mode !== "check" && mode !== "test") {
    console.error("使い方: node scripts/aislop-check-bootstrap.mjs check|test");
    return 1;
  }
  const pin = JSON.parse(readFileSync(PIN_PATH, "utf8"));
  if (typeof pin.ref !== "string" || typeof pin.files !== "object" || pin.files === null) {
    throw new Error("scripts/aislop-check-pin.json の形が違います（ref と files が要ります）。");
  }
  verifySelfHash(fileURLToPath(import.meta.url), pin);
  const budgetMs = childTimeoutMs(process.env);
  const cacheDir = path.join(cacheRootDir(), pin.ref);
  assertCacheDirOutsideRoot(cacheDir, ROOT);
  const fetchWithinBudget = async (name) => {
    const remaining = remainingBudgetMs(budgetMs, startedAt);
    if (fetchTimeoutMs(remaining) <= 0) {
      console.error(`全体の制限時間（${Math.round(budgetMs / 1000)}秒）を使い切りました。正本の取得も子プロセスの起動も行いません。制限時間は AISLOP_CHECK_RUN_TIMEOUT_MS で変更できます。`);
      return null;
    }
    return await fetchCanonicalFile(pin.ref, name, pin.files[name], cacheDir, remaining, { budgetMs, startedAt });
  };
  const checkerPath = await fetchWithinBudget("check-aislop.mjs");
  if (checkerPath === null) return 1;
  const env = {
    ...process.env,
    AISLOP_CHECK_ROOT: ROOT,
    AISLOP_CHECK_ACCEPTED: path.join(SCRIPTS_DIR, "aislop-accepted.json"),
    AISLOP_CHECK_CLI: path.join(ROOT, "node_modules", "aislop", "dist", "cli.js"),
  };
  let argv;
  if (mode === "check") {
    argv = [checkerPath];
  } else {
    const testPath = await fetchWithinBudget("check-aislop.test.mjs");
    if (testPath === null) return 1;
    argv = ["--test", testPath];
  }
  const timeoutMs = remainingBudgetMs(budgetMs, startedAt);
  if (timeoutMs <= 0) {
    console.error(`正本の取得だけで全体の制限時間（${Math.round(budgetMs / 1000)}秒）を使い切りました。子プロセスは起動しません。制限時間は AISLOP_CHECK_RUN_TIMEOUT_MS で変更できます。`);
    return 1;
  }
  return await runPinnedCommand(argv, { cwd: ROOT, env, timeoutMs });
}

function realPath(target) {
  try { return realpathSync(target); } catch { return path.resolve(target); }
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  try {
    process.exit(await main());
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
