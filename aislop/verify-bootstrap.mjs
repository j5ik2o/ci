import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAMES = ["bootstrap.mjs", "check-aislop.mjs", "check-aislop.test.mjs"];
const CANONICAL_REPOSITORY = "j5ik2o/ci";
const DEFAULT_CANONICAL_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIN_VERSION = 6;
const FETCH_TIMEOUT_MS = 60_000;
const FETCH_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_ALLOWED_RETRIES = 5;
const MAX_TIMEOUT_RETRIES = 1;
const RAW_BASE = "https://raw.githubusercontent.com/j5ik2o/ci/refs/tags";

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TIMEOUT_ERROR_NAMES = new Set([
  "TimeoutError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
]);

const RETRYABLE_ERROR_CODES = new Set([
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
  ...TIMEOUT_ERROR_CODES,
]);

const RETRYABLE_ERROR_NAMES = new Set([
  "AbortError",
  "SocketError",
  ...TIMEOUT_ERROR_NAMES,
]);

const NON_RETRYABLE_ERROR_CODES = new Set([
  "ERR_INVALID_URL",
  "ERR_INVALID_ARG_TYPE",
  "ERR_INVALID_ARG_VALUE",
]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableStatus = (status) =>
  status === 429 || (status >= 500 && status <= 599);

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
    if (Array.isArray(current.errors)) {
      for (const nested of current.errors) queue.push(nested);
    }
  }
  return result;
}

function isRedirectError(errors) {
  return errors.some(
    (item) =>
      typeof item.message === "string" && /\bredirect\b/i.test(item.message),
  );
}

function isTimeoutError(errors) {
  return errors.some(
    (item) =>
      TIMEOUT_ERROR_NAMES.has(item.name) ||
      (typeof item.code === "string" && TIMEOUT_ERROR_CODES.has(item.code)),
  );
}

function classifyFetchError(error) {
  const errors = collectErrors(error);
  if (errors.length === 0) return { retryable: false, timeout: false };
  if (isRedirectError(errors)) return { retryable: false, timeout: false };
  if (errors.some((item) => NON_RETRYABLE_ERROR_CODES.has(item.code))) {
    return { retryable: false, timeout: false };
  }
  for (const item of errors) {
    if (RETRYABLE_ERROR_NAMES.has(item.name)) {
      return { retryable: true, timeout: isTimeoutError(errors) };
    }
    if (typeof item.code === "string" && RETRYABLE_ERROR_CODES.has(item.code)) {
      return { retryable: true, timeout: isTimeoutError(errors) };
    }
  }
  return { retryable: false, timeout: false };
}

function validateFetcherOptions({ retryDelaysMs, maxRetries, sleep }) {
  if (
    !Array.isArray(retryDelaysMs) ||
    !retryDelaysMs.every(
      (ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0,
    )
  ) {
    throw new RangeError(
      "retryDelaysMs は有限な非負数の配列でなければならない",
    );
  }
  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > MAX_ALLOWED_RETRIES
  ) {
    throw new RangeError(
      `maxRetries は 0 以上 ${MAX_ALLOWED_RETRIES} 以下の整数でなければならない`,
    );
  }
  if (typeof sleep !== "function") {
    throw new TypeError("sleep は関数でなければならない");
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

class VerifyError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const describe = (error) => {
  if (error instanceof Error) return error.message;
  return String(error);
};

const urlOf = (ref, name) => `${RAW_BASE}/${ref}/aislop/${name}`;

export function canonicalFetcher(
  fetchImpl,
  {
    retryDelaysMs = FETCH_RETRY_DELAYS_MS,
    maxRetries = Array.isArray(retryDelaysMs) ? retryDelaysMs.length : 0,
    sleep = defaultSleep,
  } = {},
) {
  validateFetcherOptions({ retryDelaysMs, maxRetries, sleep });
  const retries = maxRetries;
  const maxTimeoutRetries = Math.min(retries, MAX_TIMEOUT_RETRIES);
  return async (url) => {
    if (typeof fetchImpl !== "function") {
      throw new VerifyError("fetch-failed", `取得に失敗 ${url}: fetch が無い`);
    }
    let timeoutRetries = 0;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let response;
      let retryable = false;
      let isTimeout = false;
      let failure;
      try {
        response = await fetchImpl(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          redirect: "error",
        });
      } catch (error) {
        failure = new VerifyError(
          "fetch-failed",
          `取得に失敗 ${url}: ${describe(error)}`,
        );
        const classified = classifyFetchError(error);
        retryable = classified.retryable;
        isTimeout = classified.timeout;
      }
      if (!failure) {
        if (!response || typeof response.status !== "number") {
          throw new VerifyError("fetch-failed", `取得に失敗 ${url}: 応答が不正`);
        }
        if (response.status !== 200) {
          try {
            await response.body?.cancel?.();
          } catch {}
          failure = new VerifyError(
            "fetch-failed",
            `取得に失敗 ${url} HTTP ${response.status}`,
          );
          retryable = isRetryableStatus(response.status);
        } else if (typeof response.arrayBuffer !== "function") {
          throw new VerifyError("fetch-failed", `取得に失敗 ${url}: 応答が不正`);
        } else {
          let body;
          try {
            body = await response.arrayBuffer();
          } catch (error) {
            failure = new VerifyError(
              "fetch-failed",
              `取得に失敗 ${url}: ${describe(error)}`,
            );
            const classified = classifyFetchError(error);
            retryable = classified.retryable;
            isTimeout = classified.timeout;
          }
          if (!failure) {
            const buffer = Buffer.from(body);
            if (buffer.length === 0) {
              throw new VerifyError(
                "fetch-failed",
                `取得に失敗 ${url}: 応答の本文が空`,
              );
            }
            return buffer;
          }
        }
      }
      if (retryable && isTimeout) {
        timeoutRetries += 1;
        if (timeoutRetries > maxTimeoutRetries) {
          retryable = false;
        }
      }
      if (!retryable || attempt === retries) {
        throw failure;
      }
      const delayMs =
        retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
      try {
        console.error(
          `取得を再試行 (${attempt + 1}/${retries}, ${delayMs}ms 後): ${failure.message}`,
        );
      } catch {}
      await sleep(delayMs);
    }
  };
}

const toBuffer = (value) => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  throw new VerifyError("fetch-failed", "取得に失敗: 応答の本文が不正");
};

function assertRegularFile(filePath) {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    throw new VerifyError("missing-file", `ファイルが無い: ${filePath}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new VerifyError(
      "missing-file",
      `ファイルが普通のファイルでない: ${filePath}`,
    );
  }
}

function isInsideOrSame(parentRealPath, targetRealPath) {
  const rel = path.relative(parentRealPath, targetRealPath);
  return (
    rel === "" ||
    (!rel.startsWith(`..${path.sep}`) &&
      rel !== ".." &&
      !path.isAbsolute(rel))
  );
}

function readLocalCanonicalHashes(root, canonicalDir) {
  if (typeof canonicalDir !== "string" || canonicalDir === "") {
    throw new VerifyError(
      "canonical-invalid",
      "ローカル正本ディレクトリが指定されていない",
    );
  }
  let realRoot;
  let realCanonicalDir;
  try {
    realRoot = realpathSync.native(root);
    realCanonicalDir = realpathSync.native(canonicalDir);
  } catch (error) {
    throw new VerifyError(
      "canonical-invalid",
      `ローカル正本ディレクトリを解決できない: ${describe(error)}`,
    );
  }
  let dirStat;
  try {
    dirStat = lstatSync(realCanonicalDir);
  } catch (error) {
    throw new VerifyError(
      "canonical-invalid",
      `ローカル正本ディレクトリを確認できない: ${describe(error)}`,
    );
  }
  if (!dirStat.isDirectory()) {
    throw new VerifyError(
      "canonical-invalid",
      `ローカル正本パスがディレクトリでない: ${realCanonicalDir}`,
    );
  }
  if (isInsideOrSame(realRoot, realCanonicalDir)) {
    throw new VerifyError(
      "canonical-invalid",
      `ローカル正本ディレクトリがワークスペースと同一または配下にある: ${realCanonicalDir}`,
    );
  }
  const hashes = {};
  for (const name of NAMES) {
    const filePath = path.join(realCanonicalDir, name);
    let stat;
    try {
      stat = lstatSync(filePath);
    } catch {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルが無い: ${filePath}`,
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルが通常ファイルでない: ${filePath}`,
      );
    }
    let realFilePath;
    try {
      realFilePath = realpathSync.native(filePath);
    } catch (error) {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルの実体パスを解決できない: ${describe(error)}`,
      );
    }
    if (
      path.dirname(realFilePath) !== realCanonicalDir ||
      path.basename(realFilePath) !== name ||
      isInsideOrSame(realRoot, realFilePath)
    ) {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルの実体パスが正本ディレクトリ直下にない: ${realFilePath}`,
      );
    }
    let bytes;
    try {
      bytes = readFileSync(realFilePath);
    } catch (error) {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルを読めない: ${describe(error)}`,
      );
    }
    if (bytes.length === 0) {
      throw new VerifyError(
        "canonical-invalid",
        `ローカル正本ファイルが空: ${realFilePath}`,
      );
    }
    hashes[name] = sha256(bytes);
  }
  return hashes;
}

export async function verifyBootstrapCopy({
  root,
  fetchCanonical,
  maxRetries,
  retryDelaysMs,
  sleep,
  actionRepository,
  actionRef,
  canonicalDir = DEFAULT_CANONICAL_DIR,
} = {}) {
  if (typeof root !== "string" || root === "") {
    throw new VerifyError("missing-file", "照合するルートが無い");
  }
  const copyPath = path.join(root, "scripts", "aislop-check-bootstrap.mjs");
  const pinPath = path.join(root, "scripts", "aislop-check-pin.json");
  assertRegularFile(copyPath);
  assertRegularFile(pinPath);
  const pinBytes = readFileSync(pinPath);
  if (
    pinBytes.length >= 3 &&
    pinBytes[0] === 0xef &&
    pinBytes[1] === 0xbb &&
    pinBytes[2] === 0xbf
  ) {
    throw new VerifyError("bad-pin", "pin の先頭に BOM がある");
  }
  let pin;
  try {
    pin = JSON.parse(pinBytes.toString("utf8"));
  } catch (error) {
    throw new VerifyError(
      "bad-pin",
      `pin が JSON として壊れている: ${describe(error)}`,
    );
  }
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) {
    throw new VerifyError("bad-pin", "pin がオブジェクトでない");
  }
  const ref = pin.ref;
  if (typeof ref !== "string") {
    throw new VerifyError("bad-pin", "pin.ref が文字列でない");
  }
  const refMatch = /^aislop-check-v([1-9][0-9]*)$/.exec(ref);
  if (!refMatch) {
    throw new VerifyError("bad-pin", `pin.ref の形が違う: ${JSON.stringify(ref)}`);
  }
  if (Number(refMatch[1]) < MIN_VERSION) {
    throw new VerifyError(
      "bad-pin",
      `pin.ref の版が下限 ${MIN_VERSION} より古い: ${ref}`,
    );
  }
  const files = pin.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new VerifyError("bad-pin", "pin.files がオブジェクトでない");
  }
  const keys = Object.keys(files);
  if (
    keys.length !== NAMES.length ||
    !NAMES.every((name) => Object.prototype.hasOwnProperty.call(files, name))
  ) {
    throw new VerifyError(
      "bad-pin",
      `pin.files のキーは ${NAMES.join(", ")} のちょうど3つでなければならない`,
    );
  }
  for (const name of NAMES) {
    const value = files[name];
    if (typeof value !== "string") {
      throw new VerifyError("bad-pin", `pin.files["${name}"] が文字列でない`);
    }
    if (/^[0-9a-f]{64}$/.test(value)) continue;
    if (/^[0-9A-Fa-f]{64}$/.test(value)) {
      throw new VerifyError(
        "bad-pin",
        `pin.files["${name}"] は小文字で書くこと: ${value}`,
      );
    }
    throw new VerifyError(
      "bad-pin",
      `pin.files["${name}"] が64桁の小文字の16進数でない: ${JSON.stringify(value)}`,
    );
  }
  const useLocalCanonical =
    actionRepository === CANONICAL_REPOSITORY && actionRef === ref;
  let hashes;
  if (useLocalCanonical) {
    hashes = readLocalCanonicalHashes(root, canonicalDir);
  } else {
    const fetcher =
      fetchCanonical ??
      canonicalFetcher(globalThis.fetch, { maxRetries, retryDelaysMs, sleep });
    hashes = {};
    for (const name of NAMES) {
      const url = urlOf(ref, name);
      let bytes;
      if (fetchCanonical) {
        bytes = toBuffer(await fetcher(url));
      } else {
        bytes = await fetcher(url);
      }
      hashes[name] = sha256(bytes);
    }
  }
  const copyHash = sha256(readFileSync(copyPath));
  if (copyHash !== hashes["bootstrap.mjs"]) {
    throw new VerifyError(
      "copy-mismatch",
      `写しが正本と違う: 写し ${copyHash} 正本 ${hashes["bootstrap.mjs"]}`,
    );
  }
  for (const name of NAMES) {
    if (files[name] !== hashes[name]) {
      throw new VerifyError(
        "pin-mismatch",
        `pin の ${name} が正本と違う: pin ${files[name]} 正本 ${hashes[name]}`,
      );
    }
  }
  return { ok: true, ref, hashes };
}

function writeReason(reason) {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) return;
  appendFileSync(output, `reason=${reason}\n`, "utf8");
}

export async function runCli({
  root,
  fetchImpl,
  maxRetries,
  retryDelaysMs,
  sleep,
  actionRepository = process.env.AISLOP_VERIFY_ACTION_REPOSITORY,
  actionRef = process.env.AISLOP_VERIFY_ACTION_REF,
  canonicalDir,
} = {}) {
  let result;
  try {
    result = await verifyBootstrapCopy({
      root,
      fetchCanonical: canonicalFetcher(fetchImpl ?? globalThis.fetch, {
        maxRetries,
        retryDelaysMs,
        sleep,
      }),
      actionRepository,
      actionRef,
      canonicalDir,
    });
  } catch (error) {
    const reason =
      error && typeof error.reason === "string" ? error.reason : "fetch-failed";
    const message = describe(error);
    try {
      console.error(message);
    } catch {}
    try {
      writeReason(reason);
    } catch {}
    return 1;
  }
  try {
    console.log(
      `${result.ref} ${NAMES.map((name) => result.hashes[name]).join(" ")}`,
    );
    writeReason("ok");
  } catch {
    return 1;
  }
  return 0;
}

let isMain = false;
try {
  if (process.argv[1]) {
    isMain =
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url));
  }
} catch {}
if (isMain) {
  let code = 1;
  try {
    code = await runCli({ root: process.argv[2] });
  } catch {
    code = 1;
  }
  process.exit(code);
}
