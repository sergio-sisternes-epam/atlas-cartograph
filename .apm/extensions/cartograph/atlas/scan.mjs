import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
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
import { isHiddenStorePath, isRawEvidencePage, isRawEvidencePath, readStoreFile, readStoreText } from "./evidence.mjs";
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

function walkMd(dir, acc = [], depth = 0, strict = false, canonicalRoot, ancestors = new Set()) {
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
      if (!target || isHiddenStorePath(canonicalRoot, target)) continue;
      st = statSync(target);
    } catch (error) {
      if (strict && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
      continue;
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name) || name === "schema.d") continue;
      walkMd(full, acc, depth + 1, strict, canonicalRoot, visited);
    } else if (st.isFile() && st.nlink < 2 && name.endsWith(".md") && !isRawEvidencePath(name, target)) {
      acc.push(full);
    }
  }
  return acc;
}

function ensureListed(storeRoot, strict = false) {
  let L = listings.get(storeRoot);
  if (!L || !L.done) {
    const files = walkMd(storeRoot, [], 0, strict).sort();
    L = { files, done: true };
    listings.set(storeRoot, L);
  }
  return { files: L.files, complete: L.done };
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

function parseFiles(storeRoot, files, format, atlasId, atlasLabel, strict = false, catalog, canonicalRoot) {
  const nodes = [];
  const types = schemaTypes(catalog);
  for (const file of files) {
    const rel = (isAbsolute(file) ? relative(storeRoot, file) : file).replace(/\\/g, "/");
    let text = "";
    try {
      const full = isAbsolute(file) ? file : join(storeRoot, file);
      if (!isPathWithin(storeRoot, full) || isHiddenStorePath(storeRoot, full)) continue;
      const target = confinedPath(canonicalRoot, full);
      if (!target || isHiddenStorePath(canonicalRoot, target) || isRawEvidencePath(full, target)) continue;
      text = readStoreFile(target, canonicalRoot, { header: true });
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

function resolvedMount(root) {
  try {
    return realpathSync(root);
  } catch {
    return null;
  }
}

function mountChanged() {
  return Object.assign(new Error("Atlas mount changed target during the scan."), { code: "EMOUNTCHANGED" });
}

export function loadGraph(rawRoot, opts, cwd) {
  if ((opts?.offset ?? 0) === 0) clearListing(sanitizeRoot(rawRoot, cwd));
  // Schema, listing and every batch are bound to one resolved mount target,
  // checked before inspection and after parsing; a change throws EMOUNTCHANGED.
  const mountTarget = resolvedMount(sanitizeRoot(rawRoot, cwd));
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
  // Recorded so later page reads can reject a mount retargeted since the scan.
  const canonicalRoot = opts?.canonicalRoot ?? mountTarget;
  if (!mountTarget || mountTarget !== canonicalRoot) throw mountChanged();
  const { files, complete: listedAll } = ensureListed(store.root, opts?.strict);
  const slice = files.slice(offset, offset + limit);
  const nodes = parseFiles(store.root, slice, store.format, store.atlasId, store.label, opts?.strict,
    store.schemaCatalog, canonicalRoot);
  if (resolvedMount(store.root) !== canonicalRoot) throw mountChanged();
  const edges = linkGraph(nodes);
  const next = offset + slice.length;
  const hasMore = next < files.length || !listedAll;
  return {
    store: { ...store, ...countKinds(nodes), pages: files.length, canonicalRoot },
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

const EXCLUDED = Symbol("excluded");

// The canonical target of a page candidate, EXCLUDED, or null when missing.
function locatePage(store, canonicalRoot, candidate) {
  if (!isPathWithin(store.root, candidate) || isHiddenStorePath(store.root, candidate) ||
    isRawEvidencePath(candidate)) return EXCLUDED;
  try {
    const target = confinedPath(canonicalRoot, candidate);
    if (!target || isHiddenStorePath(canonicalRoot, target) || isRawEvidencePath(target)) return EXCLUDED;
    return statSync(target).isFile() ? target : null;
  } catch (error) {
    if (error.code === "ELOOP") return EXCLUDED;
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  }
}

function readPage(store, canonicalRoot, file, target, maxBodyBytes) {
  const rel = relative(store.root, file).replace(/\\/g, "/");
  let read;
  try {
    read = readStoreText(target, canonicalRoot, { header: true, maxBytes: maxBodyBytes });
  } catch (error) {
    if (error.code === "ECHANGED") return null;
    throw error;
  }
  if (read === null) return null;
  const { meta, body } = parseFrontmatter(read.text);
  if (isRawEvidencePage(meta)) return null;
  const type = typeof meta.type === "string" && meta.type ? meta.type : "";
  const kind = kindFor(rel, type, store.format);
  const page = {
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
  if (maxBodyBytes === undefined) return page;
  const bytes = Buffer.from(page.body, "utf8");
  const truncated = !read.complete || bytes.length > maxBodyBytes;
  if (truncated) page.body = bytes.subarray(0, maxBodyBytes).toString("utf8").replace(/\uFFFD$/, "");
  return { ...page, truncated };
}

function pageFromStore(store, id) {
  const canonicalRoot = realpathSync(store.root);
  const candidates = [
    resolve(store.root, `${id}.md`),
    resolve(store.root, id),
    ...(!id.includes("/") ? ["experiences", "decisions", "work", "knowledge", "raw/experiences"]
      .map((dir) => resolve(store.root, dir, `${id}.md`)) : []),
  ];
  for (const candidate of candidates) {
    const target = locatePage(store, canonicalRoot, candidate);
    if (target === EXCLUDED) return null;
    if (target) return readPage(store, canonicalRoot, candidate, target);
  }
  return null;
}

// Returns a loader for graph nodes' exact files from their mounted stores,
// without the id fallbacks that could resolve notes.md for notes.md.md. Each
// mount is inspected at most once per loader, so one search reuses metadata,
// and must still resolve to the directory the graph scanned (`stores`).
export function nodePageLoader(roots, cwd, { maxBodyBytes, stores = [] } = {}) {
  const mounts = new Map();
  const mounted = new Set((roots || []).filter(Boolean).map((root) => sanitizeRoot(root, cwd)));
  function mount(root) {
    if (!mounts.has(root)) {
      const scanned = stores.find((store) => store?.root === root)?.canonicalRoot;
      const store = inspectRoot(root, cwd);
      const canonicalRoot = store.available ? realpathSync(store.root) : null;
      mounts.set(root, scanned && canonicalRoot === scanned ? { store, canonicalRoot } : null);
    }
    return mounts.get(root);
  }
  return (node) => {
    if (typeof node?.path !== "string" || !mounted.has(node.storeRoot)) return null;
    const entry = mount(node.storeRoot);
    if (!entry) return null;
    const file = resolve(entry.store.root, node.path);
    const target = locatePage(entry.store, entry.canonicalRoot, file);
    return target && target !== EXCLUDED ? readPage(entry.store, entry.canonicalRoot, file, target, maxBodyBytes) : null;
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

const SCAN_ATTEMPTS = 3;

// A mount retargeted mid-scan discards the partial graph and rescans; one that
// keeps changing throws, so strict live scans keep the last valid graph.
export function loadFullGraph(rawRoot, cwd, options = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return scanFullGraph(rawRoot, cwd, options);
    } catch (error) {
      if (error.code !== "EMOUNTCHANGED" || attempt === SCAN_ATTEMPTS) throw error;
    }
  }
}

function scanFullGraph(rawRoot, cwd, { strict = false, fallbackStore } = {}) {
  let offset = 0;
  let acc = null;
  while (true) {
    const batch = loadGraph(rawRoot, {
      offset, limit: offset === 0 ? 24 : 80, strict, fallbackStore, canonicalRoot: acc?.store.canonicalRoot,
    }, cwd);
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
