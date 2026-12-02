import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAMES = ["bootstrap.mjs", "check-aislop.mjs", "check-aislop.test.mjs"];
const MIN_VERSION = 6;
const FETCH_TIMEOUT_MS = 60_000;
const RAW_BASE = "https://raw.githubusercontent.com/j5ik2o/ci/refs/tags";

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

function canonicalFetcher(fetchImpl) {
  return async (url) => {
    if (typeof fetchImpl !== "function") {
      throw new VerifyError("fetch-failed", `取得に失敗 ${url}: fetch が無い`);
    }
    let response;
    try {
      response = await fetchImpl(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      throw new VerifyError(
        "fetch-failed",
        `取得に失敗 ${url}: ${describe(error)}`,
      );
    }
    if (!response || typeof response.status !== "number") {
      throw new VerifyError("fetch-failed", `取得に失敗 ${url}: 応答が不正`);
    }
    if (response.status !== 200) {
      throw new VerifyError(
        "fetch-failed",
        `取得に失敗 ${url} HTTP ${response.status}`,
      );
    }
    if (typeof response.arrayBuffer !== "function") {
      throw new VerifyError("fetch-failed", `取得に失敗 ${url}: 応答が不正`);
    }
    let body;
    try {
      body = await response.arrayBuffer();
    } catch (error) {
      throw new VerifyError(
        "fetch-failed",
        `取得に失敗 ${url}: ${describe(error)}`,
      );
    }
    const buffer = Buffer.from(body);
    if (buffer.length === 0) {
      throw new VerifyError("fetch-failed", `取得に失敗 ${url}: 応答の本文が空`);
    }
    return buffer;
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

export async function verifyBootstrapCopy({ root, fetchCanonical } = {}) {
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
  const fetcher = fetchCanonical ?? canonicalFetcher(globalThis.fetch);
  const hashes = {};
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

export async function runCli({ root, fetchImpl } = {}) {
  let result;
  try {
    result = await verifyBootstrapCopy({
      root,
      fetchCanonical: canonicalFetcher(fetchImpl ?? globalThis.fetch),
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
