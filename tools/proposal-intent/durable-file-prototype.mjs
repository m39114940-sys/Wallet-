import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync,
  openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { InMemoryProposalIntentModel } from "./reference-model.mjs";

const FORMAT_VERSION = 1;
const fail = (code, message = code) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};

function syncDirectory(path, io) {
  if (process.platform === "win32") return;
  const fd = io.openSync(path, "r");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

export class DurableFileProposalIntentPrototype {
  constructor({ filePath, policyGeneration, io = null }) {
    if (typeof filePath !== "string" || !filePath || !Number.isSafeInteger(policyGeneration) || policyGeneration < 1) {
      throw new TypeError("filePath and positive policyGeneration are required");
    }
    this.filePath = filePath;
    this.policyGeneration = policyGeneration;
    this.io = io ?? { openSync, writeSync, fsyncSync, closeSync, renameSync };
    this.model = null;
    this.poisoned = false;
  }

  initialize({ createIfMissing = false } = {}) {
    if (this.model) fail("PROPOSAL_INTENT_ALREADY_INITIALIZED");
    let stat;
    try {
      stat = lstatSync(this.filePath);
    } catch (error) {
      if (error?.code !== "ENOENT") fail("PROPOSAL_INTENT_FILE_INVALID");
      if (!createIfMissing) fail("PROPOSAL_INTENT_FILE_MISSING");
      this.model = new InMemoryProposalIntentModel();
      try {
        this.#persist();
      } catch (persistError) {
        this.model = null;
        this.poisoned = true;
        fail("PROPOSAL_INTENT_DURABILITY_UNKNOWN", persistError.message);
      }
      return;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      fail("PROPOSAL_INTENT_FILE_INVALID");
    }
    const fd = openSync(this.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let raw;
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
        fail("PROPOSAL_INTENT_FILE_INVALID");
      }
      raw = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }

    let envelope;
    try { envelope = JSON.parse(raw); } catch { fail("PROPOSAL_INTENT_FILE_CORRUPT"); }
    if (!envelope || Object.keys(envelope).sort().join("|") !==
        ["formatVersion", "policyGeneration", "snapshot"].sort().join("|") ||
        envelope.formatVersion !== FORMAT_VERSION ||
        envelope.policyGeneration !== this.policyGeneration) {
      fail("PROPOSAL_INTENT_FILE_INVALID");
    }
    try {
      this.model = InMemoryProposalIntentModel.restoreForTest(envelope.snapshot);
    } catch {
      fail("PROPOSAL_INTENT_FILE_CORRUPT");
    }
  }

  reserve(request) { return this.#mutate("reserve", request); }
  beginSigning(request) { return this.#mutate("beginSigning", request); }
  markUnknownOutcome(request) { return this.#mutate("markUnknownOutcome", request); }
  recordVerifiedSignature(request, digest) {
    return this.#mutate("recordVerifiedSignature", request, digest);
  }
  publish(request) { return this.#mutate("publish", request); }

  reconcile(request) {
    this.#assertReady();
    return this.model.reconcile(request);
  }

  snapshotForTest() {
    this.#assertReady();
    return structuredClone(this.model.snapshotForTest());
  }

  #assertReady() {
    if (this.poisoned) fail("PROPOSAL_INTENT_DURABILITY_UNKNOWN");
    if (!this.model) fail("PROPOSAL_INTENT_NOT_INITIALIZED");
  }

  #mutate(method, ...args) {
    this.#assertReady();
    const before = this.model.snapshotForTest();
    let result;
    try {
      result = this.model[method](...args);
    } catch (error) {
      if (error?.code === "PROPOSAL_INTENT_SLOT_CONFLICT") {
        try { this.#persist(); } catch (persistError) {
          this.poisoned = true;
          fail("PROPOSAL_INTENT_DURABILITY_UNKNOWN", persistError.message);
        }
      } else {
        this.model = InMemoryProposalIntentModel.restoreForTest(before);
      }
      throw error;
    }
    try {
      this.#persist();
      return result;
    } catch (error) {
      this.poisoned = true;
      fail("PROPOSAL_INTENT_DURABILITY_UNKNOWN", error.message);
    }
  }

  #persist() {
    const envelope = JSON.stringify({
      formatVersion: FORMAT_VERSION,
      policyGeneration: this.policyGeneration,
      snapshot: this.model.snapshotForTest(),
    });
    const bytes = Buffer.from(envelope, "utf8");
    const dir = dirname(this.filePath);
    const temp = join(dir, `proposal-intent.${randomUUID()}.tmp`);
    let renamed = false;
    try {
      const fd = this.io.openSync(temp, "wx", 0o600);
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const count = this.io.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!Number.isSafeInteger(count) || count <= 0) {
            fail("PROPOSAL_INTENT_WRITE_FAILED");
          }
          offset += count;
        }
        this.io.fsyncSync(fd);
      } finally { this.io.closeSync(fd); }
      this.io.renameSync(temp, this.filePath);
      renamed = true;
      syncDirectory(dir, this.io);
    } finally {
      try { unlinkSync(temp); } catch { /* renamed or cleanup unavailable */ }
    }
    return renamed;
  }
}
