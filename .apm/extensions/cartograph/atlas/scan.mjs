import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { isPathWithin } from "../paths.mjs";
import { allPresetSpecs, configuredPresetSpecs, labelFor } from "./catalog.mjs";
import {
  aliasesFor,
  displayTitle,
  extractAtlasUris,
  extractMarkdownLinks,
  extractWikilinks,
  kindFor,
  normalizeLink,
  pageSlug,
  parseFrontmatter,
  relatesToOf,
  sourceDetailsOf,
  sourcesOf,
  stripMarkdownCode,
} from "./parse.mjs";
import { countKinds, linkGraph, withDegrees } from "./link.mjs";
import { combineAtlases, mergeGraphs } from "./merge.mjs";
import { pageIdentity } from "./identity.mjs";
import { referenceKey } from "./resolve.mjs";
import { graphSchemas, readSchemaCatalog, schemaTypes } from "./schema.mjs";
export { pageIdentity } from "./identity.mjs";

const SKIP_DIRS = new Set([
  "log",
  "evals",
  "node_modules",
  ".git",
  "staging",
  "templates",
  "mesh",
  ".atlas-index",
]);

export const STREAM_BATCH = 40;

const listings = new Map();

export function isIgnoredAtlasPath(path) {
  const parts = String(path).replace(/\\/g, "/").split("/");
  return parts.some((part) => part.startsWith(".") || SKIP_DIRS.has(part)) || parts.length > 14;
}

function confinedPath(root, path) {
  const canonical = realpathSync(path);
  return isPathWithin(root, canonical) ? canonical : null;
}

// Atlas raw evidence is readable only through `atlas evidence`, which verifies
// receipts and store-specific access. Like Atlas's own page scans, skip evidence
// names, hard links to evidence inodes and any header Atlas could read as
// `type: raw`, failing closed when a header cannot be classified.
const HEADER_LIMIT = 1_000_000;
const INVENTORY_LIMIT = 200_000;
const READ_CHUNK = 64 * 1024;
const PLAIN_KEY = /^[\p{L}\p{N}_][^"'\\#{}[\]&*!|>%@`,?]*$/u;

function isRawEvidencePath(...paths) {
  return paths.some((path) => /\.raw\.(?:md|blob)$/i.test(String(path ?? "")));
}

function isRawEvidencePage(meta) {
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
  return /:(?:\s|$)/.test(plain) || isRawValue(plain);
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
    // Quoted keys can be decoded; other YAML key forms fail closed if they could spell `type`.
    const quoted = lines[0].match(/^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/);
    if (!quoted) return /type|\\|\*/.test(entry);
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
function rawHeader(bytes, complete) {
  const text = bytes.toString("utf8").replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---")) return complete || text.length >= 3 ? false : undefined;
  const start = text.indexOf("\n");
  if (start < 0) return complete ? false : bytes.length > HEADER_LIMIT || undefined;
  const block = text.slice(start + 1);
  const close = block.search(complete ? /^---$/m : /^---\n/m);
  if (close < 0 && !complete) return Buffer.byteLength(block) > HEADER_LIMIT || undefined;
  const header = close < 0 ? block : block.slice(0, close);
  return Buffer.byteLength(header) > HEADER_LIMIT || headerEntries(header.replace(/\n$/, "")).some(rawHeaderEntry);
}

// Device/inode keys of evidence files, or null when the inventory is incomplete.
function evidenceInventory(root) {
  const ids = new Set();
  let seen = 0;
  try {
    const top = realpathSync(root);
    const pending = [[top, false]];
    const receipts = join(top, ".atlas", "receipts");
    try {
      if (!lstatSync(join(top, ".atlas")).isSymbolicLink() && lstatSync(receipts).isDirectory()) {
        pending.push([receipts, true]);
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return null;
    }
    while (pending.length) {
      const [dir, receiptsOnly] = pending.pop();
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (++seen > INVENTORY_LIMIT) return null;
        const path = join(dir, item.name);
        if (item.isDirectory()) {
          if (receiptsOnly || (item.name !== ".git" && item.name !== ".atlas")) pending.push([path, receiptsOnly]);
        } else if (receiptsOnly ? item.name.endsWith(".receipt.json") : isRawEvidencePath(item.name)) {
          const st = lstatSync(path, { bigint: true });
          if (st.isFile()) ids.add(`${st.dev}:${st.ino}`);
        }
      }
    }
  } catch {
    return null;
  }
  return ids;
}

// Hard links are rare, so the store inventory is built only when one is seen.
function evidenceAliases(root) {
  let ids;
  return (st) => {
    if (st.nlink < 2n) return false;
    if (ids === undefined) ids = evidenceInventory(root);
    return ids === null || ids.has(`${st.dev}:${st.ino}`);
  };
}

function readAtlasPage(path, isEvidenceAlias) {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || isEvidenceAlias(st)) return null;
    const chunks = [];
    let size = 0;
    let evidence;
    for (;;) {
      const chunk = Buffer.allocUnsafe(READ_CHUNK);
      const read = readSync(fd, chunk, 0, READ_CHUNK, size);
      if (read) chunks.push(chunk.subarray(0, read));
      size += read;
      evidence ??= rawHeader(Buffer.concat(chunks, size), read === 0);
      if (evidence === true) return null;
      if (!read) break;
    }
    return Buffer.concat(chunks, size).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function walkMd(dir, acc = [], depth = 0, strict = false, canonicalRoot, ancestors = new Set(), isEvidenceAlias) {
  if (depth > 12) return acc;
  let entries = [];
  let canonical;
  try {
    canonical = realpathSync(dir);
    canonicalRoot ??= canonical;
    if (!isPathWithin(canonicalRoot, canonical) || ancestors.has(canonical)) return acc;
    entries = readdirSync(canonical);
  } catch (error) {
    if (strict && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
    return acc;
  }
  const visited = new Set(ancestors).add(canonical);
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    let st;
    let target;
    try {
      target = confinedPath(canonicalRoot, join(canonical, name));
      if (!target) continue;
      st = statSync(target, { bigint: true });
    } catch (error) {
      if (strict && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
      continue;
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name) || name === "schema.d") continue;
      walkMd(full, acc, depth + 1, strict, canonicalRoot, visited, isEvidenceAlias);
    } else if (st.isFile() && name.endsWith(".md") && !isRawEvidencePath(name, target) && !isEvidenceAlias(st)) {
      acc.push(full);
    }
  }
  return acc;
}

function ensureListed(storeRoot, strict = false) {
  let L = listings.get(storeRoot);
  if (!L || !L.done) {
    const isEvidenceAlias = evidenceAliases(storeRoot);
    const files = walkMd(storeRoot, [], 0, strict, undefined, undefined, isEvidenceAlias).sort();
    L = { files, done: true, isEvidenceAlias };
    listings.set(storeRoot, L);
  }
  return { files: L.files, complete: L.done, isEvidenceAlias: L.isEvidenceAlias };
}

export function clearListing(root) {
  if (root) listings.delete(root);
  else listings.clear();
}

export function sanitizeRoot(input, cwd) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) return "";
  return isAbsolute(trimmed) ? normalize(trimmed) : resolve(cwd || process.cwd(), trimmed);
}

function detectFormat(root) {
  if (existsSync(join(root, "SCHEMA.json"))) return "atlas";
  if (existsSync(join(root, "knowledge")) || existsSync(join(root, "SCHEMA.md"))) {
    return "okf-wiki";
  }
  if (existsSync(join(root, "index.md"))) return "atlas";
  return "unknown";
}

function tallyStore(root, strict = false) {
  const files = ensureListed(root, strict).files;
  let experiences = 0;
  let decisions = 0;
  let work = 0;
  let other = 0;
  for (const f of files) {
    const rel = (isAbsolute(f) ? relative(root, f) : f).replace(/\\/g, "/");
    if (/(^|\/)(experiences|raw)\//.test(rel)) experiences += 1;
    else if (/(^|\/)decisions\//.test(rel)) decisions += 1;
    else if (/(^|\/)(work|modules)\//.test(rel)) work += 1;
    else other += 1;
  }
  return { experiences, decisions, work, other, pages: files.length };
}

export function inspectRoot(rawRoot, cwd, { strict = false, fallbackStore, label: presetLabel } = {}) {
  const root = sanitizeRoot(rawRoot, cwd);
  const label = presetLabel ??
    configuredPresetSpecs(cwd).find((p) => sanitizeRoot(p.root, cwd) === root)?.label ??
    (root ? labelFor(root, cwd) : "");
  const empty = (reason) => ({
    root,
    label: label || "No root",
    available: false,
    reason,
    format: "unknown",
    experiences: 0,
    decisions: 0,
    work: 0,
    other: 0,
    pages: 0,
  });
  if (!root) return empty("Set an Atlas root to open Cartograph.");
  if (!strict && !existsSync(root)) return empty("Path does not exist.");
  let st;
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(root);
    st = statSync(canonicalRoot);
  } catch (error) {
    if (strict && error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return empty("Cannot read path.");
  }
  if (!st.isDirectory()) return empty("Root must be a directory.");
  let format = detectFormat(root);
  if (format === "unknown" && fallbackStore?.available) format = fallbackStore.format;
  if (format === "unknown") {
    return empty("Not an Atlas (need SCHEMA.json or index.md) or okf-wiki store.");
  }
  let atlasId = fallbackStore?.atlasId;
  let schemaCatalog;
  if (format === "atlas") {
    schemaCatalog = readSchemaCatalog(root);
    if (schemaCatalog.atlasId) atlasId = schemaCatalog.atlasId;
  }
  const counts = tallyStore(root, strict);
  return {
    root,
    label,
    available: true,
    format,
    atlasId,
    schemaCatalog,
    ...counts,
  };
}

function parseFiles(storeRoot, files, format, atlasId, atlasLabel, strict = false, catalog, isEvidenceAlias) {
  const nodes = [];
  const types = schemaTypes(catalog);
  const canonicalRoot = realpathSync(storeRoot);
  for (const file of files) {
    const rel = (isAbsolute(file) ? relative(storeRoot, file) : file).replace(/\\/g, "/");
    let text = "";
    try {
      const full = isAbsolute(file) ? file : join(storeRoot, file);
      if (!isPathWithin(storeRoot, full)) continue;
      const target = confinedPath(canonicalRoot, full);
      if (!target || isRawEvidencePath(full, target)) continue;
      text = readAtlasPage(target, isEvidenceAlias);
      if (text === null) continue;
    } catch (error) {
      if (strict && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
      continue;
    }
    const { meta, body } = parseFrontmatter(text);
    if (isRawEvidencePage(meta)) continue;
    const type = typeof meta.type === "string" && meta.type ? meta.type : "";
    const workId = typeof meta.work_id === "string" ? meta.work_id : "";
    const kind = kindFor(rel, type, format);
    const sources = sourcesOf(meta);
    const relates = relatesToOf(meta);
    const declaredRefs = new Set([...sources, ...relates.map((r) => normalizeLink(r.path))]);
    const prose = stripMarkdownCode(body);
    const links = [...extractWikilinks(prose), ...extractMarkdownLinks(prose)];
    const mesh = extractAtlasUris(prose)
      .filter((m) => !declaredRefs.has(normalizeLink(`atlas://${m.atlasId}/${m.path}`)));
    const refs = [
      ...sources.map((raw) => ({ raw, kind: "source" })),
      ...relates.map((r) => ({
        raw: r.path,
        kind: "relates",
        relKind: r.kind,
      })),
      ...links
        .filter((raw) => !raw.startsWith("atlas://") && !declaredRefs.has(referenceKey(raw, { path: rel })))
        .map((raw) => ({ raw, kind: "link" })),
      ...mesh.map((m) => ({
        raw: m.path,
        kind: "mesh",
        relKind: m.atlasId,
      })),
    ];
    nodes.push({
      id: pageSlug(rel),
      localId: pageSlug(rel),
      kind,
      title: displayTitle(meta, rel),
      type: type || kind,
      declaredType: type,
      ...types.get(type),
      path: rel,
      degree: 0,
      sourceCount: sources.length,
      aliases: aliasesFor(rel),
      refs,
      atlasId,
      atlasKey: atlasId || atlasLabel,
      atlasLabel: atlasLabel || atlasId,
      storeRoot,
      workId,
    });
  }
  return nodes;
}

export function loadGraph(rawRoot, opts, cwd) {
  if ((opts?.offset ?? 0) === 0) clearListing(sanitizeRoot(rawRoot, cwd));
  const store = inspectRoot(rawRoot, cwd, { strict: opts?.strict, fallbackStore: opts?.fallbackStore });
  if (!store.available) {
    return {
      store,
      nodes: [],
      edges: [],
      nextOffset: null,
      scanned: 0,
      total: 0,
      complete: true,
    };
  }
  const offset = Math.max(0, opts?.offset ?? 0);
  const limit = Math.max(1, Math.min(200, opts?.limit ?? STREAM_BATCH));
  const { files, complete: listedAll, isEvidenceAlias } = ensureListed(store.root, opts?.strict);
  const slice = files.slice(offset, offset + limit);
  const nodes = parseFiles(
    store.root, slice, store.format, store.atlasId, store.label, opts?.strict, store.schemaCatalog, isEvidenceAlias,
  );
  const edges = linkGraph(nodes);
  const next = offset + slice.length;
  const hasMore = next < files.length || !listedAll;
  return {
    store: { ...store, ...countKinds(nodes), pages: files.length },
    ...graphSchemas([store]),
    nodes: withDegrees(nodes, edges),
    edges,
    nextOffset: hasMore ? next : null,
    scanned: slice.length,
    total: listedAll ? files.length : Math.max(files.length, next + 1),
    complete: !hasMore,
  };
}

function matchesAtlas(store, atlas) {
  return atlas === null || atlas === (store.atlasId || store.label);
}

function pageFromStore(store, id) {
  const canonicalRoot = realpathSync(store.root);
  const candidates = [
    resolve(store.root, `${id}.md`),
    resolve(store.root, id),
    ...(!id.includes("/") ? ["experiences", "decisions", "work", "knowledge", "raw/experiences"]
      .map((dir) => resolve(store.root, dir, `${id}.md`)) : []),
  ];
  let file;
  let target;
  for (const candidate of candidates) {
    if (!isPathWithin(store.root, candidate) || isRawEvidencePath(candidate)) return null;
    try {
      target = confinedPath(canonicalRoot, candidate);
      if (!target || isRawEvidencePath(target)) return null;
      if (statSync(target).isFile()) {
        file = candidate;
        break;
      }
    } catch (error) {
      if (error.code === "ELOOP") return null;
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
  if (!file) return null;
  const rel = relative(store.root, file).replace(/\\/g, "/");
  const text = readAtlasPage(target, evidenceAliases(store.root));
  if (text === null) return null;
  const { meta, body } = parseFrontmatter(text);
  if (isRawEvidencePage(meta)) return null;
  const type = typeof meta.type === "string" && meta.type ? meta.type : "";
  const kind = kindFor(rel, type, store.format);
  return {
    id: pageSlug(rel),
    path: rel,
    title: displayTitle(meta, rel),
    type: type || kind,
    declaredType: type,
    ...schemaTypes(store.schemaCatalog).get(type),
    kind,
    sources: sourcesOf(meta),
    sourceDetails: sourceDetailsOf(meta),
    relatesTo: relatesToOf(meta),
    body: body.trim(),
  };
}

export function loadPage(rawRoot, nodeId, cwd) {
  const identity = pageIdentity(nodeId);
  if (!identity) return null;
  const store = inspectRoot(rawRoot, cwd);
  if (!store.available || !matchesAtlas(store, identity.atlas)) return null;
  return pageFromStore(store, identity.id);
}

export function listPresets(cwd, { specs = allPresetSpecs(cwd) } = {}) {
  return specs
    .map((p) => inspectRoot(p.root, cwd, { label: p.label, strict: p.discovered }))
    .filter((s) => s.available);
}

export function defaultRoot(cwd, stores = listPresets(cwd)) {
  const presets = stores.filter((s) => s.available);
  const pick =
    presets.find((s) => s.label === "ATLAS_ROOT") ||
    presets.find((s) => s.label === "Workspace atlas") ||
    presets.find((s) => s.label === "This workspace") ||
    presets.find((s) => s.label === "Mounted atlas") ||
    presets.find((s) => !String(s.root).includes("mini-atlas")) ||
    presets[0];
  return pick?.root ?? "";
}

export function loadPageFromRoots(roots, nodeId, cwd) {
  const list = (roots || []).filter(Boolean);
  const identity = pageIdentity(nodeId);
  if (!identity) return null;
  for (const root of list) {
    const store = inspectRoot(root, cwd);
    if (!store.available || !matchesAtlas(store, identity.atlas)) continue;
    const key = store.atlasId || store.label;
    const page = pageFromStore(store, identity.id);
    if (page) return { ...page, atlasKey: key, storeRoot: store.root };
    if (identity.atlas !== null) return null;
  }
  return null;
}

export function loadCombinedGraphs(roots, cwd, options = {}) {
  const graphs = (roots || []).map((root) => loadFullGraph(root, cwd, {
    ...options,
    fallbackStore: options.previousStores?.find((store) => store.root === sanitizeRoot(root, cwd)),
  }));
  return { ...combineAtlases(graphs), stores: graphs.map((graph) => graph.store) };
}

export function loadFullGraph(rawRoot, cwd, { strict = false, fallbackStore } = {}) {
  let offset = 0;
  let acc = null;
  while (true) {
    const batch = loadGraph(rawRoot, { offset, limit: offset === 0 ? 24 : 80, strict, fallbackStore }, cwd);
    if (!batch.store.available) return batch;
    acc = acc ? mergeGraphs(acc, batch) : batch;
    const next = batch.nextOffset;
    if (next == null) return acc;
    if (!Number.isFinite(next) || next <= offset) {
      throw new Error(`Atlas scan did not advance beyond offset ${offset}.`);
    }
    offset = next;
  }
}
