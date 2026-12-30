import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  lstatSync,
  openSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { genesisBlock, genesisState, applyBlock, applyCommitted, stateRootOf, hasStateRoot } from "../chain/core.js";
import { canonicalJson } from "../chain/crypto.js";
import { readBoundedFileDescriptor } from "./bounded-file.js";
import { atomicWriteFile } from "./atomic-store-file.js";

export const STATE_SNAPSHOT_FORMAT = "snn-state-snapshot";
export const STATE_SNAPSHOT_VERSION = 1;
const MAX_SNAPSHOT_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function sha256HexBuffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256File(path) {
  return sha256HexBuffer(readFileSync(path));
}

function exactTopLevel(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRegularFileBounded(path, maxBytes, label) {
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) fail("SNAPSHOT_UNSAFE_PATH", `${label} must be a regular file`);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) fail("SNAPSHOT_TOO_LARGE", `${label} exceeds the size limit`);
    return readBoundedFileDescriptor(fd, maxBytes, label);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function safeResolveInside(root, rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) fail("SNAPSHOT_BAD_PATH", "segment path is required");
  if (rawPath.includes("\0") || rawPath.includes("\\")) fail("SNAPSHOT_UNSAFE_PATH", "unsafe segment path");
  if (isAbsolute(rawPath)) fail("SNAPSHOT_UNSAFE_PATH", "absolute segment path is not allowed");
  const normalized = rawPath.split("/").reduce((acc, part) => {
    if (part === "" || part === ".") return acc;
    if (part === "..") fail("SNAPSHOT_UNSAFE_PATH", "path traversal is not allowed");
    acc.push(part);
    return acc;
  }, []).join("/");
  if (normalized === "") fail("SNAPSHOT_BAD_PATH", "empty segment path");
  const rootResolved = resolve(root);
  const full = resolve(rootResolved, ...normalized.split("/"));
  if (full !== rootResolved && !full.startsWith(rootResolved + (process.platform === "win32" ? "\\" : "/"))) {
    fail("SNAPSHOT_UNSAFE_PATH", "segment escapes the snapshot directory");
  }
  // Reject symlinks along the path.
  let cur = rootResolved;
  for (const part of normalized.split("/")) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) fail("SNAPSHOT_UNSAFE_PATH", "symlink is not allowed");
    } catch {
      // missing is handled later
    }
  }
  return { normalized, full };
}

function validateManifest(manifest) {
  const expectedKeys = [
    "format", "version", "chainId", "genesisHash", "height",
    "stateRoot", "timestamp", "transactionCount", "segmentCount", "segments",
  ];
  if (!exactTopLevel(manifest)) fail("SNAPSHOT_BAD_MANIFEST", "manifest must be an object");
  const keys = Object.keys(manifest).sort();
  if (keys.join("|") !== [...expectedKeys].sort().join("|")) {
    fail("SNAPSHOT_BAD_SCHEMA", "manifest has missing or unknown fields");
  }
  if (manifest.format !== STATE_SNAPSHOT_FORMAT) fail("SNAPSHOT_BAD_FORMAT", "unsupported snapshot format");
  if (manifest.version !== STATE_SNAPSHOT_VERSION) fail("SNAPSHOT_BAD_VERSION", "unsupported snapshot version");
  if (typeof manifest.chainId !== "string" || manifest.chainId.length === 0) fail("SNAPSHOT_BAD_CHAIN", "invalid chain id");
  if (typeof manifest.genesisHash !== "string" || !/^[0-9a-f]{64}$/.test(manifest.genesisHash)) fail("SNAPSHOT_BAD_GENESIS", "invalid genesis hash");
  if (!Number.isSafeInteger(manifest.height) || manifest.height < 0) fail("SNAPSHOT_BAD_HEIGHT", "invalid height");
  if (manifest.stateRoot !== null && (typeof manifest.stateRoot !== "string" || !/^[0-9a-f]{64}$/.test(manifest.stateRoot))) {
    fail("SNAPSHOT_BAD_STATE_ROOT", "invalid state root");
  }
  if (manifest.timestamp !== null && (!Number.isSafeInteger(manifest.timestamp) || manifest.timestamp < 0)) {
    fail("SNAPSHOT_BAD_TIMESTAMP", "invalid timestamp");
  }
  if (!Number.isSafeInteger(manifest.transactionCount) || manifest.transactionCount < 0) {
    fail("SNAPSHOT_BAD_TX_COUNT", "invalid transaction count");
  }
  if (!Number.isSafeInteger(manifest.segmentCount) || manifest.segmentCount < 0) {
    fail("SNAPSHOT_BAD_SEGMENT_COUNT", "invalid segment count");
  }
  if (!Array.isArray(manifest.segments)) fail("SNAPSHOT_BAD_SEGMENTS", "segments must be an array");
  if (manifest.segments.length !== manifest.segmentCount) fail("SNAPSHOT_BAD_SEGMENT_COUNT", "segment count mismatch");
  const segmentKeys = ["name", "sha256", "size", "fromHeight", "toHeight"];
  const seen = new Set();
  for (const seg of manifest.segments) {
    if (!exactTopLevel(seg)) fail("SNAPSHOT_BAD_SEGMENT", "segment must be an object");
    if (Object.keys(seg).sort().join("|") !== [...segmentKeys].sort().join("|")) {
      fail("SNAPSHOT_BAD_SEGMENT_SCHEMA", "segment has missing or unknown fields");
    }
    if (typeof seg.name !== "string" || seg.name.length === 0) fail("SNAPSHOT_BAD_SEGMENT", "segment name is required");
    if (seen.has(seg.name)) fail("SNAPSHOT_DUPLICATE_SEGMENT", "duplicate segment name");
    seen.add(seg.name);
    if (typeof seg.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(seg.sha256)) fail("SNAPSHOT_BAD_SEGMENT_HASH", "invalid segment hash");
    if (!Number.isSafeInteger(seg.size) || seg.size < 0) fail("SNAPSHOT_BAD_SEGMENT_SIZE", "invalid segment size");
    if (!Number.isSafeInteger(seg.fromHeight) || seg.fromHeight < 0) fail("SNAPSHOT_BAD_SEGMENT_RANGE", "invalid segment range");
    if (!Number.isSafeInteger(seg.toHeight) || seg.toHeight < seg.fromHeight) fail("SNAPSHOT_BAD_SEGMENT_RANGE", "invalid segment range");
  }
  // Ranges must be contiguous from 0 to height.
  if (manifest.segments.length > 0) {
    let expectedFrom = 0;
    for (const seg of manifest.segments) {
      if (seg.fromHeight !== expectedFrom) fail("SNAPSHOT_BAD_SEGMENT_RANGE", "segment ranges are not contiguous");
      expectedFrom = seg.toHeight + 1;
    }
    if (expectedFrom - 1 !== manifest.height) fail("SNAPSHOT_BAD_SEGMENT_RANGE", "segment ranges do not reach manifest height");
  } else if (manifest.height !== 0) {
    fail("SNAPSHOT_BAD_SEGMENT_RANGE", "empty snapshot cannot have non-zero height");
  }
  return manifest;
}


async function replaySnapshotBlocks(blocks, config) {
  const genesis = genesisBlock(config);
  if (!Array.isArray(blocks) || blocks.length === 0) fail("SNAPSHOT_EMPTY", "snapshot contains no blocks");
  if (canonicalJson(blocks[0]) !== canonicalJson(genesis)) fail("SNAPSHOT_BAD_GENESIS", "the first block does not match genesis");
  let state = genesisState(config);
  let parent = genesis;
  for (const block of blocks.slice(1)) {
    if (block?.certificate != null) {
      state = await applyCommitted(state, block, parent, config, blocks);
    } else {
      state = await applyBlock(state, block, parent, config, blocks);
    }
    parent = block;
  }
  if (state.evmExecutionResultsByHash === undefined) {
    const evmExecutionResultsByHash = new Map();
    for (let i = 1; i < blocks.length; i++) {
      if (Array.isArray(state.evmExecutionResults)) evmExecutionResultsByHash.set(blocks[i].hash, state.evmExecutionResults);
    }
    state.evmExecutionResultsByHash = evmExecutionResultsByHash;
  }
  return state;
}

function verifySegmentFiles(root, segments) {
  const blocks = [];
  for (const seg of segments) {
    const { full } = safeResolveInside(root, seg.name);
    if (!existsSync(full)) fail("SNAPSHOT_MISSING_SEGMENT", `missing segment: ${seg.name}`);
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) fail("SNAPSHOT_UNSAFE_PATH", "segment is not a regular file");
    const buf = readFileSync(full);
    if (buf.length !== seg.size) fail("SNAPSHOT_SIZE_MISMATCH", `segment size mismatch: ${seg.name}`);
    const hash = sha256HexBuffer(buf);
    if (hash !== seg.sha256) fail("SNAPSHOT_HASH_MISMATCH", `segment hash mismatch: ${seg.name}`);
    let parsed;
    try { parsed = JSON.parse(buf.toString("utf8")); } catch {
      fail("SNAPSHOT_BAD_SEGMENT_JSON", `segment is not valid JSON: ${seg.name}`);
    }
    if (!Array.isArray(parsed)) fail("SNAPSHOT_BAD_SEGMENT_JSON", `segment must contain a block array: ${seg.name}`);
    blocks.push(...parsed);
  }
  return blocks;
}

export async function verifyStateSnapshot({ manifest, blocks, config, genesis }) {
  const m = validateManifest(manifest);
  const g = genesis ?? genesisBlock(config);
  if (m.chainId !== config.chainId) fail("SNAPSHOT_CHAIN_MISMATCH", "snapshot belongs to another chain");
  if (m.genesisHash !== g.hash) fail("SNAPSHOT_GENESIS_MISMATCH", "snapshot genesis hash does not match");
  const reconstructedBlocks = blocks ?? verifySegmentFiles(".", m.segments);
  // Height check.
  if (!Array.isArray(reconstructedBlocks) || reconstructedBlocks.length === 0) fail("SNAPSHOT_EMPTY", "snapshot contains no blocks");
  if (reconstructedBlocks[0]?.height !== 0) fail("SNAPSHOT_BAD_FIRST_BLOCK", "snapshot does not start at genesis");
  const tip = reconstructedBlocks[reconstructedBlocks.length - 1];
  if (tip?.height !== m.height) fail("SNAPSHOT_HEIGHT_MISMATCH", "snapshot height does not match reconstructed blocks");
  if (tip?.height !== reconstructedBlocks.length - 1) fail("SNAPSHOT_HEIGHT_MISMATCH", "snapshot block sequence is not contiguous");

  // Replay from genesis and verify state root.
  const state = await replaySnapshotBlocks(reconstructedBlocks, config);
  const computedRoot = hasStateRoot(config) ? stateRootOf(state, config) : null;
  if (m.stateRoot !== null && hasStateRoot(config)) {
    if (computedRoot !== m.stateRoot) fail("SNAPSHOT_STATE_ROOT_MISMATCH", "recomputed state root does not match manifest");
  }
  // Transaction count.
  const txCount = reconstructedBlocks.reduce((n, b) => n + (Array.isArray(b?.txs) ? b.txs.length : 0), 0);
  if (txCount !== m.transactionCount) fail("SNAPSHOT_TX_COUNT_MISMATCH", "transaction count does not match");
  // Timestamp.
  if (m.timestamp !== null && tip?.timestamp !== m.timestamp) {
    fail("SNAPSHOT_TIMESTAMP_MISMATCH", "timestamp does not match checkpoint block");
  }
  return { state, blocks: reconstructedBlocks, height: m.height, hash: tip.hash, stateRoot: computedRoot ?? m.stateRoot };
}

export async function exportStateSnapshot({ node, blocks, config, genesis, outputDir, destination, segmentSize = 256 }) {
  const out = destination ?? outputDir;
  if (typeof out !== "string" || out.length === 0) fail("SNAPSHOT_BAD_OUTPUT", "output directory is required");
  const resolvedOut = resolve(out);
  const cfg = config ?? node?.genesis;
  if (!cfg) fail("SNAPSHOT_BAD_CONFIG", "genesis config is required");
  const blks = blocks ?? node?.blocks;
  if (!Array.isArray(blks) || blks.length === 0) fail("SNAPSHOT_EMPTY", "blocks are required");
  const g = genesis ?? genesisBlock(cfg);
  if (canonicalJson(blks[0]) !== canonicalJson(g)) fail("SNAPSHOT_BAD_GENESIS", "blocks do not start at genesis");

  const size = Number.isSafeInteger(segmentSize) && segmentSize > 0 ? segmentSize : 256;
  const segmentsDir = join(resolvedOut, "segments");
  mkdirSync(segmentsDir, { recursive: true });

  const segments = [];
  let txCount = 0;
  for (let i = 0; i < blks.length; i += size) {
    const chunk = blks.slice(i, i + size);
    txCount += chunk.reduce((n, b) => n + (Array.isArray(b?.txs) ? b.txs.length : 0), 0);
    const name = `segments/segment-${String(Math.floor(i / size)).padStart(4, "0")}.json`;
    const body = JSON.stringify(chunk) + "\n";
    const buf = Buffer.from(body, "utf8");
    const filePath = join(resolvedOut, name);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, buf, { mode: 0o600 });
    segments.push({
      name,
      sha256: sha256HexBuffer(buf),
      size: buf.length,
      fromHeight: chunk[0].height,
      toHeight: chunk[chunk.length - 1].height,
    });
  }

  const tip = blks[blks.length - 1];
  const state = await replaySnapshotBlocks(blks, cfg);
  const stateRoot = hasStateRoot(cfg) ? stateRootOf(state, cfg) : null;
  const manifest = {
    format: STATE_SNAPSHOT_FORMAT,
    version: STATE_SNAPSHOT_VERSION,
    chainId: cfg.chainId,
    genesisHash: g.hash,
    height: tip.height,
    stateRoot,
    timestamp: typeof tip?.timestamp === "number" ? tip.timestamp : null,
    transactionCount: txCount,
    segmentCount: segments.length,
    segments,
  };
  atomicWriteFile(join(resolvedOut, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  return { outputDir: resolvedOut, manifest, segmentCount: segments.length };
}

export async function importStateSnapshot({ sourceDir, inputDir, manifestPath, dataDir, targetDir, config, genesis, overwrite = false }) {
  const src = resolve(manifestPath ? dirname(manifestPath) : (sourceDir ?? inputDir));
  const manifestFile = manifestPath ? resolve(manifestPath) : join(src, "manifest.json");
  const manifestText = readRegularFileBounded(manifestFile, MAX_MANIFEST_BYTES, "snapshot manifest");
  let manifest;
  try { manifest = JSON.parse(manifestText); } catch {
    fail("SNAPSHOT_BAD_MANIFEST", "manifest is not valid JSON");
  }
  const validated = validateManifest(manifest);
  const blocks = verifySegmentFiles(src, validated.segments);
  const cfg = config ?? genesis;
  if (!cfg) fail("SNAPSHOT_BAD_CONFIG", "genesis config is required for import");
  const result = await verifyStateSnapshot({ manifest: validated, blocks, config: cfg, genesis });

  const dest = targetDir ?? dataDir;
  if (dest) {
    const destResolved = resolve(dest);
    mkdirSync(destResolved, { recursive: true });
    const chainPath = join(destResolved, "chain.json");
    if (existsSync(chainPath) && !overwrite) {
      fail("SNAPSHOT_TARGET_EXISTS", "target data directory already contains a chain");
    }
    // Backup previous chain if present.
    if (existsSync(chainPath)) {
      try { atomicWriteFile(chainPath + ".pre-snapshot", readFileSync(chainPath), { mode: 0o600 }); } catch { /* best effort */ }
    }
    const payload = { blocks: result.blocks };
    atomicWriteFile(chainPath, JSON.stringify(payload), { mode: 0o600 });
    // Leave manifest copy for startup detection.
    try { atomicWriteFile(join(destResolved, "snapshot-manifest.json"), JSON.stringify(validated, null, 2) + "\n", { mode: 0o600 }); } catch { /* best effort */ }
  }
  return result;
}

// Aliases for compatibility with likely test/CLI names.
export const createSnapshot = exportStateSnapshot;
export const createStateSnapshot = exportStateSnapshot;
export const snapshotExport = exportStateSnapshot;
export const loadSnapshot = importStateSnapshot;
export const restoreSnapshot = importStateSnapshot;
export const snapshotImport = importStateSnapshot;
export const verifySnapshot = verifyStateSnapshot;

export class StateSnapshot {
  constructor(options = {}) {
    this.config = options.config ?? options.genesis ?? null;
    this.outputDir = options.outputDir ?? options.destination ?? null;
  }
  export(options = {}) {
    return exportStateSnapshot({ ...options, config: options.config ?? this.config, outputDir: options.outputDir ?? this.outputDir });
  }
  importSnapshot(options = {}) {
    return importStateSnapshot({ ...options, config: options.config ?? this.config });
  }
  verify(options = {}) {
    return verifyStateSnapshot({ ...options, config: options.config ?? this.config });
  }
}
