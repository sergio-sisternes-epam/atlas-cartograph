import { closeSync, constants as fsConstants, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { relative } from "node:path";
import { isPathWithin } from "../paths.mjs";

// Atlas raw evidence is readable only through `atlas evidence`, which verifies
// receipts and store-specific access. Skip evidence names, hidden store paths
// such as `.atlas/receipts/`, every hard link (its other names cannot be
// verified) and any header Atlas could read as `type: raw`, failing closed
// when a header cannot be classified.
const HEADER_LIMIT = 1_000_000;
const READ_CHUNK = 64 * 1024;
const PLAIN_KEY = /^[\p{L}\p{N}_][^"'\\#{}[\]&*!|>%@`,?]*$/u;
// C0/C1 controls (other than tab, CR and LF), Unicode line separators and
// byte-order marks inside the header can split, group or disguise keys
// differently in Atlas's Python readers. The optional file-level mark before
// the opening delimiter is handled separately.
const UNSAFE_HEADER_CHARS = /[\x00-\x08\v\f\x0e-\x1f\x7f-\x9f\u2028\u2029\uFEFF]/;
const READ_ATTEMPTS = 3;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function isRawEvidencePath(...paths) {
  return paths.some((path) => /\.raw\.(?:md|blob)$/i.test(String(path ?? "")));
}

export function isHiddenStorePath(root, path) {
  return relative(root, path).split(/[\\/]/).some((part) => part.startsWith("."));
}

export function isRawEvidencePage(meta) {
  return typeof meta.type === "string" && meta.type.trim().toLowerCase() === "raw";
}

function isRawValue(value) {
  return value.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, "").toLowerCase() === "raw";
}

// Anything other than a single-line plain or quoted string is unclassifiable.
function rawTypeValue(value, continued) {
  if (!value) return continued;
  if (continued || /^[[{*&!|>%@`]/.test(value)) return true;
  if (value[0] === '"') {
    const quoted = value.match(/^("(?:[^"\\]|\\.)*")(?:\s+#.*)?\s*$/);
    try {
      return isRawValue(JSON.parse(quoted[1]));
    } catch {
      return true;
    }
  }
  if (value[0] === "'") {
    const quoted = value.match(/^'((?:[^']|'')*)'(?:\s+#.*)?\s*$/);
    return !quoted || isRawValue(quoted[1].replace(/''/g, "'"));
  }
  const plain = value.replace(/\s#.*$/, "");
  return /:(?:\s|$)|[{}[\],]/.test(plain) || isRawValue(plain);
}

// Top-level entries as Atlas's legacy header reader groups them.
function headerEntries(block) {
  const entries = [];
  let base = null;
  for (const line of block.split("\n")) {
    if (/^\.\.\.(?:[ \t]+#.*)?[ \t]*$/.test(line)) {
      base = null;
      continue;
    }
    const body = line.replace(/^ +/, "");
    const indent = line.length - body.length;
    if (base === null && body && body[0] !== "#") base = indent;
    if (entries.length && (!body || "\t#-:".includes(body[0]) || base === null || indent > base)) {
      entries.at(-1).push(line);
    } else {
      entries.push([line]);
    }
  }
  return entries;
}

function rawHeaderEntry(lines) {
  if (lines.every((line) => !line.trim() || line.trim().startsWith("#"))) return false;
  const entry = lines.join("\n");
  let key = (entry.includes(":") ? lines[0].split(":", 1)[0] : lines[0]).trim();
  if (key !== "type" && PLAIN_KEY.test(key)) return false;
  let value;
  if (key === "type") {
    const colon = lines[0].indexOf(":");
    if (colon < 0) return true;
    value = lines[0].slice(colon + 1);
  } else {
    // Only cleanly quoted keys are recognised. Flow mappings, explicit keys,
    // tags, anchors and aliases can span entries in Atlas's YAML reading.
    const quoted = lines[0].match(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/);
    if (!quoted) return true;
    try {
      key = quoted[1][0] === '"' ? JSON.parse(quoted[1]) : quoted[1].slice(1, -1).replace(/''/g, "'");
    } catch {
      return true;
    }
    if (key !== "type") return false;
    value = quoted[2];
  }
  const continued = lines.slice(1).some((line) => line.trim() && !line.trim().startsWith("#"));
  return rawTypeValue(value.trim(), continued);
}

// true: evidence or unclassifiable; false: ordinary page; undefined: read more.
// Delimiters, size and encoding are checked on the original bytes, as Atlas does.
function rawHeader(bytes, complete) {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  if (bytes.length < bom + 4) return complete ? false : undefined;
  const ending = bytes[bom + 3];
  if (bytes.toString("latin1", bom, bom + 3) !== "---" || (ending !== 0x0a && ending !== 0x0d)) return false;
  const start = bom + (ending === 0x0d && bytes[bom + 4] === 0x0a ? 5 : 4);
  const lines = bytes.toString("latin1", start);
  const close = lines.search(complete ? /(?<=^|[\r\n])---(?=[\r\n]|$)/ : /(?<=^|[\r\n])---(?=[\r\n])/);
  if (close < 0) return complete || lines.length > HEADER_LIMIT || undefined;
  if (close > HEADER_LIMIT) return true;
  let header;
  try {
    header = utf8.decode(bytes.subarray(start, start + close));
  } catch {
    return true;
  }
  if (UNSAFE_HEADER_CHARS.test(header)) return true;
  return headerEntries(header.replace(/\r\n?/g, "\n").replace(/\n$/, "")).some(rawHeaderEntry);
}

// Linux exposes the open handle's own path, so confinement is checked on the
// file actually opened. Elsewhere Node has no handle-to-path API: bracket the
// identity check with two resolutions, which must agree.
function handlePath(fd) {
  if (process.platform !== "linux") return null;
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

function openedInStore(path, fd, opened, canonicalRoot) {
  const allowed = (canonical) => isPathWithin(canonicalRoot, canonical) &&
    !isHiddenStorePath(canonicalRoot, canonical) && !isRawEvidencePath(canonical);
  const actual = handlePath(fd);
  // Linux marks an unlinked file's handle path " (deleted)", which would hide
  // its real name from the evidence checks.
  if (actual !== null) return !actual.endsWith(" (deleted)") && allowed(actual);
  let before;
  let current;
  let after;
  try {
    before = realpathSync(path);
    current = statSync(before, { bigint: true });
    after = realpathSync(path);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return false;
    throw error;
  }
  return before === after && current.dev === opened.dev && current.ino === opened.ino && allowed(before);
}

// Nonblocking so a FIFO swapped in for a page cannot stall the server before
// fstat rejects it; regular-file reads are unaffected.
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

function readVersion(fd, header, maxBytes) {
  const chunks = [];
  let size = 0;
  let evidence = header ? undefined : false;
  let limit = header ? Infinity : maxBytes;
  for (;;) {
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    const read = readSync(fd, chunk, 0, READ_CHUNK, size);
    if (read) chunks.push(chunk.subarray(0, read));
    size += read;
    if (evidence === undefined) {
      evidence = rawHeader(Buffer.concat(chunks, size), read === 0);
      if (evidence === true) return null;
      if (evidence === false) limit = size + maxBytes;
    }
    if (!read || size > limit) return { bytes: Buffer.concat(chunks, size), complete: !read };
  }
}

const sameVersion = (a, b) => a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// Returns { text, complete }, or null when the file is (or may be) excluded
// evidence. With maxBytes, reading stops once more than maxBytes follow the
// point where the header was classified, so any header is always complete.
// A file rewritten during the read is reread, so the approved header and the
// returned body come from one version; one that keeps changing throws
// ECHANGED, which strict scans treat as a failure that keeps the last graph.
// The opened file's location is rechecked after every read, so a file moved
// out of the store or into an excluded path is neither returned nor reread.
export function readStoreText(path, canonicalRoot, { header = false, maxBytes = Infinity } = {}) {
  const fd = openSync(path, OPEN_FLAGS);
  try {
    let before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || !openedInStore(path, fd, before, canonicalRoot)) return null;
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      const version = readVersion(fd, header, maxBytes);
      if (version === null) return null;
      const after = fstatSync(fd, { bigint: true });
      if (after.nlink !== 1n || !openedInStore(path, fd, after, canonicalRoot)) return null;
      if (sameVersion(before, after) && (!version.complete || BigInt(version.bytes.length) === after.size)) {
        return { text: version.bytes.toString("utf8"), complete: version.complete };
      }
      before = after;
    }
    throw Object.assign(new Error("Atlas file kept changing while it was read."), { code: "ECHANGED" });
  } finally {
    closeSync(fd);
  }
}

// Returns the whole file text, or null when it is (or may be) excluded evidence.
export function readStoreFile(path, canonicalRoot, { header = false } = {}) {
  return readStoreText(path, canonicalRoot, { header })?.text ?? null;
}
